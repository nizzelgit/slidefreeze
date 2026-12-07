'use strict';
// Electron-free parts of the desktop shell, unit-tested in Node (tests/assetserver.test.ts):
//  - resolveInside(): URL path -> file path that can never leave the given root
//  - AssetServer: read-only loopback HTTP server, one unguessable URL prefix per opened document folder
//  - pickFileArg() / checkOpenPath(): the HTML file named on the command line ("open with", second launch)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');

/**
 * Served types. Anything else is 404, so a document cannot read arbitrary files that happen to sit in its folder.
 * `cors`: also readable by the document's scripts (fetch, module scripts, fonts need it from the opaque-origin canvas).
 * Images, media and PDFs are displayable but not readable by scripts (no CORS header => tainted / opaque).
 */
const TYPES = {
  '.html': ['text/html; charset=utf-8', false], '.htm': ['text/html; charset=utf-8', false], '.xhtml': ['application/xhtml+xml', false],
  '.css': ['text/css; charset=utf-8', true], '.js': ['text/javascript; charset=utf-8', true], '.mjs': ['text/javascript; charset=utf-8', true],
  '.json': ['application/json', true], '.map': ['application/json', true], '.wasm': ['application/wasm', true],
  '.txt': ['text/plain; charset=utf-8', true], '.csv': ['text/csv; charset=utf-8', true], '.tsv': ['text/tab-separated-values; charset=utf-8', true],
  '.xml': ['application/xml', true], '.md': ['text/markdown; charset=utf-8', true], '.vtt': ['text/vtt; charset=utf-8', true],
  '.gltf': ['model/gltf+json', true], '.glb': ['model/gltf-binary', true], '.bin': ['application/octet-stream', true],
  '.woff': ['font/woff', true], '.woff2': ['font/woff2', true], '.ttf': ['font/ttf', true], '.otf': ['font/otf', true], '.eot': ['application/vnd.ms-fontobject', true],
  '.png': ['image/png', false], '.jpg': ['image/jpeg', false], '.jpeg': ['image/jpeg', false], '.gif': ['image/gif', false], '.webp': ['image/webp', false],
  '.avif': ['image/avif', false], '.svg': ['image/svg+xml', false], '.ico': ['image/x-icon', false], '.bmp': ['image/bmp', false], '.apng': ['image/apng', false],
  '.mp3': ['audio/mpeg', false], '.wav': ['audio/wav', false], '.ogg': ['audio/ogg', false], '.oga': ['audio/ogg', false], '.m4a': ['audio/mp4', false],
  '.aac': ['audio/aac', false], '.flac': ['audio/flac', false], '.opus': ['audio/ogg', false],
  '.mp4': ['video/mp4', false], '.m4v': ['video/mp4', false], '.webm': ['video/webm', false], '.ogv': ['video/ogg', false], '.mov': ['video/quicktime', false],
  '.pdf': ['application/pdf', false],
};

