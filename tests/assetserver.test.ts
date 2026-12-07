import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { AssetServer, resolveInside, isInside, checkOpenPath, pickFileArg } from '../desktop/assetserver.cjs';

describe('resolveInside (URL path -> file under the root)', () => {
  const W = path.win32;
  const P = path.posix;
  const winRoot = 'C:\\Users\\me\\decks\\talk';
  const posixRoot = '/home/me/decks/talk';

  it('accepts ordinary relative paths', () => {
    expect(resolveInside(winRoot, 'img/a.png', { path: W })).toBe('C:\\Users\\me\\decks\\talk\\img\\a.png');
    expect(resolveInside(winRoot, 'my%20pic%C3%A4.png', { path: W })).toBe('C:\\Users\\me\\decks\\talk\\my picä.png');
    expect(resolveInside(posixRoot, 'css/deck.css', { path: P })).toBe('/home/me/decks/talk/css/deck.css');
    expect(resolveInside(winRoot, 'a..b.png', { path: W })).toBe('C:\\Users\\me\\decks\\talk\\a..b.png');
  });

  const bad = [
    '', '..', '../secret.txt', 'img/../../secret.txt', '%2e%2e/secret.txt', '%2E%2E%2Fsecret.txt', '.%2e/secret.txt', '..%2fsecret.txt', '..%5csecret.txt',
    '..\\secret.txt', 'img\\..\\..\\secret.txt', '%5c..%5csecret.txt', '/etc/passwd', '//server/share/x.png', '%5c%5cserver%5cshare%5cx.png', '\\\\server\\share\\x.png',
    'C:/Windows/win.ini', 'C:%5cWindows%5cwin.ini', 'c%3a/x.png', 'a.png:secret', 'a.png%3a%3a%24DATA', 'img//a.png', 'img/./a.png', './a.png', 'a.png%00.css', '%00',
    '.git/config', '.env', 'img/.hidden.png', 'secret.txt.', 'secret.txt%20', 'CON', 'con.png', 'NUL.txt', 'img/aux', 'COM1.css', 'lpt9', '%E0%A4%A', 'a%2fb.png',
    'x'.repeat(5000),
  ];
  for (const b of bad) {
    it(`refuses ${JSON.stringify(b.length > 40 ? b.slice(0, 20) + '…' : b)}`, () => {
      expect(resolveInside(winRoot, b, { path: W })).toBeNull();
      expect(resolveInside(posixRoot, b, { path: P })).toBeNull();
    });
  }

  it('needs an absolute root', () => {
    expect(resolveInside('relative\\root', 'a.png', { path: W })).toBeNull();
  });

  it('containment is case-insensitive on Windows and exact on POSIX', () => {
    expect(isInside('C:\\Decks', 'c:\\decks\\a.png', W)).toBe(true);
    expect(isInside('C:\\Decks', 'C:\\Decks2\\a.png', W)).toBe(false);
    expect(isInside('C:\\Decks', 'C:\\Decks', W)).toBe(false);
    expect(isInside('C:\\Decks', 'D:\\Decks\\a.png', W)).toBe(false);
    expect(isInside('/decks', '/decks/a.png', P)).toBe(true);
    expect(isInside('/decks', '/decks2/a.png', P)).toBe(false);
    expect(isInside('/decks', '/decks/../etc', P)).toBe(false);
  });
});

describe('command line', () => {
  const cwd = path.resolve(tmpdir(), 'x');
  it('picks the first HTML file and resolves it against the working directory', () => {
    expect(pickFileArg(['--inspect=0', '--remote-debugging-port=0', 'desktop', 'deck.html'], cwd)).toBe(path.join(cwd, 'deck.html'));
    expect(pickFileArg(['.', 'sub/Deck.HTM', 'other.html'], cwd)).toBe(path.join(cwd, 'sub', 'Deck.HTM'));
    const abs = path.resolve(tmpdir(), 'abs deck.html');
    expect(pickFileArg([abs], cwd)).toBe(abs);
    expect(pickFileArg([pathToFileURL(abs).href], cwd)).toBe(abs);
    expect(pickFileArg(['--allow-file-access-from-files', '--x=deck.html'], cwd)).toBeNull();
    expect(pickFileArg(['notes.txt', 'run.exe'], cwd)).toBeNull();
    expect(pickFileArg('deck.html', cwd)).toBeNull();
  });
  it('only opens absolute HTML paths', () => {
    expect(checkOpenPath('deck.html')).toBeNull();
    expect(checkOpenPath(path.resolve(tmpdir(), 'a.txt'))).toBeNull();
    expect(checkOpenPath(path.resolve(tmpdir(), 'a\0.html'))).toBeNull();
    expect(checkOpenPath(42)).toBeNull();
    expect(checkOpenPath(path.resolve(tmpdir(), 'a.html'))).toBe(path.resolve(tmpdir(), 'a.html'));
  });
});

