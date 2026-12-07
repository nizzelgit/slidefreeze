/**
 * Where the canvas gets a document's relative assets from (images, stylesheets, fonts, scripts next to the file).
 * Everything here only affects the preview copy in the iframe; nothing is ever saved.
 *
 *  - DesktopAssets: the desktop shell serves the document's folder; the canvas gets a `<base href>` to it.
 *  - FolderAssets (browser, best effort): the user connects the document's folder with showDirectoryPicker and every
 *    STATICALLY referenced relative URL (HTML attributes, url()/@import in inline and linked CSS) is replaced by a
 *    data: URL. Measured in Chromium: an opaque-origin sandboxed srcdoc iframe loads data: URLs (images, CSS, fonts,
 *    classic and module scripts) but none of the parent's blob: URLs. Requests a script makes at runtime cannot be
 *    covered this way.
 */
import type { SourceMap } from '../core/sourcemap';
import { findAssetRefs, findCssUrls, isAbsoluteUrl, isRelativeRef, ownBase, rewriteCss, type PreviewAssets } from '../canvas/assetrefs';
import type { FileSystemFileHandleLike } from './fileio';
import { ElectronFileHandle } from './electron';

export interface AssetContext {
  /** the open document (identity only: notices are shown once per opened document) */
  doc: object;
  name: string;
  handle: FileSystemFileHandleLike | null;
}

export interface AssetSource {
  /** May return synchronously; a promise delays the canvas until the assets are ready. */
  prepare(map: SourceMap, ctx: AssetContext): PreviewAssets | null | Promise<PreviewAssets | null>;
}

/** Desktop: the document's folder is served by the main process; point the canvas there. */
export class DesktopAssets implements AssetSource {
  prepare(_map: SourceMap, ctx: AssetContext): PreviewAssets | null {
    return ctx.handle instanceof ElectronFileHandle ? { baseHref: ctx.handle.assetBase } : null;
  }
}

// ------------------------------------------------------------------------------- browser

