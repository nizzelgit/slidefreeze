import type { Patch } from './patch';
import { explicitChildren, type ElInfo, type SourceMap } from './sourcemap';
import { scanUnits } from './entities';
import { scanJs } from './jsscan';
import { lineInfo, scriptTokens } from './scriptvalues';

// Text a script writes into the page ("Erstelle das Bild einer Katze ...") lives somewhere in the file:
// in a string literal, in a piece of a template literal, between JSX tags, in a data-attribute a script
// reads, or as plain text inside an element a library redraws (Mermaid, highlight.js). This module finds
// those places for a text shown on the page and rewrites exactly the matched characters.

export type ScriptStringKind = 'string' | 'jsx' | 'attr' | 'page' | 'part' | 'markup';

/** one decoded character of a carrier with its raw range in the file */
interface VUnit {
  start: number;
  end: number;
  ch: string;
  /** a tag was removed between the previous visible character and this one */
  brk: boolean;
}

interface Enc {
  /** quote of the JS string/template the text sits in, '' when it is not in a JS literal */
  js: string;
  /** the text is HTML: `&`, `<`, `>` are written as character references */
  html: boolean;
  jsx: '' | 'text' | 'attr';
  /** quote of the HTML attribute the text itself is the value of */
  attr: string;
  /** quote of the HTML attribute that holds the script code the literal is part of */
  wrap: string;
  /** Mermaid diagram source: brackets and quotes are syntax */
  mermaid: boolean;
}

export interface ScriptString {
  /** raw range that is replaced: the matched text without surrounding whitespace */
  start: number;
  end: number;
  quote: string;
  /** the matched text as it is shown */
  value: string;
  kind: ScriptStringKind;
  /** higher = more likely the source of the shown text */
  rank: number;
  line: number;
  context: string;
  /** offset and length of the match inside `context` */
  at: number;
  len: number;
  /** @internal */
  enc: Enc;
  /** @internal visible characters of the match */
  units: VUnit[];
  /** @internal for every character of `value`, the index of its unit */
  ni: number[];
  /** @internal number of stretches of text the match is made of (more than one: tags lie in between) */
  pieces: number;
}

const BS = '\\';

function jsUnits(src: string, start: number, end: number): VUnit[] | null {
  const out: VUnit[] = [];
  for (let i = start; i < end; i++) {
    const c = src[i];
    if (c !== BS) { out.push({ start: i, end: i + 1, ch: c, brk: false }); continue; }
    const s = i;
    const n = src[++i];
    let ch: string;
    if (n === 'n') ch = '\n';
    else if (n === 't') ch = '\t';
    else if (n === 'r') ch = '\r';
    else if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 1, i + 5))) { ch = String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16)); i += 4; }
    else if (n === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 1, i + 3))) { ch = String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16)); i += 2; }
    else if (n === undefined || i >= end || /[0-9bfvu\r\n]/.test(n)) return null;
    else ch = n;
    out.push({ start: s, end: i + 1, ch, brk: false });
  }
  return out;
}

function unescapeJs(raw: string): string | null {
  const u = jsUnits(raw, 0, raw.length);
  return u ? u.map((x) => x.ch).join('') : null;
}