describe('AssetServer (real HTTP on 127.0.0.1)', () => {
  let dir: string;
  let deck: string;
  const server = new AssetServer();
  let token = '';
  let junction = false;

  /** raw request: the path goes out exactly as written (no client-side normalization of .. or %2e) */
  function get(p: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.port, path: p, method, headers: { host: `127.0.0.1:${server.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'wysiwyg-assets-'));
    deck = path.join(dir, 'deck');
    mkdirSync(path.join(deck, 'img'), { recursive: true });
    mkdirSync(path.join(deck, '.git'), { recursive: true });
    mkdirSync(path.join(dir, 'outside'), { recursive: true });
    writeFileSync(path.join(deck, 'deck.html'), '<img src="img/a.png">');
    writeFileSync(path.join(deck, 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]));
    writeFileSync(path.join(deck, 'font.woff2'), 'wOF2');
    writeFileSync(path.join(deck, 'data.json'), '{"a":1}');
    writeFileSync(path.join(deck, 'notes.docx'), 'private');
    writeFileSync(path.join(deck, '.git', 'config'), 'secret');
    writeFileSync(path.join(dir, 'secret.txt'), 'top secret');
    writeFileSync(path.join(dir, 'outside', 'x.png'), 'outside');
    try {
      symlinkSync(path.join(dir, 'outside'), path.join(deck, 'escape'), 'junction');
      junction = existsSync(path.join(deck, 'escape', 'x.png'));
    } catch {
      junction = false;
    }
    await server.start();
    token = server.register(deck);
  });
  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('binds to loopback with a random 128-bit prefix per folder', () => {
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(server.register(deck)).not.toBe(token);
    expect(server.urlFor(token, 'my deck.html')).toBe(`http://127.0.0.1:${server.port}/d/${token}/my%20deck.html`);
  });

  it('serves files of the folder with their type', async () => {
    const r = await get(`/d/${token}/img/a.png`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['access-control-allow-origin']).toBeUndefined(); // displayable, not readable by scripts
    expect(r.body.length).toBe(10);
    const f = await get(`/d/${token}/font.woff2`);
    expect(f.status).toBe(200);
    expect(f.headers['access-control-allow-origin']).toBe('*'); // fonts are fetched with CORS from the opaque-origin canvas
    const h = await get(`/d/${token}/deck.html?x=1#y`);
    expect(h.status).toBe(200);
    expect(h.headers['content-security-policy']).toBe('sandbox allow-scripts');
    const head = await get(`/d/${token}/data.json`, {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('7');
    expect(head.body.length).toBe(0);
  });

  it('supports byte ranges (media seeking)', async () => {
    const r = await get(`/d/${token}/img/a.png`, { range: 'bytes=2-4' });
    expect(r.status).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 2-4/10');
    expect([...r.body]).toEqual([0x4e, 0x47, 1]);
    expect((await get(`/d/${token}/img/a.png`, { range: 'bytes=50-60' })).status).toBe(416);
  });

  const refused = [
    '/d/TOKEN/../secret.txt', '/d/TOKEN/%2e%2e/secret.txt', '/d/TOKEN/..%2fsecret.txt', '/d/TOKEN/..%5csecret.txt', '/d/TOKEN/img/..%2f..%2fsecret.txt',
    '/d/TOKEN/%2e%2e%2f%2e%2e%2fsecret.txt', '/d/TOKEN/..\\secret.txt', '/d/TOKEN//etc/passwd', '/d/TOKEN/C:%5cWindows%5cwin.ini', '/d/TOKEN/C:/Windows/win.ini',
    '/d/TOKEN/%5c%5c127.0.0.1%5cc$%5cWindows%5cwin.ini', '/d/TOKEN/.git/config', '/d/TOKEN/notes.docx', '/d/TOKEN/img', '/d/TOKEN/img/', '/d/TOKEN/',
    '/d/TOKEN/secret.txt%00.png', '/d/TOKEN/CON', '/d/TOKEN/deck.html.', '/d/00000000000000000000000000000000/img/a.png', '/d/TOKEN', '/img/a.png', '/', '/d/TOKEN/escape/x.png',
  ];
  for (const p of refused) {
    it(`refuses ${p}`, async () => {
      const r = await get(p.replace('TOKEN', token));
      expect(r.status).toBe(404);
      expect(r.body.toString()).not.toContain('secret');
      expect(r.body.toString()).not.toContain('outside');
    });
  }

  it('the junction test really created a junction (else the escape case proves nothing)', () => {
    if (process.platform === 'win32') expect(junction).toBe(true);
  });

  it('refuses other hosts (DNS rebinding), methods and revoked tokens', async () => {
    expect((await get(`/d/${token}/img/a.png`, { host: 'evil.example:80' })).status).toBe(404);
    expect((await get(`/d/${token}/img/a.png`, { host: `localhost:${server.port}` })).status).toBe(404);
    expect((await get(`/d/${token}/img/a.png`, {}, 'POST')).status).toBe(405);
    expect((await get(`/d/${token}/img/a.png`, {}, 'PUT')).status).toBe(405);
    const t2 = server.register(deck);
    expect((await get(`/d/${t2}/img/a.png`)).status).toBe(200);
    server.revoke(t2);
    expect((await get(`/d/${t2}/img/a.png`)).status).toBe(404);
  });
});
