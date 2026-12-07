import type { Patch } from './patch';
import type { ElInfo, SourceMap } from './sourcemap';
import { scanJs, type JsTok } from './jsscan';
import { encodeJsString } from './scriptstrings';
import { lineInfo, scriptTokens } from './scriptvalues';

// An <img :src="coverImage"> (Vue `:src` / `v-bind:src`, Alpine `:src` / `x-bind:src`) shows what the script value says:
// the framework writes the attribute when the page runs, so a static `src` in the file is overwritten at once. To replace
// such a picture, the string literal that holds the value has to change. This module follows the binding to that literal,
// and only when it is exactly one literal; everything else (computed values, list entries, several assignments) is
// reported with a reason instead of guessed.

/** image attributes whose bound form decides the picture (lazy-load variants included, see LAZY_SRC in ops.ts) */
const PICTURE_ATTRS = new Set(['src', 'data-src', 'data-lazy-src', 'data-original', 'data-lazy', 'srcset', 'data-srcset', 'data-lazy-srcset']);
const BIND = /^(?::|v-bind:|x-bind:)([\w-]+)$/;
const PATH = /^[A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*$/;

export interface BoundAttr {
  /** attribute as written, e.g. `:src` */
  name: string;
  /** the attribute it binds, e.g. `src` */
  target: string;
  /** the bound expression, trimmed */
  expr: string;
}

/** The literal in the file that holds the picture's URL. */
export interface BoundLiteral {
  /** inner range of the literal, without quotes */
  start: number;
  end: number;
  quote: string;
  /** quote of the HTML attribute the literal is written in ('' inside a <script>) */
  wrap: string;
  line: number;
  /** the property / variable name, '' when the bound expression is the literal itself */
  key: string;
}

export type BoundImage =
  | { ok: true; attrs: BoundAttr[]; places: BoundLiteral[] }
  | { ok: false; attrs: BoundAttr[]; message: string };

/** Picture attributes of `e` that a template framework binds. */
export function boundPictureAttrs(e: ElInfo): BoundAttr[] {
  const out: BoundAttr[] = [];
  for (const a of e.attrList) {
    const m = BIND.exec(a.name);
    if (m && PICTURE_ATTRS.has(m[1])) out.push({ name: a.rawName || a.name, target: m[1], expr: a.hasValue ? a.value.trim() : '' });
  }
  return out;
}

/** Names a `v-for` / `x-for` / slot scope introduces (`(slide, i) in slides`, `{ id, src } of items`, `{ item }`). */
function scopeNames(value: string, loop: boolean): string[] {
  let left = value;
  if (loop) {
    const m = /^([\s\S]*?)\s+(?:in|of)\s+[\s\S]*$/.exec(value.trim());
    if (!m) return [];
    left = m[1];
  }
  // property names of a destructuring (`{ src: url }`) are not variables, only what stands behind the colon is
  left = left.replace(/[A-Za-z_$][\w$]*\s*:/g, ' ');
  return left.match(/[A-Za-z_$][\w$]*/g) ?? [];
}

/** Variables the element sees from loops and slots around it (and on it). */
function scopeVars(map: SourceMap, e: ElInfo): Map<string, string> {
  const out = new Map<string, string>();
  for (let c: ElInfo | null = e; c; c = c.parent >= 0 ? map.els[c.parent] : null) {
    for (const a of c.attrList) {
      const loop = a.name === 'v-for' || a.name === 'x-for';
      const slot = a.name === 'v-slot' || a.name.startsWith('v-slot:') || a.name.startsWith('#') || a.name === 'slot-scope';
      if (!(loop || slot) || !a.hasValue) continue;
      for (const n of scopeNames(a.value, loop)) if (!out.has(n)) out.set(n, a.name);
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/[$]/g, '\\$');

interface Def {
  /** offset of the name */
  at: number;
  literal: BoundLiteral | null;
}

/** Is the literal ending at `pos` (after its closing quote) the whole value, not the start of `'a' + b`? */
function standsAlone(text: string, pos: number, end: number): boolean {
  let i = pos;
  let nl = false;
  while (i < end && /\s/.test(text[i])) { if (text[i] === '\n' || text[i] === '\r') nl = true; i++; }
  if (i >= end) return true;
  const c = text[i];
  if (/[,;})\]]/.test(c)) return true;
  // a new statement on the next line (no semicolon)
  return nl && /[A-Za-z_$]/.test(c);
}

/** Every place in the inline scripts and framework attributes that gives `key` a value. */
function definitions(map: SourceMap, key: string): Def[] {
  const text = map.text;
  const k = esc(key);
  const re = new RegExp(
    [
      `[{,]\\s*(["']?)${k}\\1\\s*:(?!:)`, // { key: ... }
      `\\b(?:const|let|var)\\s+${k}\\s*=(?![=>])`, // const key = ...
      `(?<![\\w$.])(?:[\\w$]+\\s*\\.\\s*)*${k}\\s*=(?![=>])`, // key = ..., this.key = ..., state.key = ...
      `[{,]\\s*(?:(?:get|async)\\s+)?${k}\\s*\\(`, // { key() { ... } }, computed / getter
    ].join('|'),
    'g',
  );
  const out: Def[] = [];
  for (const { region, toks } of scriptTokens(map)) {
    const strs = toks.filter((t) => t.k === 'str' || t.k === 'tpl');
    const inLiteral = (p: number) => strs.some((t) => p >= t.start && p < t.end);
    const src = text.slice(region.start, region.end);
    re.lastIndex = 0;
    for (let m = re.exec(src); m; m = re.exec(src)) {
      const at = region.start + m.index + m[0].lastIndexOf(key);
      if (inLiteral(at)) continue;
      const after = region.start + m.index + m[0].length;
      out.push({ at, literal: m[0].endsWith('(') ? null : literalAt(map, toks, after, region.end, region.attrQuote, key) });
    }
  }
  return out;
}

