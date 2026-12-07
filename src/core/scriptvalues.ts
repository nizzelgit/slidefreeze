import type { Patch } from './patch';
import type { ElInfo, SourceMap } from './sourcemap';
import { scanJs, scriptKind, type JsTok } from './jsscan';

/**
 * Numbers that a page's script writes into the DOM (counters, gauges, "0 -> 57 %") have no text in the
 * file, so they cannot be edited as text. This module finds the literals in the file that produce such a
 * number (inline scripts and data-* attributes) so they can be changed at the source.
 */
export interface ScriptNumber {
  start: number;
  end: number;
  /** the literal exactly as written, e.g. `57` or `.57` */
  text: string;
  where: 'script' | 'attr';
  /** `exact`: the literal is the value; `fraction`: the literal is value / 100 (.57 for 57 %) */
  kind: 'exact' | 'fraction';
  line: number;
  /** `code`: by its position this looks like a setting of the program (radix, index, duration), not content */
  role: 'value' | 'code';
  /** the source line, trimmed and cut around the literal */
  context: string;
  /** literal's offset inside `context` */
  at: number;
}

/** Numeric literals of JS source outside strings, template literals and comments. */
export function scanJsNumbers(src: string, from: number, to: number): { start: number; end: number }[] {
  return scanJs(src, from, to).filter((t) => t.k === 'num' && !t.inTpl).map((t) => ({ start: t.start, end: t.end }));
}

/** A stretch of the file that holds script code: an inline <script>, or an attribute a framework evaluates (x-data, :items). */
export interface ScriptRegion {
  start: number;
  end: number;
  jsx: boolean;
  /** quote of the HTML attribute the code sits in; '' for a <script> element */
  attrQuote: string;
}

const JS_ATTR = /^(?:x-data|x-init|x-text|x-html|x-for|v-for|v-text|v-html|:[\w.-]+|v-bind:[\w.-]+|x-bind:[\w.-]+)$/;
const regionCache = new WeakMap<SourceMap, { region: ScriptRegion; toks: JsTok[] }[]>();

/** Tokens of every inline script of the file (plain and Babel/JSX) and of framework attributes that hold code. */
export function scriptTokens(map: SourceMap): { region: ScriptRegion; toks: JsTok[] }[] {
  const hit = regionCache.get(map);
  if (hit) return hit;
  const out: { region: ScriptRegion; toks: JsTok[] }[] = [];
  const text = map.text;
  for (const e of map.els) {
    if (e.implicit || e.inTemplate) continue;
    if (e.tagLower === 'script') {
      if (e.attrs.has('src')) continue;
      const kind = scriptKind(e.attrs.get('type')?.value);
      if (!kind) continue;
      const region = { start: e.inner.start, end: e.inner.end, jsx: kind === 'jsx', attrQuote: '' };
      out.push({ region, toks: scanJs(text, region.start, region.end, { jsx: region.jsx }) });
      continue;
    }
    for (const a of e.attrList) {
      // character references would shift the offsets, so such attributes are left alone
      if (!a.hasValue || !a.quote || !JS_ATTR.test(a.name) || text.slice(a.valueStart, a.valueEnd).includes('&')) continue;
      const region = { start: a.valueStart, end: a.valueEnd, jsx: false, attrQuote: a.quote };
      out.push({ region, toks: scanJs(text, region.start, region.end) });
    }
  }
  regionCache.set(map, out);
  return out;
}

