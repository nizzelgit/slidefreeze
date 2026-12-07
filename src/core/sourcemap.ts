import { parse } from 'parse5';
import type { DefaultTreeAdapterMap, Token } from 'parse5';
import { VOID_TAGS, RAW_TEXT_TAGS, RCDATA_TAGS } from './html-spec';
import { scanUnits, unitsToString, type Unit } from './entities';

type P5Node = DefaultTreeAdapterMap['node'];
type P5Element = DefaultTreeAdapterMap['element'];
type P5Parent = DefaultTreeAdapterMap['parentNode'];

export interface Range {
  start: number;
  end: number;
}

export interface AttrInfo {
  /** lower-cased name */
  name: string;
  rawName: string;
  /** whole `name="value"` */
  start: number;
  end: number;
  hasValue: boolean;
  quote: '"' | "'" | '';
  /** value range, excluding quotes */
  valueStart: number;
  valueEnd: number;
  /** decoded value (as parse5 reports) */
  value: string;
}

export type NodeRef =
  | { kind: 'text'; start: number; end: number; value: string; raw: boolean }
  | { kind: 'comment'; start: number; end: number; data: string }
  | { kind: 'el'; id: number };

export interface ElInfo {
  /** index in SourceMap.els; assigned in document order */
  id: number;
  tag: string;
  tagLower: string;
  ns: string;
  parent: number; // -1 for root
  /** explicit parse5 elements have a start tag in the source */
  implicit: boolean;
  /** outer range (start tag start .. end tag end / implicit end) */
  start: number;
  end: number;
  startTag: Range;
  endTag: Range | null;
  /** between start tag and end tag */
  inner: Range;
  nodes: NodeRef[];
  attrs: Map<string, AttrInfo>;
  attrList: AttrInfo[];
  isVoid: boolean;
  selfClosing: boolean;
  foreign: boolean;
  inTemplate: boolean;
  /** if set, no edit of any kind may be derived from this element's ranges */
  readOnly?: string;
  /** if set, text/children editing of this element is refused */
  textUnsafe?: string;
  rawText: boolean;
  rcdata: boolean;
}

export interface ParseIssue {
  code: string;
  offset: number;
}

export interface SourceMap {
  text: string;
  els: ElInfo[];
  /** top-level nodes (doctype/comments/html) in order */
  top: NodeRef[];
  rootId: number; // <html>
  headId: number;
  bodyId: number;
  issues: ParseIssue[];
  warnings: string[];
}

