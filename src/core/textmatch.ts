import { diffSeq } from './diff';
import { EditError } from './errors';
import type { SourceMap, ElInfo } from './sourcemap';
import type { Tok } from './tokens';

/**
 * Text that a script re-arranged without changing it: a headline split into word <span>s, an icon placeholder
 * swapped for an <svg>, code coloured by a highlighter. The page then no longer matches the file token by token,
 * but what the user reads is still the file's text. `alignLoose` proves that and says where each piece of the
 * page's text lives in the source tokens; `rebaseEdit` carries an edit made on the page back onto the source
 * tokens, leaving everything the user did not touch (the file's line breaks and indentation, comments, the
 * replaced elements) exactly as it is.
 */
export interface LooseAlign {
  /** per page token: the range [s, e) of source tokens it stands for (s === e: the script added it) */
  s: number[];
  e: number[];
}

const isWs = (t: Tok | undefined): boolean => !!t && t.k === 'c' && /^\s$/.test(t.ch);
const isSolid = (t: Tok | undefined): boolean => !!t && t.k === 'c' && !/^\s$/.test(t.ch);

/** End (exclusive) of the element group that starts at source token `i` (an atom, or an open tag up to its close tag). */
function groupEnd(src: Tok[], i: number): number {
  const t = src[i];
  if (t.k === 'a') return i + 1;
  if (t.k !== 'o') return -1;
  let depth = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k].k === 'o') depth++;
    else if (src[k].k === 'x' && --depth === 0) return k + 1;
  }
  return -1;
}

/**
 * Aligns the page's tokens (`live`, runtime wrappers already unwrapped by the canvas) with the source tokens.
 * Equal means: the same characters in the same order, whitespace compared loosely (the file's line breaks and
 * indentation against the single spaces of the page), the same source elements, and a script-made element ('r')
 * standing where a source element was (replaced) or where nothing was (added). A source element that a script turned
 * into an opaque one under the same id stands for itself. Null when the texts differ.
 */
export function alignLoose(src: Tok[], live: Tok[]): LooseAlign | null {
  const s: number[] = new Array(live.length);
  const e: number[] = new Array(live.length);
  const liveIds = new Set<number>();
  for (const t of live) if ((t.k === 'o' || t.k === 'a') && t.id !== null) liveIds.add(t.id);
  let i = 0;
  let j = 0;
  while (j < live.length) {
    const L = live[j];
    if (isWs(L)) {
      let j1 = j;
      while (isWs(live[j1])) j1++;
      let i1 = i;
      while (isWs(src[i1])) i1++;
      if (i1 === i) {
        // whitespace only the page has: fine at an element boundary, not inside a word of the file
        if (isSolid(live[j - 1]) && isSolid(live[j1])) return null;
        for (let k = j; k < j1; k++) { s[k] = i; e[k] = i; }
      } else {
        s[j] = i; e[j] = i1;
        for (let k = j + 1; k < j1; k++) { s[k] = i1; e[k] = i1; }
        i = i1;
      }
      j = j1;
      continue;
    }
    // what only the file has: formatting whitespace and comments
    for (;;) {
      if (isWs(src[i])) {
        let i1 = i;
        while (isWs(src[i1])) i1++;
        if (isSolid(src[i - 1]) && isSolid(src[i1])) return null; // the file separates two words here, the page does not
        i = i1;
      } else if (src[i] && src[i].k === 'm' && !(L.k === 'm' && L.data === (src[i] as { data: string }).data)) i++;
      else break;
    }
    const S = src[i];
    if (L.k === 'r') {
      const replaced = S && (S.k === 'a' || S.k === 'o') && S.id !== null && !liveIds.has(S.id);
      const end = replaced ? groupEnd(src, i) : i;
      if (end < 0) return null;
      s[j] = i; e[j] = end;
      i = end;
      j++;
      continue;
    }
    // a source element the script turned into something else under the same id (an icon placeholder <i> that became an <svg>)
    if (S && L.k === 'a' && S.k === 'o' && L.id !== null && S.id === L.id) {
      const end = groupEnd(src, i);
      if (end < 0) return null;
      s[j] = i; e[j] = end;
      i = end;
      j++;
      continue;
    }
    if (!S || S.k !== L.k) return null;
    if (L.k === 'c') { if ((S as typeof L).ch !== L.ch) return null; }
    else if (L.k === 'm') { if ((S as typeof L).data !== L.data) return null; }
    else if (L.id === null || (S as typeof L).id !== L.id) return null;
    s[j] = i; e[j] = i + 1;
    i++;
    j++;
  }
  for (; i < src.length; i++) if (!isWs(src[i]) && src[i].k !== 'm') return null;
  return { s, e };
}

