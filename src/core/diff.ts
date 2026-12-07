export interface Hunk {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/**
 * Sequence diff: trims common prefix/suffix, then LCS on the middle (when small enough).
 * Returns the differing hunks in ascending order.
 */
export function diffSeq<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean, maxCells = 1_500_000): Hunk[] {
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && eq(a[p], b[p])) p++;
  let sa = a.length;
  let sb = b.length;
  while (sa > p && sb > p && eq(a[sa - 1], b[sb - 1])) {
    sa--;
    sb--;
  }
  const n = sa - p;
  const m = sb - p;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > maxCells) return [{ a0: p, a1: sa, b0: p, b1: sb }];
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = eq(a[p + i], b[p + j]) ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  const close = () => {
    if (open) { hunks.push(open); open = null; }
  };
  while (i < n || j < m) {
    if (i < n && j < m && eq(a[p + i], b[p + j])) {
      close();
      i++; j++;
    } else {
      if (!open) open = { a0: p + i, a1: p + i, b0: p + j, b1: p + j };
      if (j >= m || (i < n && L[(i + 1) * w + j] >= L[i * w + j + 1])) { i++; open.a1 = p + i; } else { j++; open.b1 = p + j; }
    }
  }
  close();
  return hunks;
}