const TAG = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^<>]*>/g;
const HTMLISH = /<\/?[a-zA-Z][^<>]*>|&(?:[a-zA-Z]+|#\d+|#[xX][0-9a-fA-F]+);/;

/** Reads `units` as HTML: character references are decoded and tags dropped (the next character is marked `brk`). */
function htmlLayer(units: VUnit[], mode: 'text' | 'attr', dropTags: boolean): VUnit[] {
  // each unit must be one UTF-16 code unit so that positions in `joined` are unit indexes
  const flat: VUnit[] = [];
  for (const u of units) for (const ch of u.ch.split('')) flat.push({ ...u, ch });
  const joined = flat.map((u) => u.ch).join('');
  const inTag = new Uint8Array(joined.length);
  if (dropTags) for (const m of joined.matchAll(TAG)) inTag.fill(1, m.index, m.index! + m[0].length);
  const out: VUnit[] = [];
  let brk = false;
  for (const h of scanUnits(joined, 0, joined.length, mode)) {
    if (inTag[h.start]) { brk = true; continue; }
    if (h.end <= h.start || !h.ch) continue;
    out.push({ start: flat[h.start].start, end: flat[h.end - 1].end, ch: h.ch, brk });
    brk = false;
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** `units` as a whitespace-collapsed, trimmed string plus, for each of its characters, the unit it comes from. */
function normalized(units: VUnit[]): { s: string; ni: number[] } {
  let s = '';
  const ni: number[] = [];
  let ws = true; // swallows leading whitespace
  for (let i = 0; i < units.length; i++) {
    const ch = units[i].ch;
    if (/^\s+$/.test(ch)) {
      if (!ws) { s += ' '; ni.push(i); ws = true; }
      continue;
    }
    ws = false;
    for (const c of ch.split('')) { s += c; ni.push(i); }
  }
  if (s.endsWith(' ')) { s = s.slice(0, -1); ni.pop(); }
  return { s, ni };
}

interface Carrier {
  start: number;
  end: number;
  kind: ScriptStringKind;
  enc: Enc;
  /** only a match of the whole carrier counts */
  wholeOnly: boolean;
}

const WORD = /[\p{L}\p{N}]/u;

function matchCarrier(text: string, c: Carrier, want: string, parts: boolean, out: ScriptString[]) {
  if (c.end - c.start < want.length) return;
  let units: VUnit[] | null;
  if (c.enc.js && c.enc.jsx !== 'attr') {
    units = jsUnits(text, c.start, c.end);
    if (!units) return;
    c.enc.html = HTMLISH.test(units.map((u) => u.ch).join(''));
    if (c.enc.html) units = htmlLayer(units, 'text', true);
  } else {
    const raw: VUnit[] = [];
    for (let i = c.start; i < c.end; i++) raw.push({ start: i, end: i + 1, ch: text[i], brk: false });
    units = htmlLayer(raw, c.enc.attr || c.enc.jsx === 'attr' ? 'attr' : 'text', c.kind === 'page');
  }
  const { s, ni } = normalized(units);
  if (s.length < want.length) return;
  let found = 0;
  for (let p = s.indexOf(want); p >= 0 && found < 8; p = s.indexOf(want, p + 1)) {
    const whole = p === 0 && want.length === s.length;
    if (!whole) {
      if (!parts || c.wholeOnly) break;
      // a part must be a whole word or phrase, not the inside of a word
      if ((p > 0 && WORD.test(s[p - 1]) && WORD.test(want[0])) || (p + want.length < s.length && WORD.test(s[p + want.length]) && WORD.test(want[want.length - 1]))) continue;
    }
    const ua = ni[p];
    const ub = ni[p + want.length - 1] + 1;
    const mu = units.slice(ua, ub);
    let pieces = 1;
    for (let i = 1; i < mu.length; i++) if (mu[i].brk) pieces++;
    const start = mu[0].start;
    const end = mu[mu.length - 1].end;
    const kind: ScriptStringKind = pieces > 1 ? 'markup' : whole || c.kind === 'page' ? c.kind : 'part';
    const li = lineInfo(text, start, end);
    out.push({
      start, end, quote: c.enc.js, value: want, kind,
      rank: kind === 'page' ? 95 : kind === 'markup' ? (whole ? 85 : 45) : kind === 'part' ? 50 : 100,
      ...li, len: Math.max(1, Math.min(end - start, li.context.length - li.at)),
      enc: c.enc, units: mu, ni: ni.slice(p, p + want.length).map((i) => i - ua), pieces,
    });
    found++;
  }
}

const enc = (o: Partial<Enc>): Enc => ({ js: '', html: false, jsx: '', attr: '', wrap: '', mermaid: false, ...o });

function carriers(map: SourceMap, host: ElInfo | undefined): Carrier[] {
  const out: Carrier[] = [];
  for (const { region, toks } of scriptTokens(map)) {
    const wrap = region.attrQuote;
    for (const t of toks) {
      if (t.k === 'str') out.push({ start: t.start, end: t.end, kind: 'string', enc: enc({ js: t.quote, jsx: t.jsxAttr ? 'attr' : '', wrap }), wholeOnly: false });
      else if (t.k === 'tpl') for (const q of t.quasis) if (q.end > q.start) out.push({ start: q.start, end: q.end, kind: 'string', enc: enc({ js: '`', wrap }), wholeOnly: false });
      if (t.k === 'jsx') out.push({ start: t.start, end: t.end, kind: 'jsx', enc: enc({ jsx: 'text' }), wholeOnly: false });
    }
  }
  for (const e of map.els) {
    if (e.implicit || e.inTemplate || e.readOnly) continue;
    for (const a of e.attrList) {
      if (a.hasValue && a.quote && /^data-/.test(a.name)) out.push({ start: a.valueStart, end: a.valueEnd, kind: 'attr', enc: enc({ attr: a.quote }), wholeOnly: true });
    }
  }
  // a library redrew an element from its own text: the clicked element's nearest file ancestor (diagram source, highlighted
  // code), and every Mermaid diagram of the file (its labels are found by typing them into "# Value" too)
  const redrawn = (e: ElInfo) => !e.implicit && !e.readOnly && !e.inTemplate && !/^(html|head|body|script|style|template)$/.test(e.tagLower) && e.inner.end > e.inner.start;
  const isMermaid = (e: ElInfo) => /(^|\s)mermaid(\s|$)/.test(e.attrs.get('class')?.value ?? '');
  const page = (e: ElInfo, mermaid: boolean) => out.push({ start: e.inner.start, end: e.inner.end, kind: 'page', enc: enc({ html: true, mermaid }), wholeOnly: false });
  if (host && redrawn(host) && (isMermaid(host) || /^(pre|code)$/.test(host.tagLower) || explicitChildren(map, host).length === 0)) page(host, isMermaid(host));
  for (const e of map.els) if (e !== host && redrawn(e) && isMermaid(e) && explicitChildren(map, e).length === 0) page(e, true);
  return out;
}

export interface FindOptions {
  /** nearest element of the file around the clicked script-made element: its own text is searched too */
  host?: ElInfo;
  /** also accept the text as a part of a longer script text (a whole word or phrase) */
  parts?: boolean;
}

/**
 * Places in the file that spell out the text shown on the page, best candidates first:
 * a whole string literal / JSX text / data-attribute, a string with inline markup whose visible text it is,
 * or (with `parts`) a phrase inside a longer string.
 */
export function findScriptStrings(map: SourceMap, shown: string, opts: FindOptions = {}): ScriptString[] {
  const want = norm(shown);
  const out: ScriptString[] = [];
  if (!want) return out;
  // a short or purely numeric fragment occurs inside too many unrelated strings to be offered as a part
  const parts = opts.parts === true && want.length >= 3 && /\p{L}/u.test(want);
  for (const c of carriers(map, opts.host)) matchCarrier(map.text, c, want, parts || c.kind === 'page', out);
  return out.sort((a, b) => b.rank - a.rank || a.start - b.start);
}

/** The innermost `{ ... }` around `pos`, by counting braces (good enough to tell the objects of a data array apart). */
function enclosingBlock(text: string, pos: number): [number, number] | null {
  const lo = Math.max(0, pos - 20000), hi = Math.min(text.length, pos + 20000);
  let depth = 0, start = -1;
  for (let i = pos - 1; i >= lo; i--) {
    if (text[i] === '}') depth++;
    else if (text[i] === '{') { if (depth === 0) { start = i; break; } depth--; }
  }
  if (start < 0) return null;
  depth = 0;
  for (let i = pos; i < hi; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { if (depth === 0) return [start, i + 1]; depth--; }
  }
  return null;
}

/**
 * Which candidates to tick by default. One candidate, or one that clearly ranks first, is ticked; equal
 * candidates are told apart by the other texts shown next to the clicked one (`around`): the literal that
 * stands closest to those texts in the file wins. Without a clear winner nothing is ticked.
 */
export function pickBest(map: SourceMap, cands: ScriptString[], around: string[] = []): number[] {
  if (cands.length <= 1) return cands.length ? [0] : [];
  const top = Math.max(...cands.map((c) => c.rank));
  const tops = cands.map((c, i) => ({ c, i })).filter((x) => x.c.rank === top);
  if (tops.length === 1) return [tops[0].i];
  const votes = new Map<number, number>();
  const text = map.text;
  const blocks = new Map(tops.map((x) => [x.i, enclosingBlock(text, x.c.start)] as const));
  for (const t of new Set(around.map(norm))) {
    if (t.length < 3 || t === cands[0].value) continue;
    const at = text.indexOf(t);
    if (at < 0 || text.indexOf(t, at + 1) >= 0) continue; // only texts that occur exactly once say where we are
    // a text written in the same { ... } as a candidate belongs to it (one object per slide); a text outside every such block says nothing
    const inBlock = tops.filter((x) => { const r = blocks.get(x.i); return !!r && at >= r[0] && at < r[1]; });
    if (!inBlock.length) continue;
    let best = -1, bestD = Infinity, tie = false;
    for (const { c, i } of inBlock) {
      const d = Math.abs(c.start - at);
      if (d < bestD) { best = i; bestD = d; tie = false; } else if (d === bestD) tie = true;
    }
    if (best >= 0 && !tie) votes.set(best, (votes.get(best) ?? 0) + 1);
  }
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) return [ranked[0][0]];
  return [];
}

export function encodeJsString(value: string, quote: string): string {
  let out = value.split(BS).join(BS + BS).split('\r').join(BS + 'r').split(' ').join(BS + 'u2028').split(' ').join(BS + 'u2029');
  if (quote === '`') out = out.split('`').join(BS + '`').split('${').join(BS + '${');
  else out = out.split('\n').join(BS + 'n').split(quote).join(BS + quote);
  return out;
}

const amp = (s: string) => s.split('&').join('&amp;');
const quoteRef = (s: string, q: string) => (q === '"' ? s.split('"').join('&quot;') : q === "'" ? s.split("'").join('&#39;') : s);

/** `value` written for the place `e` describes. */
function encodeFor(e: Enc, value: string): string {
  let s = value;
  if (e.jsx === 'text') return amp(s).split('<').join('&lt;').split('>').join('&gt;').split('{').join('&#123;').split('}').join('&#125;');
  if (e.jsx === 'attr') return quoteRef(amp(s), e.js);
  if (e.attr) return quoteRef(amp(s), e.attr);
  if (e.html) s = amp(s).split('<').join('&lt;').split('>').join('&gt;');
  if (e.js) s = encodeJsString(s, e.js);
  if (e.wrap) s = quoteRef(amp(s), e.wrap);
  return s;
}

const MERMAID_SYNTAX = /[[\]{}()|"<>;#]/g;

/** The one changed stretch between the shown text and the new text, as a range of the candidate's units. */
function changedStretch(c: ScriptString, newText: string): { start: number; end: number; text: string } | null | 'same' {
  const old = c.value;
  const nw = norm(newText);
  if (nw === old) return 'same';
  let p = 0;
  while (p < old.length && p < nw.length && old[p] === nw[p]) p++;
  let s = 0;
  while (s < old.length - p && s < nw.length - p && old[old.length - 1 - s] === nw[nw.length - 1 - s]) s++;
  const mid = nw.slice(p, nw.length - s);
  const u = c.units;
  if (p === old.length - s) {
    // nothing removed: the new characters go behind the character in front of them (or before the first one)
    const pos = p > 0 ? u[c.ni[p - 1]].end : u[0].start;
    return { start: pos, end: pos, text: mid };
  }
  const ua = c.ni[p];
  let ub = c.ni[old.length - s - 1] + 1;
  while (ub < u.length && /^\s+$/.test(u[ub].ch) && /^\s+$/.test(u[ub - 1].ch)) ub++;
  for (let i = ua + 1; i < ub; i++) if (u[i].brk) return null;
  return { start: u[ua].start, end: u[ub - 1].end, text: mid };
}

/** Why `newText` cannot be written to this place, in words for the user; null when it can. */
export function textChangeProblem(c: ScriptString, newText: string): string | null {
  if (!norm(newText)) return 'Enter the new text.';
  if (c.enc.mermaid) {
    const had = new Set(c.value.match(MERMAID_SYNTAX) ?? []);
    const bad = (norm(newText).match(MERMAID_SYNTAX) ?? []).filter((ch) => !had.has(ch));
    if (bad.length) return `A diagram label cannot contain ${[...new Set(bad)].join(' ')} here: these characters draw the diagram.`;
  }
  if (c.pieces > 1 && changedStretch(c, newText) === null) return 'This text has formatted parts (bold, colour). Change one part at a time.';
  return null;
}

/** Replace the chosen places; whitespace around the matched text stays as it is. */
export function stringPatches(chosen: ScriptString[], newText: string): Patch[] {
  const out: Patch[] = [];
  const text = norm(newText);
  if (!text) return out;
  for (const c of chosen) {
    if (textChangeProblem(c, newText)) continue;
    if (c.pieces > 1) {
      const ch = changedStretch(c, newText);
      if (ch && ch !== 'same') out.push({ start: ch.start, end: ch.end, text: encodeFor(c.enc, ch.text) });
    } else out.push({ start: c.start, end: c.end, text: encodeFor(c.enc, text) });
  }
  // the same place can be reached twice (a part of a literal and the literal): keep the first
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out.filter((p, i) => i === 0 || p.start >= out[i - 1].end);
}

// ---- whole literals, for callers that search inside them (formulas)

export function scanJsStrings(src: string, from: number, to: number): { start: number; end: number; quote: string }[] {
  const out: { start: number; end: number; quote: string }[] = [];
  for (const t of scanJs(src, from, to)) {
    if (t.k === 'str') out.push({ start: t.start, end: t.end, quote: t.quote });
    else if (t.k === 'tpl') out.push({ start: t.start, end: t.end, quote: '`' });
  }
  return out;
}

/** Every string literal (templates as a whole) in the inline JavaScript of the file. */
export function scriptLiterals(map: SourceMap): { start: number; end: number; quote: string }[] {
  const out: { start: number; end: number; quote: string }[] = [];
  for (const { region, toks } of scriptTokens(map)) {
    if (region.attrQuote) continue;
    for (const t of toks) {
      if (t.k === 'str' && !t.jsxAttr) out.push({ start: t.start, end: t.end, quote: t.quote });
      else if (t.k === 'tpl') out.push({ start: t.start, end: t.end, quote: '`' });
    }
  }
  return out;
}

export { unescapeJs };