function liveEq(a: Tok, b: Tok): boolean {
  if (a.k !== b.k) return false;
  if (a.k === 'c') return a.ch === (b as typeof a).ch;
  if (a.k === 'm') return a.data === (b as typeof a).data;
  if (a.k === 'r') return true; // script-made pieces are told apart by their position only
  return a.id !== null && a.id === (b as typeof a).id;
}

/**
 * The source tokens after an edit that turned the page's tokens `before` into `after`.
 * Only the hunks that changed on the page are replaced; the rest of `src` is returned untouched.
 */
export function rebaseEdit(src: Tok[], before: Tok[], after: Tok[], al: LooseAlign): Tok[] {
  const out: Tok[] = [];
  let pos = 0;
  for (const h of diffSeq(before, after, liveEq)) {
    const ins = after.slice(h.b0, h.b1);
    if (ins.some((t) => t.k === 'r')) throw new EditError('unsupported', 'A part made by a script was moved or copied. That cannot be saved: change the text without it.');
    let start: number;
    let end: number;
    if (h.a1 > h.a0) { start = al.s[h.a0]; end = al.e[h.a1 - 1]; }
    else { start = h.a0 > 0 ? al.e[h.a0 - 1] : before.length ? al.s[0] : 0; end = start; }
    if (start < pos) start = pos;
    if (end < start) end = start;
    for (let k = pos; k < start; k++) out.push(src[k]);
    for (const t of ins) out.push(t);
    pos = end;
  }
  for (let k = pos; k < src.length; k++) out.push(src[k]);
  return out;
}

export interface CounterAttr {
  /** element that carries the attribute */
  id: number;
  name: string;
  value: string;
}

/** `data-count-to` -> `countTo`, as scripts read it through `dataset`. */
function datasetName(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * A counter placeholder: `inside` (or an element in it) shows only a number in the file ("0") and carries the real
 * value in a data-* attribute that a script counts up to (`<span data-target="48.6">0</span>`). Text typed over the
 * placeholder would be overwritten when the page runs, so the edit belongs into the attribute.
 * `ids` limits the search to these elements (the text root and the inline elements edited with it).
 */
export function counterAttrOf(map: SourceMap, inside: ElInfo, ids?: Set<number>): CounterAttr | null {
  let scripts: string | null = null;
  const scriptText = () => {
    if (scripts === null) {
      scripts = '';
      for (const e of map.els) if (!e.implicit && e.tagLower === 'script' && !e.attrs.has('src')) scripts += map.text.slice(e.inner.start, e.inner.end) + '\n';
    }
    return scripts;
  };
  for (const d of map.els) {
    if (d.implicit || d.start < inside.start || d.end > inside.end || (ids && !ids.has(d.id))) continue;
    const shown = map.text.slice(d.inner.start, d.inner.end);
    if (!/^\s*[\d.,]+\s*[%€$]?\s*$/.test(shown)) continue;
    const shownNum = Number(shown.replace(/[^\d.,]/g, '').replace(',', '.'));
    for (const a of d.attrList) {
      if (!a.hasValue || !/^data-[a-z]/.test(a.name) || d.attrs.get(a.name) !== a) continue;
      const v = a.value.trim();
      if (!/^-?\d+([.,]\d+)?$/.test(v)) continue;
      if (Number(v.replace(',', '.')) === shownNum) continue; // the file already shows the value itself
      const st = scriptText();
      const used = st.includes(a.name) || new RegExp('dataset\\s*(?:\\.\\s*|\\[\\s*[\'"`])' + datasetName(a.name) + '(?![\\w$])').test(st);
      // without an inline script to look at (external file), a plain 0 next to a numeric data value is the usual counter start
      if (used || (!st.trim() && shownNum === 0)) return { id: d.id, name: a.name, value: a.value };
    }
  }
  return null;
}

/** An attribute inside `inside` whose value is exactly the text the page shows (a typewriter's `data-text`, a `data-label`). */
export function attrShowing(map: SourceMap, inside: ElInfo, shown: string): CounterAttr | null {
  const want = shown.replace(/\s+/g, ' ').trim();
  if (want.length < 2) return null;
  for (const d of map.els) {
    if (d.implicit || d.start < inside.start || d.end > inside.end) continue;
    for (const a of d.attrList) {
      if (!a.hasValue || d.attrs.get(a.name) !== a || /^(class|id|style|href|src)$/.test(a.name)) continue;
      if (a.value.replace(/\s+/g, ' ').trim() === want) return { id: d.id, name: a.name, value: a.value };
    }
  }
  return null;
}
