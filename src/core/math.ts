import type { Patch } from './patch';
import type { SourceMap } from './sourcemap';
import type { Tok } from './tokens';
import { encodeJsString, scriptLiterals } from './scriptstrings';

// A formula that KaTeX draws at runtime (auto-render, katex.render) has its TeX in the file as text
// ("$$ x^2 $$", <span class="math">x^2</span>) or as a string in a script. The canvas reports the TeX it
// found in the rendered <annotation>; these helpers locate the same TeX in the source and rewrite it.

export interface MathHit {
  start: number;
  end: number;
  /** how the TeX is written there */
  kind: 'text' | 'js';
  quote: string;
  /** line ending used by the match when the TeX spans lines */
  eol: string;
}

export function escapeHtmlText(s: string): string {
  return s.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
}

function occurrences(text: string, needle: string, from: number, to: number): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = text.indexOf(needle, from);
  while (i >= 0 && i + needle.length <= to) {
    out.push(i);
    i = text.indexOf(needle, i + needle.length);
  }
  return out;
}

/** Places in the source that spell out `tex`, in document order: plain text/attributes, and string literals of scripts. */
export function findMathSources(map: SourceMap, tex: string): MathHit[] {
  const want = tex.trim();
  if (!want) return [];
  const text = map.text;
  const hits: MathHit[] = [];

  // script literals first: the TeX has its backslashes doubled there, and the same spelling must not be matched as plain text
  const lits = scriptLiterals(map);
  for (const l of lits) {
    const enc = encodeJsString(want, l.quote);
    for (const eol of ['\n', '\r\n']) {
      const needle = eol === '\n' ? enc : enc.split('\n').join(eol);
      if (eol === '\r\n' && needle === enc) continue;
      for (const at of occurrences(text, needle, l.start, l.end)) hits.push({ start: at, end: at + needle.length, kind: 'js', quote: l.quote, eol });
    }
  }

  const scriptRanges = map.els.filter((e) => !e.implicit && e.tagLower === 'script').map((e) => [e.inner.start, e.inner.end] as const);
  const inScript = (p: number) => scriptRanges.some(([a, b]) => p >= a && p < b);
  const seen = new Set<number>();
  for (const v of new Set([want, escapeHtmlText(want)])) {
    for (const eol of ['\n', '\r\n']) {
      const needle = eol === '\n' ? v : v.split('\n').join(eol);
      if (eol === '\r\n' && needle === v) continue;
      for (const at of occurrences(text, needle, 0, text.length)) {
        if (inScript(at) || seen.has(at)) continue;
        seen.add(at);
        hits.push({ start: at, end: at + needle.length, kind: 'text', quote: '', eol });
      }
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** The same change without the characters that stay as they are at both ends. */
function trimPatch(text: string, p: Patch): Patch {
  const old = text.slice(p.start, p.end);
  let a = 0;
  while (a < old.length && a < p.text.length && old[a] === p.text[a]) a++;
  let b = 0;
  while (b < old.length - a && b < p.text.length - a && old[old.length - 1 - b] === p.text[p.text.length - 1 - b]) b++;
  // never cut a surrogate pair in two
  const hi = (c: string | undefined) => !!c && c >= '\ud800' && c <= '\udbff';
  if (a > 0 && hi(old[a - 1])) a--;
  if (b > 0 && hi(old[old.length - b - 1])) b--;
  return { start: p.start + a, end: p.end - b, text: p.text.slice(a, p.text.length - b) };
}

/** Rewrites the chosen spellings of the formula. Leading/trailing whitespace of the TeX in the file is kept as it is. */
export function mathPatches(map: SourceMap, hits: MathHit[], newTex: string): Patch[] {
  const body = newTex.trim();
  return hits.map((h) => {
    // the hit covers the trimmed TeX; whitespace around it stays untouched
    const inner = h.kind === 'js' ? encodeJsString(body, h.quote) : escapeHtmlText(body);
    return trimPatch(map.text, { start: h.start, end: h.end, text: h.eol === '\n' ? inner : inner.split('\n').join(h.eol) });
  }).filter((p) => map.text.slice(p.start, p.end) !== p.text);
}

// ---------------------------------------------------------------- keeping the file's own spelling of a formula

const TEX_TOKEN = /\\[a-zA-Z]+|\\[\s\S]|[\s\S]/g;
const texTokens = (s: string): string[] => s.match(TEX_TOKEN) ?? [];
/** tokens that only group or space: a formula editor adds and drops them freely (`y_i` -> `y_{i}`, ` = ` -> `=`) */
const quiet = (t: string) => t === '{' || t === '}' || /^\s+$/.test(t);

/**
 * A formula editor hands back its own spelling of the whole formula, also of the parts the user never touched.
 * Given the TeX of the file (`orig`), the editor's spelling of that same formula (`base`) and its spelling after the
 * edit (`next`), this returns spellings that keep `orig` as it is and replace only the edited stretch, most
 * conservative first. They are candidates: the caller checks each one (the editor must read it as `next`) and writes
 * `next` itself when none passes. Empty when `orig` and `base` differ in more than grouping and spacing.
 */
export function texSpliceCandidates(orig: string, base: string, next: string): string[] {
  if (base === next) return [orig];
  const O = texTokens(orig), B = texTokens(base), N = texTokens(next);
  // positions (in characters of orig) of its tokens that carry meaning
  const oStart: number[] = [], oEnd: number[] = [], oSig: string[] = [];
  let pos = 0;
  for (const t of O) { if (!quiet(t)) { oSig.push(t); oStart.push(pos); oEnd.push(pos + t.length); } pos += t.length; }
  const bSig = B.filter((t) => !quiet(t));
  if (oSig.length !== bSig.length || oSig.some((t, i) => t !== bSig[i])) return [];
  let p = 0;
  while (p < B.length && p < N.length && B[p] === N[p]) p++;
  let q = 0;
  while (q < B.length - p && q < N.length - p && B[B.length - 1 - q] === N[N.length - 1 - q]) q++;
  const out: string[] = [];
  const add = (c: string) => { if (c !== orig && !out.includes(c)) out.push(c); };
  const sigIn = (toks: string[], from: number, to: number) => { let n = 0; for (let i = from; i < to; i++) if (!quiet(toks[i])) n++; return n; };
  /** candidates for "tokens [p, B.length - q) of base become tokens [p, N.length - q) of next" */
  const splice = (pp: number, qq: number) => {
    const k = sigIn(B, 0, pp), m = sigIn(B, B.length - qq, B.length), n = oSig.length;
    const mid = N.slice(pp, N.length - qq).join('');
    // where the kept beginning of orig may end, and the kept end may begin (with or without the quiet tokens in between)
    const aMin = k > 0 ? oEnd[k - 1] : 0, aMax = k < n ? oStart[k] : orig.length;
    const bMin = n - m > 0 ? oEnd[n - m - 1] : 0, bMax = m > 0 ? oStart[n - m] : orig.length;
    // (nothing of orig replaced: the new part goes in front of or behind the quiet tokens at that place, or instead of them)
    const cuts = k + m < n ? [[aMax, bMin], [aMin, bMin], [aMax, bMax], [aMin, bMax]] : [[aMax, aMax], [aMin, aMin], [aMin, aMax]];
    for (const [a, b] of cuts) if (a <= b) add(orig.slice(0, a) + mid + orig.slice(b));
  };
  splice(p, q);
  // the edit sits inside a group the file writes without braces (`y_i`, edited to `y_{ij}`): replace the whole group
  let pp = p, qq = q;
  for (let level = 0; level < 4; level++) {
    let depth = 0, open = -1;
    for (let i = pp - 1; i >= 0; i--) {
      if (B[i] === '}') depth++;
      else if (B[i] === '{') { if (depth === 0) { open = i; break; } depth--; }
    }
    if (open < 0) break;
    depth = 0;
    let close = -1;
    for (let i = Math.max(open + 1, B.length - qq); i < B.length; i++) {
      if (B[i] === '{') depth++;
      else if (B[i] === '}') { if (depth === 0) { close = i; break; } depth--; }
    }
    if (close < 0) break;
    pp = open; qq = B.length - 1 - close;
    splice(pp, qq);
  }
  return out;
}

/** Which of the hits belong to the formula that was clicked: its n-th copy when the counts agree, otherwise all of them. */
export function pickMathHits(hits: MathHit[], nth: number, count: number): MathHit[] {
  return hits.length === count && nth >= 0 && nth < hits.length ? [hits[nth]] : hits;
}

// ---------------------------------------------------------------- formulas inside running text

type Pair = [string, string];
const DEFAULT_PAIRS: Pair[] = [['\\(', '\\)'], ['\\[', '\\]'], ['$$', '$$'], ['$', '$']];

export interface PageDelimiters {
  inline: Pair;
  display: Pair;
  /** every pair the page declares */
  all: Pair[];
}

const unescapeLit = (s: string) => s.replace(/\\(.)/g, '$1');

/**
 * The delimiters the page's KaTeX auto-render looks for, or null when the page has no auto-render
 * (a formula typed into its text would then stay raw code).
 */
export function pageDelimiters(map: SourceMap): PageDelimiters | null {
  if (!map.text.includes('renderMathInElement')) return null;
  const re = /left\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*right\s*:\s*(['"])((?:\\.|(?!\3)[^\\])*)\3\s*,\s*display\s*:\s*(true|false)/g;
  const all: Pair[] = [];
  let inline: Pair | null = null;
  let display: Pair | null = null;
  for (const e of map.els) {
    if (e.implicit || e.tagLower !== 'script' || e.attrs.has('src')) continue;
    for (const m of map.text.slice(e.inner.start, e.inner.end).matchAll(re)) {
      const pair: Pair = [unescapeLit(m[2]), unescapeLit(m[4])];
      all.push(pair);
      if (m[5] === 'true') display ??= pair;
      else inline ??= pair;
    }
  }
  return { inline: inline ?? ['\\(', '\\)'], display: display ?? ['\\[', '\\]'], all };
}

function indexOfSeq(hay: string[], needle: string[], from: number): number {
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * For text editing: the characters the source uses for the next rendered formula (delimiters included).
 * Formulas are asked for in document order, so each search starts behind the previous hit.
 */
export function formulaResolver(toks: Tok[], map: SourceMap): (tex: string, display: boolean) => string[] | null {
  const cps = toks.map((t) => (t.k === 'c' ? t.ch : '\u0000'));
  const pairs = [...(pageDelimiters(map)?.all ?? []), ...DEFAULT_PAIRS];
  let ptr = 0;
  return (tex) => {
    let best: { at: number; chars: string[] } | null = null;
    for (const [l, r] of pairs) {
      const chars = [...(l + tex + r)];
      const at = indexOfSeq(cps, chars, ptr);
      if (at >= 0 && (!best || at < best.at || (at === best.at && chars.length > best.chars.length))) best = { at, chars };
    }
    if (!best) return null;
    ptr = best.at + best.chars.length;
    return best.chars;
  };
}

/** Source offset in front of token `index` (or after the last token). */
export function tokenOffset(toks: Tok[], emptyPos: number, index: number): number {
  if (index < toks.length) return toks[index].s ?? emptyPos;
  const last = toks[toks.length - 1];
  return last ? last.e ?? emptyPos : emptyPos;
}
