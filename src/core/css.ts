/** Minimal, comment/string/paren aware parser for the contents of a style="" attribute. */
export interface Decl {
  /** normalised property name (lower-case unless custom property) */
  prop: string;
  declStart: number;
  /** end of the declaration text, before ';' and trailing whitespace */
  declEnd: number;
  /** index just after the ';' terminator (== declEnd when there is none) */
  semiEnd: number;
  hasSemi: boolean;
  colon: number;
  valueStart: number;
  /** value end, excluding trailing whitespace and `!important` */
  valueEnd: number;
  important: boolean;
}

export function normProp(p: string): string {
  const t = p.trim();
  return t.startsWith('--') ? t : t.toLowerCase();
}

export function parseDecls(s: string): Decl[] {
  const out: Decl[] = [];
  const n = s.length;
  let i = 0;
  const skipWsComments = () => {
    for (;;) {
      while (i < n && /\s/.test(s[i])) i++;
      if (s[i] === '/' && s[i + 1] === '*') {
        const e = s.indexOf('*/', i + 2);
        i = e < 0 ? n : e + 2;
      } else break;
    }
  };
  while (i < n) {
    skipWsComments();
    while (i < n && s[i] === ';') { i++; skipWsComments(); }
    if (i >= n) break;
    const declStart = i;
    let depth = 0;
    let colon = -1;
    let q = '';
    let lastSig = i; // end of last non-ws, non-comment char
    for (; i < n; i++) {
      const c = s[i];
      if (q) {
        if (c === '\\') { i++; lastSig = i + 1; continue; }
        if (c === q) q = '';
        lastSig = i + 1;
        continue;
      }
      if (c === '/' && s[i + 1] === '*') {
        const e = s.indexOf('*/', i + 2);
        i = e < 0 ? n : e + 1;
        continue;
      }
      if (c === '"' || c === "'") { q = c; lastSig = i + 1; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
      else if (c === ':' && depth === 0 && colon < 0) colon = i;
      else if (c === ';' && depth === 0) break;
      if (!/\s/.test(c)) lastSig = i + 1;
    }
    const declEnd = Math.max(declStart, lastSig);
    const hasSemi = i < n && s[i] === ';';
    const semiEnd = hasSemi ? i + 1 : declEnd;
    i = hasSemi ? i + 1 : i;
    if (colon < 0) continue; // junk without colon is left untouched and not addressable
    const prop = normProp(s.slice(declStart, colon).replace(/\/\*[\s\S]*?\*\//g, ''));
    let valueStart = colon + 1;
    while (valueStart < declEnd && /\s/.test(s[valueStart])) valueStart++;
    let valueEnd = declEnd;
    let important = false;
    const m = /!\s*important\s*$/i.exec(s.slice(valueStart, declEnd));
    if (m) {
      important = true;
      valueEnd = valueStart + m.index;
      while (valueEnd > valueStart && /\s/.test(s[valueEnd - 1])) valueEnd--;
    }
    out.push({ prop, declStart, declEnd, semiEnd, hasSemi, colon, valueStart, valueEnd, important });
  }
  return out;
}

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

export interface StyleEditResult {
  edits: TextEdit[];
  /** every declaration was removed: the attribute can go away completely */
  empty: boolean;
}

/** Compute decoded-level edits that apply `changes` (null value = remove) to a style attribute value. */
export function styleEdits(value: string, changes: Record<string, string | null>): StyleEditResult {
  const decls = parseDecls(value);
  const edits: TextEdit[] = [];
  const removed = new Set<Decl>();
  const appendParts: [string, string][] = [];
  for (const [rawProp, val] of Object.entries(changes)) {
    const prop = normProp(rawProp);
    const matches = decls.filter((d) => d.prop === prop);
    if (val === null) {
      for (const d of matches) removed.add(d);
      continue;
    }
    const clean = val.trim();
    const last = matches[matches.length - 1];
    if (last) {
      const old = value.slice(last.valueStart, last.valueEnd);
      if (old !== clean) edits.push({ start: last.valueStart, end: last.valueEnd, text: clean });
    } else appendParts.push([prop, clean]);
  }
  // removals
  const remaining = decls.filter((d) => !removed.has(d));
  const replacedDecls = new Set(edits.map((e) => decls.find((d) => d.valueStart === e.start)));
  void replacedDecls;
  if (removed.size) {
    for (const d of decls) {
      if (!removed.has(d)) continue;
      const idx = decls.indexOf(d);
      let start = d.declStart;
      let end = d.semiEnd;
      const nextKept = decls.slice(idx + 1).find((x) => !removed.has(x));
      if (nextKept || d.hasSemi) {
        // swallow whitespace up to the next declaration
        while (end < value.length && /\s/.test(value[end])) end++;
        if (!nextKept && !d.hasSemi) end = d.semiEnd;
      }
      if (!nextKept && !d.hasSemi) {
        // last declaration without ';' -> also drop the separator before it
        const prevKept = [...decls.slice(0, idx)].reverse().find((x) => !removed.has(x));
        if (prevKept) start = prevKept.semiEnd;
      }
      edits.push({ start, end, text: '' });
    }
  }
  // merge adjacent removals that overlap (consecutive removed decls)
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextEdit[] = [];
  for (const e of edits) {
    const prev = merged[merged.length - 1];
    if (prev && e.start < prev.end) {
      if (e.text === '' && prev.text === '') prev.end = Math.max(prev.end, e.end);
      else if (e.start >= prev.start && e.end <= prev.end) continue;
      else prev.end = Math.max(prev.end, e.end);
    } else merged.push({ ...e });
  }
  if (remaining.length === 0 && appendParts.length === 0 && removed.size > 0) {
    return { edits: [{ start: 0, end: value.length, text: '' }], empty: true };
  }
  if (appendParts.length) {
    const keptDecls = remaining;
    if (keptDecls.length === 0) {
      // empty / junk-only attribute: write fresh content (keeps surrounding whitespace out of it)
      const fresh = appendParts.map(([p, v]) => `${p}: ${v};`).join(' ');
      return { edits: [{ start: 0, end: value.length, text: fresh }], empty: false };
    }
    const lastD = keptDecls[keptDecls.length - 1];
    const sepAfterColon = value.slice(lastD.colon + 1, lastD.valueStart);
    const beforeColon = value.slice(lastD.declStart, lastD.colon).match(/\s*$/)?.[0] ?? '';
    let joiner = ' ';
    if (keptDecls.length >= 2) {
      const a = keptDecls[keptDecls.length - 2];
      const gap = value.slice(a.semiEnd, lastD.declStart);
      if (a.hasSemi && /^\s*$/.test(gap)) joiner = gap || '';
    } else if (sepAfterColon === '') joiner = '';
    const fmt = (p: string, v: string) => `${p}${beforeColon}:${sepAfterColon}${v}`;
    const lastRemovedAfter = removed.has(lastD);
    void lastRemovedAfter;
    if (lastD.hasSemi) {
      const text = joiner + appendParts.map(([p, v]) => fmt(p, v) + ';').join(joiner);
      merged.push({ start: lastD.semiEnd, end: lastD.semiEnd, text });
    } else {
      const text = ';' + joiner + appendParts.map(([p, v]) => fmt(p, v)).join(';' + joiner);
      merged.push({ start: lastD.declEnd, end: lastD.declEnd, text });
    }
    merged.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return { edits: merged, empty: false };
}

export function applyTextEdits(s: string, edits: TextEdit[]): string {
  let out = '';
  let pos = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    out += s.slice(pos, e.start) + e.text;
    pos = e.end;
  }
  return out + s.slice(pos);
}

/** Serialise fresh declarations for a brand-new style attribute. */
export function freshStyle(changes: Record<string, string | null>): string {
  return Object.entries(changes)
    .filter(([, v]) => v !== null)
    .map(([p, v]) => `${normProp(p)}: ${(v as string).trim()};`)
    .join(' ');
}