export function parseSource(text: string): SourceMap {
  const issues: ParseIssue[] = [];
  const doc = parse(text, {
    sourceCodeLocationInfo: true,
    onParseError: (e) => {
      if (issues.length < 500) issues.push({ code: e.code, offset: (e as unknown as { startOffset: number }).startOffset ?? 0 });
    },
  });
  const els: ElInfo[] = [];
  const top: NodeRef[] = [];
  const warnings: string[] = [];

  interface Frame {
    node: P5Node;
    parentId: number;
    inTemplate: boolean;
  }
  // The refs of each parent are built by the parent when it is visited; children get their ids when visited.
  // To keep document order == id order we process with an explicit stack (iterative DFS).
  const stack: Frame[] = [];
  const pushChildren = (parent: P5Parent, parentId: number, inTemplate: boolean) => {
    const kids = parent.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], parentId, inTemplate });
  };
  // children refs must be appended in order; since DFS visits children in order, we append on visit.
  pushChildren(doc, -1, false);

  while (stack.length) {
    const { node, parentId, inTemplate } = stack.pop()!;
    const refs: NodeRef[] = parentId < 0 ? top : els[parentId].nodes;
    const nodeName = node.nodeName;
    if (nodeName === '#text') {
      const loc = (node as DefaultTreeAdapterMap['textNode']).sourceCodeLocation;
      if (loc) {
        const parentEl = parentId >= 0 ? els[parentId] : null;
        refs.push({ kind: 'text', start: loc.startOffset, end: loc.endOffset, value: (node as DefaultTreeAdapterMap['textNode']).value, raw: !!parentEl && parentEl.rawText });
      }
      continue;
    }
    if (nodeName === '#comment') {
      const loc = (node as DefaultTreeAdapterMap['commentNode']).sourceCodeLocation;
      if (loc) refs.push({ kind: 'comment', start: loc.startOffset, end: loc.endOffset, data: (node as DefaultTreeAdapterMap['commentNode']).data });
      continue;
    }
    if (nodeName === '#documentType') continue;
    if (!('tagName' in node)) continue;

    const p5 = node as P5Element;
    const loc = p5.sourceCodeLocation as Token.ElementLocation | null | undefined;
    const tagLower = p5.tagName.toLowerCase();
    const foreign = p5.namespaceURI !== 'http://www.w3.org/1999/xhtml';
    const id = els.length;
    const implicit = !loc || !loc.startTag;
    const info: ElInfo = {
      id,
      tag: p5.tagName,
      tagLower,
      ns: p5.namespaceURI,
      parent: parentId,
      implicit,
      start: loc ? loc.startOffset : -1,
      end: loc ? loc.endOffset : -1,
      startTag: loc?.startTag ? { start: loc.startTag.startOffset, end: loc.startTag.endOffset } : { start: -1, end: -1 },
      endTag: loc?.endTag ? { start: loc.endTag.startOffset, end: loc.endTag.endOffset } : null,
      inner: { start: -1, end: -1 },
      nodes: [],
      attrs: new Map(),
      attrList: [],
      isVoid: !foreign && VOID_TAGS.has(tagLower),
      selfClosing: false,
      foreign,
      inTemplate,
      rawText: !foreign && RAW_TEXT_TAGS.has(tagLower),
      rcdata: !foreign && RCDATA_TAGS.has(tagLower),
    };
    els.push(info);
    refs.push({ kind: 'el', id });

    if (!implicit && loc) {
      const st = info.startTag;
      if (info.end < st.end) {
        info.end = st.end;
        info.readOnly = 'unterminated element (parser ran to end of file)';
      }
      info.selfClosing = text.charCodeAt(st.end - 2) === 47 /* / */ && st.end - 2 > st.start;
      info.inner = info.endTag ? { start: st.end, end: info.endTag.start } : { start: st.end, end: Math.max(st.end, info.end) };
      if (info.isVoid || (foreign && info.selfClosing && !info.endTag)) info.inner = { start: st.end, end: st.end };
      if (loc.attrs) {
        for (const a of Object.values(loc.attrs)) {
          const ai = parseAttr(text, a.startOffset, a.endOffset);
          if (!info.attrs.has(ai.name)) info.attrs.set(ai.name, ai);
          info.attrList.push(ai);
        }
        const byName = new Map(p5.attrs.map((x) => [x.name.toLowerCase(), x.value]));
        for (const ai of info.attrList) {
          const v = byName.get(ai.name);
          if (v !== undefined) ai.value = v;
        }
      }
    }

    const hasShadow = tagLower === 'template' && p5.attrs.some((a) => a.name === 'shadowrootmode' || a.name === 'shadowroot');
    if (hasShadow) info.readOnly = 'declarative shadow DOM (read-only)';

    // children
    if (tagLower === 'template' && !foreign && 'content' in p5) {
      pushChildren((p5 as unknown as { content: P5Parent }).content, id, true);
    } else {
      pushChildren(p5, id, inTemplate);
    }
  }

  const rootId = els.findIndex((e) => e.parent === -1 && e.tagLower === 'html');
  const findChild = (pid: number, tag: string) => (pid < 0 ? -1 : els.findIndex((e) => e.parent === pid && e.tagLower === tag));
  const headId = findChild(rootId, 'head');
  const bodyId = findChild(rootId, 'body');

  validate(text, els, warnings);
  // propagate shadow read-only to the subtree
  for (const e of els) {
    if (e.parent >= 0 && els[e.parent].readOnly?.startsWith('declarative shadow') && !e.readOnly) e.readOnly = els[e.parent].readOnly;
  }
  if (issues.length) warnings.push(`${issues.length}${issues.length >= 500 ? '+' : ''} HTML parse issue(s); the file will be edited conservatively.`);
  return { text, els, top, rootId, headId, bodyId, issues, warnings };
}

function parseAttr(src: string, s: number, e: number): AttrInfo {
  let i = s;
  if (src[i] === '=') i++;
  while (i < e && !/[\s/>=]/.test(src[i])) i++;
  const nameEnd = i;
  let j = i;
  while (j < e && /\s/.test(src[j])) j++;
  let hasValue = false;
  let quote: '"' | "'" | '' = '';
  let valueStart = e;
  let valueEnd = e;
  if (src[j] === '=') {
    hasValue = true;
    j++;
    while (j < e && /\s/.test(src[j])) j++;
    if (src[j] === '"' || src[j] === "'") {
      quote = src[j] as '"' | "'";
      valueStart = j + 1;
      valueEnd = e - 1 >= valueStart && src[e - 1] === quote ? e - 1 : e;
    } else {
      valueStart = j;
      valueEnd = e;
    }
  }
  const rawName = src.slice(s, nameEnd);
  return { name: rawName.toLowerCase(), rawName, start: s, end: e, hasValue, quote, valueStart, valueEnd, value: '' };
}