export function lineInfo(text: string, start: number, end: number) {
  const ls = text.lastIndexOf('\n', start - 1) + 1;
  let le = text.indexOf('\n', end);
  if (le < 0) le = text.length;
  const line = text.slice(0, start).split('\n').length;
  let a = ls, b = le;
  if (b - a > 140) { a = Math.max(ls, start - 60); b = Math.min(le, end + 60); }
  const raw = text.slice(a, b).replace(/\r$/, '');
  const lead = raw.length - raw.trimStart().length;
  return { line, context: raw.trim(), at: start - a - lead };
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** All places in the file that could produce `value` on screen. */
export function findScriptNumbers(map: SourceMap, value: number): ScriptNumber[] {
  const out: ScriptNumber[] = [];
  const text = map.text;
  for (const { toks } of scriptTokens(map)) {
    for (const n of toks) {
      if (n.k !== 'num') continue;
      const lit = text.slice(n.start, n.end);
      const v = Number(lit);
      if (!isFinite(v)) continue;
      const kind = near(v, value) ? 'exact' : value !== 0 && v > 0 && v <= 1 && /\./.test(lit) && near(v * 100, value) ? 'fraction' : null;
      if (kind) out.push({ start: n.start, end: n.end, text: lit, where: 'script', kind, role: n.role, ...lineInfo(text, n.start, n.end) });
    }
  }
  for (const e of map.els) {
    if (e.implicit || e.inTemplate) continue;
    for (const a of e.attrList) {
      if (!a.hasValue || !/^data-/.test(a.name)) continue;
      const raw = text.slice(a.valueStart, a.valueEnd).trim();
      if (!/^\d+(\.\d+)?$/.test(raw) || !near(Number(raw), value)) continue;
      out.push({ start: a.valueStart, end: a.valueEnd, text: text.slice(a.valueStart, a.valueEnd), where: 'attr', kind: 'exact', role: 'value', ...lineInfo(text, a.valueStart, a.valueEnd) });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}

/** Numbers shown in a piece of text ("57%", "1.234,5 €"), in order, without duplicates. */
export function numbersIn(shown: string): number[] {
  const seen = new Set<number>();
  const add = (s: string) => { const v = Number(s); if (isFinite(v)) seen.add(v); };
  // "25.000", "1 234 567", "1,234.5", "1,3": a group separator and a decimal mark look alike, so offer both readings
  for (const m of shown.matchAll(/\d{1,3}(?:[.,  ' ]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g)) {
    const t = m[0];
    const grouped = /^\d{1,3}(?:[.,  ' ]\d{3})+(?:[.,]\d+)?$/.test(t);
    if (grouped) {
      const last = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','));
      const tail = last >= 0 ? t.slice(last + 1) : '';
      // the last separator is a decimal mark unless exactly three digits follow it
      // ... and unless the number starts with 0 ("0.125")
      if (tail.length !== 3 || /^0\D\d{3}$/.test(t)) add(t.slice(0, last).replace(/\D/g, '') + '.' + tail);
      else add(t.replace(/\D/g, ''));
      continue;
    }
    add(t.replace(',', '.'));
  }
  return [...seen];
}

/** How a number typed or shown as text can be meant ("4,2" -> 4.2; "1.240" -> 1240, or 1.24), most likely first. */
export function numberReadings(shown: string): number[] {
  const t = shown.trim();
  const out: number[] = [];
  const first = numbersIn(t)[0];
  if (first !== undefined) out.push(first);
  const m = /\d+[.,]\d+/.exec(t);
  const alt = m ? Number(m[0].replace(',', '.')) : NaN;
  if (isFinite(alt) && /^[^\d]*\d+[.,]\d+[^\d]*$/.test(t) && !out.includes(alt)) out.push(alt);
  return out;
}

/**
 * Of the numbers shown in a text, the one to look up first: a number that is written in the file as content.
 * `hits` is 'value' when such a place exists, 'code' when the number only occurs as a program setting
 * (radix, index, duration), 'none' when it is not in the file at all (calculated, or mid-animation).
 */
export function pickNumber(map: SourceMap, numbers: number[]): { numbers: number[]; hits: 'value' | 'code' | 'none' } {
  let code: number | undefined;
  for (const n of numbers) {
    const f = findScriptNumbers(map, n);
    if (f.some((x) => x.role === 'value')) return { numbers: [n, ...numbers.filter((x) => x !== n)], hits: 'value' };
    if (f.length && code === undefined) code = n;
  }
  return { numbers, hits: code === undefined ? 'none' : 'code' };
}

function fmt(n: number): string {
  return String(+n.toFixed(10));
}

export function replacementFor(o: ScriptNumber, newValue: number): string {
  if (o.kind === 'exact') return fmt(newValue);
  const f = fmt(newValue / 100);
  return o.text.startsWith('.') ? f.replace(/^0(?=\.)/, '') : f;
}

export function valuePatches(chosen: ScriptNumber[], newValue: number): Patch[] {
  return chosen.map((o) => ({ start: o.start, end: o.end, text: replacementFor(o, newValue) })).sort((a, b) => a.start - b.start);
}

/** Does an inline script mention this id (e.g. `#pct57`, getElementById('pct57'))? Marks elements a script fills. */
export function idUsedInScript(map: SourceMap, id: string): boolean {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?<![\\w-])' + esc + '(?![\\w-])');
  for (const e of map.els) {
    if (e.implicit || e.tagLower !== 'script' || e.attrs.has('src')) continue;
    if (re.test(map.text.slice(e.inner.start, e.inner.end))) return true;
  }
  return false;
}


/**
 * Of several places that hold the value shown by a clicked element, the ones that are this element's own: its
 * attribute (a counter's `data-target`) together with an equal value that visibly belongs to it (the `data-width`
 * of the bar next to it, the `data-percent` of the ring around it). Equal values of other counters elsewhere in the
 * file are not included.
 * `starts`: source offsets of the places (attribute values; others are never own). Returns indexes into `starts`.
 */
export function ownAttrPlaces(map: SourceMap, starts: number[], nearId: number): number[] {
  const near = map.els[nearId];
  if (!near || near.implicit) return [];
  const owner: ({ el: ElInfo; name: string } | null)[] = starts.map(() => null);
  for (const e of map.els) {
    if (e.implicit) continue;
    for (const a of e.attrList) {
      if (!a.hasValue) continue;
      starts.forEach((p, i) => { if (p >= a.valueStart && p <= a.valueEnd && p > a.start) owner[i] = { el: e, name: a.name }; });
    }
  }
  const inside = (box: ElInfo) => starts.map((_, i) => i).filter((i) => owner[i] && owner[i]!.el.start >= box.start && owner[i]!.el.end <= box.end);
  const up = (e: ElInfo) => (e.parent >= 0 && !map.els[e.parent].implicit && !/^(body|html)$/.test(map.els[e.parent].tagLower) ? map.els[e.parent] : null);
  // the clicked element, or the nearest box around it that holds a place at all
  let box: ElInfo | null = near;
  let own = inside(near);
  for (let n = 0; box && !own.length && n < 4; n++) { box = up(box); if (box) own = inside(box); }
  if (!box || !own.length) return [];
  // a box around several counters (two places with one attribute name) is nobody's own
  if (box !== near && new Set(own.map((i) => owner[i]!.name)).size < own.length) return [];
  // one box further out may hold the partner value, as long as that box is still about this one counter
  const names = new Set(own.map((i) => owner[i]!.name));
  const carriers = (b: ElInfo) => map.els.filter((e) => !e.implicit && e.start >= b.start && e.end <= b.end && e.attrList.some((a) => names.has(a.name))).length;
  const mine = carriers(box);
  let outer = up(box);
  for (let n = 0; outer && n < 4; n++, outer = up(outer)) {
    const more = inside(outer);
    if (carriers(outer) !== mine) break;
    if (more.length > own.length) { own = more; break; }
  }
  return own;
}
