import { ATOM_TAGS, INLINE_TAGS, NOT_TEXT_ROOT } from './html-spec';
import { EditError } from './errors';
import type { ElInfo, SourceMap } from './sourcemap';
import { textUnits } from './sourcemap';

/**
 * Flat token model of an element's inner content. The same model is produced from the
 * source (with raw ranges) and from the edited DOM (with `html`/ids), then diffed.
 */
export type Tok =
  | { k: 'c'; ch: string; s?: number; e?: number; cont?: boolean }
  | { k: 'o'; id: number | null; tag: string; attrs?: [string, string][]; s?: number; e?: number }
  | { k: 'x'; id: number | null; tag: string; s?: number; e?: number }
  | { k: 'a'; id: number | null; tag: string; attrs?: [string, string][]; s?: number; e?: number }
  | { k: 'm'; data: string; s?: number; e?: number }
  | { k: 'r'; s?: number; e?: number };

export function tokEq(a: Tok, b: Tok): boolean {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'c':
      return a.ch === (b as typeof a).ch;
    case 'o':
    case 'x':
    case 'a': {
      const bb = b as typeof a;
      return a.id !== null && a.id === bb.id;
    }
    case 'm':
      return a.data === (b as typeof a).data;
    default:
      return false; // runtime elements never match
  }
}

export function isInlineKind(e: ElInfo): boolean {
  return !e.foreign && INLINE_TAGS.has(e.tagLower);
}

function hasBlockDescendant(map: SourceMap, e: ElInfo): boolean {
  const stack = [...e.nodes];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.kind !== 'el') continue;
    const c = map.els[n.id];
    if (c.implicit) return true;
    if (c.foreign || !(INLINE_TAGS.has(c.tagLower) || c.tagLower === 'br' || c.tagLower === 'wbr')) return true;
    stack.push(...c.nodes);
  }
  return false;
}

/** Is `e` (a child inside a text-editing root) treated as an opaque atom? */
export function isAtomChild(map: SourceMap, e: ElInfo): boolean {
  if (e.foreign || e.implicit || e.readOnly) return true;
  if (ATOM_TAGS.has(e.tagLower)) return true;
  if (!INLINE_TAGS.has(e.tagLower)) return true;
  return hasBlockDescendant(map, e);
}

/** Why text editing of this element must be refused, or null. */
export function textEditBlocker(map: SourceMap, e: ElInfo): string | null {
  if (e.implicit) return 'element has no source tags (created by the parser)';
  if (e.readOnly) return e.readOnly;
  if (e.textUnsafe) return e.textUnsafe;
  if (e.foreign) return 'SVG/MathML text is not edited as HTML';
  if (NOT_TEXT_ROOT.has(e.tagLower)) return `<${e.tagLower}> is not a text container`;
  if (e.isVoid) return 'void element';
  return null;
}

export interface SourceTokens {
  toks: Tok[];
  /** where to insert when the token list is empty (after a dropped leading newline) */
  emptyPos: number;
  inner: { start: number; end: number };
}

export function sourceTokens(map: SourceMap, e: ElInfo): SourceTokens {
  const why = textEditBlocker(map, e);
  if (why) throw new EditError('read-only', why);
  const toks: Tok[] = [];
  let emptyPos = e.inner.start;
  const walk = (el: ElInfo, depth: number) => {
    for (const n of el.nodes) {
      if (n.kind === 'text') {
        const u = textUnits(map.text, n);
        if (!u) throw new EditError('unsafe-mapping', 'text in this element cannot be mapped back to the source safely');
        if (u.length && depth === 0 && toks.length === 0) emptyPos = u[0].start;
        for (const unit of u) {
          const cps = [...unit.ch];
          cps.forEach((ch, i) => toks.push({ k: 'c', ch, s: i === 0 ? unit.start : unit.end, e: unit.end, cont: i > 0 }));
        }
      } else if (n.kind === 'comment') {
        toks.push({ k: 'm', data: n.data, s: n.start, e: n.end });
      } else {
        const c = map.els[n.id];
        if (isAtomChild(map, c)) {
          if (c.implicit) throw new EditError('unsafe-mapping', 'parser-inserted element inside text');
          toks.push({ k: 'a', id: c.id, tag: c.tagLower, s: c.start, e: c.end });
        } else {
          toks.push({ k: 'o', id: c.id, tag: c.tagLower, s: c.startTag.start, e: c.startTag.end });
          walk(c, depth + 1);
          const endPos = c.endTag ? c.endTag.start : c.end;
          toks.push({ k: 'x', id: c.id, tag: c.tagLower, s: endPos, e: c.endTag ? c.endTag.end : c.end });
        }
      }
    }
  };
  walk(e, 0);
  return { toks, emptyPos, inner: e.inner };
}

/** Plain string -> char tokens (for panel text fields). */
export function charTokens(s: string): Tok[] {
  const out: Tok[] = [];
  for (const ch of s) out.push({ k: 'c', ch });
  return out;
}
