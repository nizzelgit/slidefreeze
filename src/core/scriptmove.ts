import type { Patch } from './patch';
import type { SourceMap } from './sourcemap';
import { scanJsStrings } from './scriptstrings';

// Drawings that a script builds from data ("[520, 92, 'Übergangsphase', ...]") have no markup to move. The position
// lives in the first two numbers of the data row, so moving the element means changing those two numbers.

export interface RuntimeMove {
  tag: string;
  /** the element's own x/y (cx/cy for circles) in drawing units */
  x: number;
  y: number;
  /** its text, when it is a <text> */
  text: string;
  dx: number;
  dy: number;
}

const NUM = String.raw`-?\d+(?:\.\d+)?`;
const ROW = new RegExp(String.raw`\[\s*(${NUM})\s*,\s*(${NUM})`, 'y');

function fmt(n: number): string {
  return String(Math.round(n * 100) / 100);
}

interface Row {
  nx: { start: number; end: number; value: number };
  ny: { start: number; end: number; value: number };
  /** string literals and bare numbers after the coordinates, as written */
  items: string[];
}

function rowsOf(map: SourceMap): Row[] {
  const text = map.text;
  const rows: Row[] = [];
  for (const e of map.els) {
    if (e.implicit || e.tagLower !== 'script' || e.attrs.has('src')) continue;
    const from = e.inner.start;
    const to = e.inner.end;
    const strings = scanJsStrings(text, from, to);
    const inString = (p: number) => strings.some((s) => p >= s.start - 1 && p <= s.end);
    for (let i = text.indexOf('[', from); i >= 0 && i < to; i = text.indexOf('[', i + 1)) {
      if (inString(i)) continue;
      ROW.lastIndex = i;
      const m = ROW.exec(text);
      if (!m) continue;
      const xs = i + m[0].indexOf(m[1]);
      const ys = i + m[0].lastIndexOf(m[2]);
      // the rest of this row up to its closing bracket
      let depth = 1;
      let j = ys + m[2].length;
      while (j < to && depth > 0) {
        const c = text[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '"' || c === "'" || c === '`') {
          const s = strings.find((q) => q.start === j + 1);
          if (!s) break;
          j = s.end;
        }
        j++;
      }
      const rest = text.slice(ys + m[2].length, Math.max(ys + m[2].length, j - 1));
      const items: string[] = [];
      for (const s of scanJsStrings(rest, 0, rest.length)) items.push(rest.slice(s.start, s.end));
      for (const n of rest.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ' ').matchAll(new RegExp(NUM, 'g'))) items.push(n[0]);
      rows.push({
        nx: { start: xs, end: xs + m[1].length, value: Number(m[1]) },
        ny: { start: ys, end: ys + m[2].length, value: Number(m[2]) },
        items,
      });
    }
  }
  return rows;
}

/** Patches that move the data row a runtime-generated element was drawn from, or why that is not possible. */
export function runtimeMovePatches(map: SourceMap, m: RuntimeMove): Patch[] | { error: string } {
  const isText = m.tag === 'text';
  const text = m.text.trim();
  const scored: { row: Row; score: number }[] = [];
  for (const row of rowsOf(map)) {
    if (Math.abs(row.nx.value - m.x) > 0.01) continue;
    const dy = Math.abs(row.ny.value - m.y);
    if (dy > 40) continue;
    const labelled = !!text && row.items.some((s) => s.trim() === text);
    if (isText && !labelled) continue;
    scored.push({ row, score: (labelled ? 2 : 0) + (dy < 0.01 ? 1 : 0) });
  }
  if (!scored.length) return { error: 'This part is calculated by the script, not read from a list of positions, so it cannot be moved here.' };
  const top = Math.max(...scored.map((s) => s.score));
  const best = scored.filter((s) => s.score === top);
  if (best.length !== 1) return { error: 'Several lists in the script match this element; it cannot be moved without guessing.' };
  const { nx, ny } = best[0].row;
  return [
    { start: nx.start, end: nx.end, text: fmt(nx.value + m.dx) },
    { start: ny.start, end: ny.end, text: fmt(ny.value + m.dy) },
  ];
}