/** The literal that starts right after `pos` (spaces skipped) and is the whole value; null for any other expression. */
function literalAt(map: SourceMap, toks: JsTok[], pos: number, end: number, wrap: string, key: string): BoundLiteral | null {
  const text = map.text;
  let i = pos;
  while (i < end && /\s/.test(text[i])) i++;
  const t = toks.find((x) => x.start === i + 1 && (x.k === 'str' || x.k === 'tpl'));
  if (!t) return null;
  if (t.k === 'str' && t.jsxAttr) return null;
  if (t.k === 'tpl' && (t.quasis.length !== 1 || t.quasis[0].start !== t.start || t.quasis[0].end !== t.end)) return null;
  if (!standsAlone(text, t.end + 1, end)) return null;
  const quote = t.k === 'str' ? t.quote : '`';
  return { start: t.start, end: t.end, quote, wrap, line: lineInfo(text, t.start, t.end).line, key };
}

const lineOf = (map: SourceMap, at: number) => map.text.slice(0, at).split('\n').length;

/** Follow one binding to its literal, or say in words why that is not possible. */
function resolveOne(map: SourceMap, e: ElInfo, b: BoundAttr): BoundLiteral | string {
  const how = `Its picture comes from the script: ${b.name}="${b.expr.length > 60 ? b.expr.slice(0, 57) + '...' : b.expr}"`;
  const codeView = 'Change it in the code view (</> Code)';
  if (b.target.includes('srcset')) return `${how} sets a list of image candidates, which this dialog cannot rewrite. ${codeView}.`;
  const a = e.attrs.get(b.name.toLowerCase())!;
  // the expression is a literal itself: :src="'img/cover.png'"
  if (/^["'`]/.test(b.expr)) {
    const raw = map.text.slice(a.valueStart, a.valueEnd);
    const toks = raw.includes('&') ? [] : scanJs(map.text, a.valueStart, a.valueEnd);
    const lit = toks.length === 1 ? literalAt(map, toks, a.valueStart, a.valueEnd, a.quote, '') : null;
    if (lit) return lit;
    return `${how}, an expression and not one fixed address. ${codeView}.`;
  }
  if (!PATH.test(b.expr)) return `${how}, which the script computes. ${codeView}, or change the values it is computed from.`;
  const parts = b.expr.split(/\s*(?:\?\.|\.)\s*/);
  const scope = scopeVars(map, e).get(parts[0]);
  if (scope) return `${how}, a field of each entry of the list that ${scope} repeats, so every copy can show a different picture. Change the "${parts[parts.length - 1]}" of that entry in the script (code view, </> Code).`;
  const key = parts[parts.length - 1];
  const defs = definitions(map, key);
  if (!defs.length) return `${how}, but "${key}" is not given a value in this file (an external script or a computed value sets it). ${codeView}.`;
  if (defs.length > 1) return `${how}, and "${key}" is set in ${defs.length} places (lines ${[...new Set(defs.map((d) => lineOf(map, d.at)))].join(', ')}), so it is not clear which one to change. ${codeView}.`;
  const lit = defs[0].literal;
  if (!lit) return `${how}, and the script computes "${key}" (line ${lineOf(map, defs[0].at)}). ${codeView}: replace that expression with the new address in quotes.`;
  return lit;
}

/**
 * The bound picture of <img> `id`: null when no framework binds its source (write the attributes as usual), the literals
 * to rewrite when every binding leads to exactly one string literal, otherwise a message for the user.
 */
export function resolveBoundImage(map: SourceMap, id: number): BoundImage | null {
  const e = map.els[id];
  if (!e) return null;
  const attrs = boundPictureAttrs(e);
  if (!attrs.length) return null;
  const places: BoundLiteral[] = [];
  for (const b of attrs) {
    const r = resolveOne(map, e, b);
    if (typeof r === 'string') return { ok: false, attrs, message: `${r} The file was not changed.` };
    if (!places.some((p) => p.start === r.start)) places.push(r);
  }
  return { ok: true, attrs, places };
}

const amp = (s: string) => s.split('&').join('&amp;');
const quoteRef = (s: string, q: string) => (q === '"' ? s.split('"').join('&quot;') : q === "'" ? s.split("'").join('&#39;') : s);

/** `url` written into a literal: JS string escapes, and inside an HTML attribute character references on top. */
export function encodeUrlLiteral(url: string, quote: string, wrap: string): string {
  let s = encodeJsString(url, quote);
  // `</script` or `<!--` would end / confuse the <script> element; `\x3C` is the same character for JS
  if (!wrap) s = s.replace(/<(?=\/script|!--)/gi, '\\x3C');
  else s = quoteRef(amp(s), wrap);
  return s;
}

export function boundImagePatches(places: BoundLiteral[], url: string): Patch[] {
  return places.map((p) => ({ start: p.start, end: p.end, text: encodeUrlLiteral(url, p.quote, p.wrap) })).sort((a, b) => a.start - b.start);
}