function validate(src: string, els: ElInfo[], warnings: string[]) {
  const seenStart = new Map<number, number>();
  for (const e of els) {
    if (e.implicit) continue;
    const t = src.substr(e.startTag.start + 1, e.tag.length).toLowerCase();
    if (src[e.startTag.start] !== '<' || t !== e.tagLower) {
      e.readOnly = 'start tag does not match source';
      continue;
    }
    const prev = seenStart.get(e.startTag.start);
    if (prev !== undefined) {
      e.readOnly = els[prev].readOnly = 'ambiguous source mapping (duplicate range)';
    } else seenStart.set(e.startTag.start, e.id);
  }
  // containment + sibling overlap
  const checkParent = (parentIdx: number, refs: NodeRef[], range: Range | null) => {
    let lastEnd = -1;
    let prevEl: ElInfo | null = null;
    for (const r of refs) {
      let s = -1, en = -1;
      let el: ElInfo | null = null;
      if (r.kind === 'el') {
        el = els[r.id];
        if (el.implicit) {
          // implicit parents (tbody): check their children against the same container
          checkParent(r.id, el.nodes, range);
          continue;
        }
        s = el.start; en = el.end;
      } else { s = r.start; en = r.end; }
      if (range && (s < range.start || en > range.end)) {
        if (el) el.readOnly ||= 'outside parent range (misnested or foster-parented markup)';
        else if (parentIdx >= 0) els[parentIdx].textUnsafe ||= 'text outside parent range';
      }
      if (s < lastEnd) {
        if (el) {
          el.readOnly ||= 'overlaps sibling (misnested markup)';
          if (prevEl) prevEl.readOnly ||= 'overlaps sibling (misnested markup)';
        } else if (parentIdx >= 0) els[parentIdx].textUnsafe ||= 'overlapping nodes';
      }
      if (en > lastEnd) lastEnd = en;
      if (el) prevEl = el;
    }
  };
  for (const e of els) {
    checkParent(e.id, e.nodes, !e.implicit && e.inner.start >= 0 ? e.inner : null);
    if (e.implicit) continue;
    if (e.nodes.some((n) => n.kind === 'el' && els[n.id].implicit && !isTableSection(els[n.id]))) {
      e.textUnsafe ||= 'contains implied elements (parser adjusted the markup)';
    }
  }
  // top-level
  void warnings;
}

function isTableSection(e: ElInfo): boolean {
  return e.tagLower === 'tbody' || e.tagLower === 'thead' || e.tagLower === 'tfoot' || e.tagLower === 'colgroup';
}

/** Deepest explicit element whose [start,end) contains pos. */
export function findElementAt(map: SourceMap, pos: number): ElInfo | null {
  let cur: ElInfo | null = null;
  let refs: NodeRef[] = map.top;
  for (;;) {
    let next: ElInfo | null = null;
    const queue: NodeRef[] = [...refs];
    while (queue.length) {
      const r = queue.shift()!;
      if (r.kind !== 'el') continue;
      const e = map.els[r.id];
      if (e.implicit) { queue.unshift(...e.nodes); continue; }
      if (e.start <= pos && pos < e.end) { next = e; break; }
    }
    if (!next) break;
    cur = next;
    refs = next.nodes;
  }
  return cur;
}

/** Text of an element's direct text nodes (decoded) – used for labels. */
export function directText(map: SourceMap, e: ElInfo): string {
  let s = '';
  for (const n of e.nodes) if (n.kind === 'text') s += n.value;
  return s;
}

export function elementChildren(map: SourceMap, e: ElInfo): ElInfo[] {
  const out: ElInfo[] = [];
  for (const n of e.nodes) if (n.kind === 'el') out.push(map.els[n.id]);
  return out;
}

/** Children with implicit wrappers (tbody) flattened. */
export function explicitChildren(map: SourceMap, e: ElInfo | null): ElInfo[] {
  const out: ElInfo[] = [];
  const refs = e ? e.nodes : map.top;
  for (const n of refs) {
    if (n.kind !== 'el') continue;
    const c = map.els[n.id];
    if (c.implicit) out.push(...explicitChildren(map, c));
    else out.push(c);
  }
  return out;
}

export function classList(e: ElInfo): string[] {
  const c = e.attrs.get('class');
  return c ? c.value.split(/\s+/).filter(Boolean) : [];
}

/**
 * Units of a text node, aligned with the parser's decoded value. Returns null when the
 * source text cannot be reproduced from the node range (e.g. text merged across `</body>`).
 * Handles the parser dropping the first newline after <pre>/<textarea>/<listing>.
 */
export function textUnits(src: string, n: Extract<NodeRef, { kind: 'text' }>): Unit[] | null {
  const u = scanUnits(src, n.start, n.end, n.raw ? 'raw' : 'text');
  if (unitsToString(u) === n.value) return u;
  if (u.length && u[0].ch === '\n') {
    const rest = u.slice(1);
    if (unitsToString(rest) === n.value) return rest;
  }
  return null;
}

export function textNodeConsistent(src: string, n: Extract<NodeRef, { kind: 'text' }>): boolean {
  return textUnits(src, n) !== null;
}

export function scanUnitsForAttr(src: string, a: AttrInfo): Unit[] {
  return scanUnits(src, a.valueStart, a.valueEnd, 'attr');
}

export function isEditable(e: ElInfo): boolean {
  return !e.implicit && !e.readOnly;
}
