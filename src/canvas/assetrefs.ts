/**
 * Relative asset references of a document (images, stylesheets, scripts, fonts via CSS ...) and the
 * preview-only patches that make them load inside the srcdoc canvas. Pure: runs in Node, no DOM.
 *
 * A srcdoc document resolves relative URLs against the EDITOR's address, so `<img src="bild.png">`
 * would never load. Two ways out, both applied to the canvas copy only and never saved:
 *  - `baseHref` (desktop app): a `<base href>` pointing at the document's own URL on the local asset server;
 *  - `urls` (browser with a connected folder): every statically referenced relative URL is replaced by a
 *    data: URL (an opaque-origin sandboxed iframe cannot load the parent's blob: URLs, see README).
 */
import type { Patch } from '../core/patch';
import type { ElInfo, SourceMap } from '../core/sourcemap';

export interface PreviewAssets {
  /** absolute URL of the document itself; relative references resolve against it */
  baseHref?: string | null;
  /** relative reference (as written, decoded) -> URL to load instead */
  urls?: ReadonlyMap<string, string> | null;
}

export type RefKind = 'attr' | 'srcset' | 'css';

export interface AssetRef {
  kind: RefKind;
  /** range in the source text of the URL itself (without quotes) */
  start: number;
  end: number;
  /** the reference as the browser sees it (attribute values decoded) */
  url: string;
  /** the element that carries it */
  el: number;
  /** how the target is used: 'css' targets are stylesheets whose own url()/@import need rewriting too */
  as: 'css' | 'other';
  /** attribute value without quotes in the source: a replacement must add them */
  unquoted?: boolean;
}

/** Relative to the document: no scheme, not `//host`, not `/root`, not `#fragment`, not empty, no template placeholders. */
export function isRelativeRef(url: string): boolean {
  const t = url.trim();
  if (!t || t.startsWith('#') || t.startsWith('/') || t.startsWith('\\')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return false;
  if (t.includes('{{') || t.includes('${')) return false;
  return true;
}

/** `true` for `https://x/`, `//x/`, `data:` ...: a `<base href>` like that must be left alone. */
export function isAbsoluteUrl(url: string): boolean {
  const t = url.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//');
}

/** The document's own `<base href>` (the first one with an href in tree order wins, as in browsers). */
export function ownBase(map: SourceMap): { el: ElInfo; href: string } | null {
  for (const e of map.els) {
    if (e.implicit || e.inTemplate || e.foreign || e.tagLower !== 'base') continue;
    const a = e.attrs.get('href');
    if (a && a.hasValue) return { el: e, href: a.value.trim() };
    if (a && !a.hasValue) return { el: e, href: '' };
  }
  return null;
}

// --------------------------------------------------------------------------------- CSS

export interface CssUrl {
  /** range of the URL text (inside the quotes, if any) relative to the scanned string */
  start: number;
  end: number;
  url: string;
  quoted: boolean;
  /** an @import target: a stylesheet */
  isImport: boolean;
}

const CSS_RE = /\/\*[\s\S]*?(?:\*\/|$)|\burl\(\s*(?:"((?:\\[\s\S]|[^"\\\n])*)"|'((?:\\[\s\S]|[^'\\\n])*)'|((?:\\[\s\S]|[^)"'\s\\])*))\s*\)|@import\s+(?:"((?:\\[\s\S]|[^"\\\n])*)"|'((?:\\[\s\S]|[^'\\\n])*)')|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/gi;

/** url(...) and `@import "..."` targets in CSS text, skipping comments and other strings. */
export function findCssUrls(css: string): CssUrl[] {
  const out: CssUrl[] = [];
  CSS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CSS_RE.exec(css))) {
    const idx = [1, 2, 3, 4, 5].find((i) => m![i] !== undefined);
    if (idx === undefined) continue; // comment or plain string
    const val = m[idx];
    const quoted = idx !== 3;
    // position of the captured value inside the match
    let rel: number;
    if (idx === 3) {
      const open = m[0].indexOf('(') + 1;
      rel = open + (/^\s*/.exec(m[0].slice(open))![0].length);
    } else {
      const q = idx === 1 || idx === 4 ? '"' : "'";
      rel = m[0].indexOf(q) + 1;
    }
    const start = m.index + rel;
    const isImport = idx === 4 || idx === 5 || /@import\s*$/i.test(css.slice(Math.max(0, m.index - 40), m.index));
    out.push({ start, end: start + val.length, url: unescapeCss(val), quoted, isImport });
  }
  return out;
}