interface FileHandleLike {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}
interface DirHandleLike {
  kind: 'directory';
  name: string;
  getDirectoryHandle(name: string): Promise<DirHandleLike>;
  getFileHandle(name: string): Promise<FileHandleLike>;
  resolve?(h: unknown): Promise<string[] | null>;
  values?(): AsyncIterable<FileHandleLike | DirHandleLike>;
}
type DirPicker = (o?: { id?: string; mode?: 'read' | 'readwrite' }) => Promise<DirHandleLike>;

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
  ico: 'image/x-icon', bmp: 'image/bmp', apng: 'image/apng', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', vtt: 'text/vtt',
  html: 'text/html', htm: 'text/html', txt: 'text/plain', xml: 'application/xml', pdf: 'application/pdf', wasm: 'application/wasm',
};
const mimeOf = (name: string) => MIME[(/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase()] ?? 'application/octet-stream';

/** per file / per render limits for data: URLs (the srcdoc carries them) */
const MAX_FILE = 32 * 1024 * 1024;
const MAX_TOTAL = 160 * 1024 * 1024;
const ORIGIN = 'http://folder.invalid';

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

function utf8DataUrl(mime: string, text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};charset=utf-8;base64,${btoa(bin)}`;
}

/** URL path inside the fake origin -> folder-relative segments, or null when it leaves the folder. */
function segmentsOf(u: URL): string[] | null {
  if (u.origin !== ORIGIN) return null;
  try {
    const segs = u.pathname.split('/').slice(1).map((s) => decodeURIComponent(s));
    if (!segs.length || segs.some((s) => !s || s === '.' || s === '..' || /[\\/\0:]/.test(s))) return null;
    return segs;
  } catch {
    return null;
  }
}

interface Run {
  total: number;
  missing: Set<string>;
  tooBig: Set<string>;
}

/** Browser: relative assets from a folder the user connected (best effort, static references only). */
export class FolderAssets implements AssetSource {
  dir: DirHandleLike | null = null;
  private noticed = new WeakSet<object>();
  private located = new WeakMap<object, Promise<string[]>>();
  private cache = new Map<string, { stamp: string; url: string }>();

  constructor(private notify: (msg: string, level: 'info' | 'warn') => void) {}

  /** showDirectoryPicker exists (Chromium-based browsers) */
  get supported(): boolean {
    return typeof (window as unknown as { showDirectoryPicker?: DirPicker }).showDirectoryPicker === 'function';
  }

  get folderName(): string | null {
    return this.dir ? this.dir.name : null;
  }

  /** Ask for the folder. Resolves false when the user cancels. */
  async connect(): Promise<boolean> {
    const pick = (window as unknown as { showDirectoryPicker?: DirPicker }).showDirectoryPicker;
    if (!pick) {
      this.notify('This browser cannot connect folders. Use Chrome or Edge, or the desktop app, to show files that sit next to the document.', 'warn');
      return false;
    }
    try {
      this.dir = await pick({ id: 'wysiwyg-assets', mode: 'read' });
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') this.notify(`Could not connect the folder: ${(e as Error).message}`, 'warn');
      return false;
    }
    this.cache.clear();
    this.located = new WeakMap();
    this.noticed = new WeakSet();
    return true;
  }

  prepare(map: SourceMap, ctx: AssetContext): PreviewAssets | null | Promise<PreviewAssets | null> {
    const own = ownBase(map);
    if (own && isAbsoluteUrl(own.href)) return null; // the document says where its files live
    const refs = findAssetRefs(map);
    if (!refs.length) return null;
    if (!this.dir) {
      if (!this.noticed.has(ctx.doc)) {
        this.noticed.add(ctx.doc);
        const uniq = [...new Set(refs.map((r) => r.url))];
        const how = this.supported
          ? 'Click "Connect folder" and choose the folder that contains it to show them (images, stylesheets, fonts and scripts written in the HTML/CSS; files a script requests while running are not covered), or use the desktop app.'
          : 'This browser cannot connect folders: use Chrome or Edge ("Connect folder") or the desktop app to show them.';
        this.notify(`${ctx.name || 'This document'} references ${uniq.length} file${uniq.length === 1 ? '' : 's'} next to it (e.g. ${uniq[0]}) that the editor cannot read. ${how}`, 'info');
      }
      return null;
    }
    return this.resolveAll(refs.map((r) => ({ url: r.url, css: r.as === 'css' })), own?.href ?? null, ctx);
  }

  private async resolveAll(refs: { url: string; css: boolean }[], ownHref: string | null, ctx: AssetContext): Promise<PreviewAssets | null> {
    const dirSegs = await this.locate(ctx);
    const docUrl = new URL('/' + [...dirSegs, ctx.name || 'document.html'].map(encodeURIComponent).join('/'), ORIGIN);
    let base: URL;
    try {
      base = ownHref !== null ? new URL(ownHref, docUrl) : docUrl;
    } catch {
      return null;
    }
    const run: Run = { total: 0, missing: new Set(), tooBig: new Set() };
    const urls = new Map<string, string>();
    const seen = new Map<string, boolean>(); // ref -> is css
    for (const r of refs) if (!seen.has(r.url) || r.css) seen.set(r.url, r.css || !!seen.get(r.url));
    await Promise.all([...seen].map(async ([ref, css]) => {
      let u: URL;
      try { u = new URL(ref, base); } catch { return; }
      const got = await this.load(u, css, run, new Set());
      if (got) urls.set(ref, got);
    }));
    if ((run.missing.size || run.tooBig.size) && !this.noticed.has(ctx.doc)) {
      this.noticed.add(ctx.doc);
      const parts: string[] = [];
      if (run.missing.size) parts.push(`${run.missing.size} referenced file${run.missing.size === 1 ? ' was' : 's were'} not found in the connected folder "${this.dir!.name}" (e.g. ${[...run.missing][0]}). Connect the folder that contains ${ctx.name || 'the document'}.`);
      if (run.tooBig.size) parts.push(`${run.tooBig.size} file${run.tooBig.size === 1 ? ' is' : 's are'} too large to show in the browser (e.g. ${[...run.tooBig][0]}); use the desktop app.`);
      this.notify(parts.join(' '), 'warn');
    }
    return urls.size ? { urls } : null;
  }

  /** where the document sits in the connected folder (segments of its directory) */
  private locate(ctx: AssetContext): Promise<string[]> {
    let p = this.located.get(ctx.doc);
    if (!p) {
      p = this.findDoc(ctx).catch(() => []);
      this.located.set(ctx.doc, p);
    }
    return p;
  }

  private async findDoc(ctx: AssetContext): Promise<string[]> {
    const dir = this.dir!;
    if (ctx.handle && dir.resolve) {
      try {
        const p = await dir.resolve(ctx.handle);
        if (p && p.length) return p.slice(0, -1);
      } catch { /* not a real handle */ }
    }
    if (!ctx.name) return [];
    try {
      await dir.getFileHandle(ctx.name);
      return [];
    } catch { /* not at the top */ }
    // breadth-first, shallow: the first file with this name
    const queue: { d: DirHandleLike; segs: string[] }[] = [{ d: dir, segs: [] }];
    let visited = 0;
    while (queue.length && visited < 400) {
      const { d, segs } = queue.shift()!;
      visited++;
      if (!d.values || segs.length > 3) continue;
      for await (const e of d.values()) {
        if (e.kind === 'file' && e.name === ctx.name && segs.length) return segs;
        if (e.kind === 'directory' && !e.name.startsWith('.') && e.name !== 'node_modules') queue.push({ d: e, segs: [...segs, e.name] });
      }
    }
    return [];
  }

  private async fileAt(segs: string[]): Promise<File | null> {
    try {
      let d = this.dir!;
      for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s);
      return await (await d.getFileHandle(segs[segs.length - 1])).getFile();
    } catch {
      return null;
    }
  }

  private async load(u: URL, css: boolean, run: Run, stack: Set<string>): Promise<string | null> {
    const segs = segmentsOf(u);
    if (!segs) return null;
    const key = segs.join('/');
    const file = await this.fileAt(segs);
    if (!file) { run.missing.add(key); return null; }
    if (file.size > MAX_FILE || run.total + file.size > MAX_TOTAL) { run.tooBig.add(key); return null; }
    run.total += file.size;
    if (css || /\.css$/i.test(key)) {
      if (stack.has(key)) return null; // @import cycle
      const inner = new Set(stack).add(key);
      const text = await file.text();
      const subs = new Map<string, string>();
      await Promise.all(findCssUrls(text).filter((c) => isRelativeRef(c.url)).map(async (c) => {
        let t: URL;
        try { t = new URL(c.url, u); } catch { return; }
        const got = await this.load(t, c.isImport, run, inner);
        if (got) subs.set(c.url, got);
      }));
      return utf8DataUrl('text/css', subs.size ? rewriteCss(text, (x) => subs.get(x) ?? null) : text);
    }
    const stamp = `${file.lastModified}:${file.size}`;
    const hit = this.cache.get(key);
    if (hit && hit.stamp === stamp) return hit.url;
    const url = await readDataUrl(new Blob([file], { type: mimeOf(key) }));
    this.cache.set(key, { stamp, url });
    return url;
  }
}
