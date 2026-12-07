/**
 * Patch = replace source range [start,end) with `text`. A PatchSet is applied
 * "simultaneously": every patch refers to offsets of the ORIGINAL string.
 */
export interface Patch {
  start: number;
  end: number;
  text: string;
}

export class PatchError extends Error {}

/** Sort (stable) and validate: no overlaps. Touching ranges are allowed. */
export function normalizePatches(src: string, patches: Patch[]): Patch[] {
  const ps = patches
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p.start - b.p.start || a.p.end - b.p.end || a.i - b.i)
    .map((x) => x.p);
  let prevEnd = 0;
  for (const p of ps) {
    if (p.start < 0 || p.end < p.start || p.end > src.length) {
      throw new PatchError(`patch out of range: ${p.start}-${p.end} (len ${src.length})`);
    }
    if (p.start < prevEnd) throw new PatchError(`overlapping patches at ${p.start}`);
    prevEnd = p.end;
  }
  return ps;
}

export function applyPatches(src: string, patches: Patch[]): string {
  const ps = normalizePatches(src, patches);
  if (ps.length === 0) return src;
  let out = '';
  let pos = 0;
  for (const p of ps) {
    out += src.slice(pos, p.start) + p.text;
    pos = p.end;
  }
  return out + src.slice(pos);
}

/** Inverse set, valid against the *result* of applying `patches` to `src`. */
export function invertPatches(src: string, patches: Patch[]): Patch[] {
  const ps = normalizePatches(src, patches);
  const inv: Patch[] = [];
  let delta = 0;
  for (const p of ps) {
    const ns = p.start + delta;
    inv.push({ start: ns, end: ns + p.text.length, text: src.slice(p.start, p.end) });
    delta += p.text.length - (p.end - p.start);
  }
  return inv;
}

/** Map an offset of the old text to the new text. assoc: -1 stays before inserts at pos, 1 moves after. */
export function mapOffset(pos: number, patches: Patch[], assoc: -1 | 1 = 1): number {
  let delta = 0;
  for (const p of [...patches].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const change = p.text.length - (p.end - p.start);
    if (p.start === p.end) {
      if (p.start < pos || (p.start === pos && assoc === 1)) delta += change;
      else break;
    } else if (p.end <= pos) {
      delta += change;
    } else if (p.start < pos) {
      return p.start + delta + p.text.length; // inside a replaced range
    } else break;
  }
  return pos + delta;
}

/** Smallest single patch (common prefix/suffix) turning a into b; null if equal. */
export function diffToPatch(a: string, b: string): Patch | null {
  if (a === b) return null;
  let s = 0;
  const max = Math.min(a.length, b.length);
  while (s < max && a.charCodeAt(s) === b.charCodeAt(s)) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a.charCodeAt(ea - 1) === b.charCodeAt(eb - 1)) {
    ea--;
    eb--;
  }
  // avoid splitting surrogate pairs
  if (s > 0 && isHigh(a.charCodeAt(s - 1))) s--;
  if (ea < a.length && isLow(a.charCodeAt(ea))) {
    ea++;
    eb++;
  }
  return { start: s, end: ea, text: b.slice(s, eb) };
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Cheap fingerprint used by history to detect out-of-band changes. */
export function fingerprint(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = (Math.imul(h2, 33) + c) | 0;
  }
  return `${s.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}