function unescapeCss(s: string): string {
  if (!s.includes('\\')) return s;
  return s.replace(/\\([0-9a-f]{1,6})\s?|\\([\s\S])/gi, (_m, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCodePoint(parseInt(hex, 16) || 0xfffd) : ch === '\n' ? '' : ch!));
}

/** Replace url()/@import targets; `map` returns the new URL or null to keep the reference. */
export function rewriteCss(css: string, map: (url: string, isImport: boolean) => string | null): string {
  let out = '';
  let pos = 0;
  for (const u of findCssUrls(css)) {
    const rep = map(u.url, u.isImport);
    if (rep == null) continue;
    out += css.slice(pos, u.start) + (u.quoted ? rep.replace(/["'\\\n]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ') : rep.replace(/[()"'\s\\]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' '));
    pos = u.end;
  }
  return out + css.slice(pos);
}

// ------------------------------------------------------------------------------ srcset

/** Candidate URLs of a srcset value with their offsets in that value (HTML spec parsing, simplified). */
export function parseSrcset(v: string): { start: number; end: number; url: string }[] {
  const out: { start: number; end: number; url: string }[] = [];
  let i = 0;
  const n = v.length;
  const ws = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
  while (i < n) {
    while (i < n && (ws(v[i]) || v[i] === ',')) i++;
    if (i >= n) break;
    const s = i;
    while (i < n && !ws(v[i])) i++;
    let e = i;
    let url = v.slice(s, e);
    if (url.endsWith(',')) {
      while (e > s && v[e - 1] === ',') e--;
      url = v.slice(s, e);
    } else {
      // descriptors up to the next comma outside parentheses
      let depth = 0;
      while (i < n) {
        const c = v[i];
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === ',' && depth === 0) break;
        i++;
      }
    }
    if (url) out.push({ start: s, end: e, url });
  }
  return out;
}

// ----------------------------------------------------------------------- document refs

/** element -> attributes that load a subresource (navigation targets such as a[href] are left out) */
const URL_ATTRS: Record<string, string[]> = {
  img: ['src'],
  script: ['src'],
  iframe: ['src'],
  frame: ['src'],
  embed: ['src'],
  video: ['src', 'poster'],
  audio: ['src'],
  source: ['src'],
  track: ['src'],
  input: ['src'],
  object: ['data'],
  body: ['background'],
  table: ['background'],
  td: ['background'],
  th: ['background'],
  image: ['href', 'xlink:href'],
  feimage: ['href', 'xlink:href'],
};
const LINK_RELS = /(^|\s)(stylesheet|icon|shortcut|apple-touch-icon|preload|modulepreload|prefetch)(\s|$)/i;

function attrRef(map: SourceMap, e: ElInfo, name: string, as: AssetRef['as']): AssetRef | null {
  const a = e.attrs.get(name);
  if (!a || !a.hasValue) return null;
  const raw = map.text.slice(a.valueStart, a.valueEnd);
  // only rewrite when the raw text IS the value (no entities), so the replacement range is exact
  if (raw !== a.value) return isRelativeRef(a.value) ? { kind: 'attr', start: -1, end: -1, url: a.value.trim(), el: e.id, as } : null;
  const lead = raw.length - raw.trimStart().length;
  const url = raw.trim();
  if (!isRelativeRef(url)) return null;
  return { kind: 'attr', start: a.valueStart + lead, end: a.valueStart + lead + url.length, url, el: e.id, as, unquoted: a.quote === '' };
}

/**
 * Every relative subresource reference that the HTML itself contains: URL attributes, srcset, `url()` and
 * `@import` in style attributes and <style> elements. References a script builds at runtime are not visible here.
 * Refs with `start === -1` were found but cannot be rewritten in place (entity-encoded values).
 */
export function findAssetRefs(map: SourceMap): AssetRef[] {
  const out: AssetRef[] = [];
  for (const e of map.els) {
    if (e.implicit || e.readOnly === 'start tag does not match source') continue;
    const tag = e.tagLower;
    for (const name of URL_ATTRS[tag] ?? []) {
      if (tag === 'input' && (e.attrs.get('type')?.value ?? '').toLowerCase() !== 'image') continue;
      const r = attrRef(map, e, name, 'other');
      if (r) out.push(r);
    }
    if (tag === 'link' && !e.foreign) {
      const rel = e.attrs.get('rel')?.value ?? '';
      if (LINK_RELS.test(rel)) {
        const css = /(^|\s)stylesheet(\s|$)/i.test(rel) || (e.attrs.get('as')?.value ?? '').toLowerCase() === 'style';
        const r = attrRef(map, e, 'href', css ? 'css' : 'other');
        if (r) out.push(r);
      }
    }
    if ((tag === 'img' || tag === 'source') && !e.foreign) {
      const a = e.attrs.get('srcset');
      if (a && a.hasValue) {
        const raw = map.text.slice(a.valueStart, a.valueEnd);
        for (const c of parseSrcset(a.value)) {
          if (!isRelativeRef(c.url)) continue;
          if (raw === a.value) out.push({ kind: 'srcset', start: a.valueStart + c.start, end: a.valueStart + c.end, url: c.url, el: e.id, as: 'other', unquoted: a.quote === '' });
          else out.push({ kind: 'srcset', start: -1, end: -1, url: c.url, el: e.id, as: 'other' });
        }
      }
    }
    const st = e.attrs.get('style');
    if (st && st.hasValue && st.value.includes('url(')) {
      const raw = map.text.slice(st.valueStart, st.valueEnd);
      const exact = raw === st.value;
      for (const u of findCssUrls(st.value)) {
        if (!isRelativeRef(u.url)) continue;
        out.push(exact ? { kind: 'css', start: st.valueStart + u.start, end: st.valueStart + u.end, url: u.url, el: e.id, as: 'other', unquoted: st.quote === '' } : { kind: 'css', start: -1, end: -1, url: u.url, el: e.id, as: 'other' });
      }
    }
    if (tag === 'style' && !e.foreign && e.inner.start >= 0 && e.inner.end >= e.inner.start) {
      const css = map.text.slice(e.inner.start, e.inner.end);
      for (const u of findCssUrls(css)) {
        if (!isRelativeRef(u.url)) continue;
        out.push({ kind: 'css', start: e.inner.start + u.start, end: e.inner.start + u.end, url: u.url, el: e.id, as: u.isImport ? 'css' : 'other' });
      }
    }
  }
  return out;
}

/** Escape a URL for an HTML attribute value (double-quoted). */
export function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The `<base>` element for the canvas copy, or null when none is needed:
 *  - no own `<base href>`: point at the document's own URL;
 *  - own relative `<base href="sub/">`: resolve it against the document URL (ours comes first, so it wins);
 *  - own absolute `<base href="https://...">`: leave the document alone.
 */
export function baseElement(map: SourceMap, docUrl: string): string | null {
  const own = ownBase(map);
  let href = docUrl;
  if (own) {
    if (isAbsoluteUrl(own.href)) return null;
    try {
      href = new URL(own.href, docUrl).href;
    } catch {
      return null;
    }
  }
  return `<base data-wysiwyg-ui href="${escapeAttr(href)}">`;
}

/** Patches that replace references with entries of `urls` (canvas copy only). */
export function urlPatches(map: SourceMap, urls: ReadonlyMap<string, string>): Patch[] {
  const out: Patch[] = [];
  for (const r of findAssetRefs(map)) {
    if (r.start < 0) continue;
    const rep = urls.get(r.url);
    if (rep == null) continue;
    let text: string;
    if (r.kind === 'css') {
      // inside CSS: keep it a valid url token / string, and never able to close a <style> or attribute
      text = rep.replace(/[()"'\s\\<>&]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ');
      if (r.unquoted) continue; // unquoted style attribute with url(): leave alone (rare)
    } else {
      text = escapeAttr(rep);
      if (r.unquoted) {
        if (r.kind === 'srcset') continue;
        text = `"${text}"`;
      }
    }
    out.push({ start: r.start, end: r.end, text });
  }
  return out;
}