function typeFor(file) {
  return TYPES[path.extname(file).toLowerCase()] || null;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;

/**
 * Map a URL path (percent-encoded, relative to the root, no query) to a file under `root`, or null.
 * Refuses: `..`/`.` segments (also encoded), encoded or raw separators (`%2f`, `%5c`, `\`), absolute paths,
 * drive letters and NTFS streams (any `:`), UNC paths, empty segments, NUL/control characters, hidden
 * names (leading dot, e.g. `.git`, `.env`), Windows device names and trailing dots/spaces (Windows aliases).
 */
function resolveInside(root, urlPath, opts) {
  const p = (opts && opts.path) || path;
  const allowHidden = !!(opts && opts.allowHidden);
  if (typeof root !== 'string' || !p.isAbsolute(root)) return null;
  if (typeof urlPath !== 'string' || urlPath.length === 0 || urlPath.length > 4096) return null;
  if (/[\\\0]/.test(urlPath)) return null;
  const segs = [];
  for (const raw of urlPath.split('/')) {
    let s;
    try {
      s = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!s || s === '.' || s === '..') return null;
    if (/[/\\:\0*?"<>|]/.test(s) || /[\x00-\x1f\x7f]/.test(s)) return null;
    if (!allowHidden && s.startsWith('.')) return null;
    if (/[. ]$/.test(s) || WIN_RESERVED.test(s)) return null;
    segs.push(s);
  }
  const full = p.join(root, ...segs);
  return isInside(root, full, p) ? full : null;
}

/** `file` is strictly below `root` (case-insensitive on Windows paths). */
function isInside(root, file, p) {
  p = p || path;
  const rel = p.relative(root, file);
  return !!rel && rel !== '..' && !rel.startsWith('..' + p.sep) && !rel.startsWith('../') && !p.isAbsolute(rel);
}

/** An HTML file path that may be opened: absolute, .html/.htm/.xhtml, no NUL. Returns the normalized path or null. */
function checkOpenPath(file) {
  if (typeof file !== 'string' || !file || file.length > 32767 || file.includes('\0')) return null;
  if (!path.isAbsolute(file)) return null;
  if (!/\.(html?|xhtml)$/i.test(file)) return null;
  return path.normalize(file);
}

/** The first HTML file named in a command line (`app.exe deck.html`, "Open with", file:// URLs), resolved against cwd. */
function pickFileArg(args, cwd) {
  if (!Array.isArray(args)) return null;
  for (const a of args) {
    if (typeof a !== 'string' || !a || a.startsWith('-')) continue;
    let f = a;
    if (/^file:\/\//i.test(f)) {
      try {
        f = fileURLToPath(f);
      } catch {
        continue;
      }
    }
    if (!/\.(html?|xhtml)$/i.test(f)) continue;
    return checkOpenPath(path.resolve(cwd || process.cwd(), f));
  }
  return null;
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return 'bad';
  return { start, end };
}

/**
 * Read-only server for opened documents' folders, bound to 127.0.0.1. URL layout:
 * `http://127.0.0.1:<port>/d/<32 hex token>/<path inside the folder>`. Tokens come from crypto.randomBytes and are
 * revoked when the window opens another document or closes. GET/HEAD only, no directory listings, no symlink escapes.
 */
class AssetServer {
  constructor() {
    this.server = null;
    this.port = 0;
    /** token -> { root, real: Promise<string> } */
    this.roots = new Map();
  }

  start() {
    if (this.server) return Promise.resolve(this.port);
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  close() {
    if (!this.server) return Promise.resolve();
    const s = this.server;
    this.server = null;
    this.roots.clear();
    return new Promise((r) => s.close(() => r()));
  }

  /** Serve `folder`; returns the token. */
  register(folder) {
    const root = path.resolve(folder);
    const token = crypto.randomBytes(16).toString('hex');
    this.roots.set(token, { root, real: fs.promises.realpath(root).catch(() => root) });
    return token;
  }

  revoke(token) {
    this.roots.delete(token);
  }

  /** URL of a file in a registered folder (the document itself: its relative references resolve against it). */
  urlFor(token, fileName) {
    return `http://127.0.0.1:${this.port}/d/${token}/${String(fileName).split(/[\\/]/).map(encodeURIComponent).join('/')}`;
  }

  async handle(req, res) {
    const deny = (code) => {
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(code === 405 ? 'method not allowed' : 'not found');
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405);
    // DNS rebinding: only our own loopback authority
    if (req.headers.host !== `127.0.0.1:${this.port}`) return deny(404);
    const url = String(req.url || '');
    const m = /^\/d\/([0-9a-f]{32})\/([^?#]*)/.exec(url);
    if (!m) return deny(404);
    const entry = this.roots.get(m[1]);
    if (!entry) return deny(404);
    const file = resolveInside(entry.root, m[2]);
    if (!file) return deny(404);
    const type = typeFor(file);
    if (!type) return deny(404);
    let real;
    try {
      real = await fs.promises.realpath(file);
    } catch {
      return deny(404);
    }
    // symlinks / junctions must not lead out of the folder
    if (!isInside(await entry.real, real)) return deny(404);
    let st;
    try {
      st = await fs.promises.stat(real);
    } catch {
      return deny(404);
    }
    if (!st.isFile()) return deny(404);
    const headers = {
      'content-type': type[0],
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'accept-ranges': 'bytes',
      'cross-origin-resource-policy': 'cross-origin',
    };
    if (type[1]) headers['access-control-allow-origin'] = '*';
    // a page or SVG opened from here directly runs without an origin of its own
    if (/^(text\/html|application\/xhtml|image\/svg)/.test(type[0])) headers['content-security-policy'] = 'sandbox allow-scripts';
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    if (req.headers.range && st.size > 0) {
      const r = parseRange(req.headers.range, st.size);
      if (r === 'bad') {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      if (r) {
        start = r.start;
        end = r.end;
        status = 206;
        headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
      }
    }
    headers['content-length'] = String(st.size === 0 ? 0 : end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    await new Promise((resolve) => {
      const s = fs.createReadStream(real, { start, end });
      s.on('error', () => {
        res.destroy();
        resolve();
      });
      res.on('close', () => {
        s.destroy();
        resolve();
      });
      s.pipe(res);
    });
  }
}

module.exports = { AssetServer, resolveInside, isInside, checkOpenPath, pickFileArg, typeFor, TYPES };
