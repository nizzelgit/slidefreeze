import type { FileEncoding } from './codec';
import { diffToPatch, mapOffset, type Patch, applyPatches } from './patch';
import { EditError } from './errors';
import { explicitChildren, parseSource, scanUnitsForAttr, type AttrInfo, type ElInfo, type SourceMap } from './sourcemap';
import { escapeFor } from './entities';
import { freshStyle, styleEdits, applyTextEdits, type TextEdit } from './css';
import { diffSeq } from './diff';
import { sourceTokens, tokEq, textEditBlocker, type Tok } from './tokens';
import { INLINE_TAGS, LEADING_NEWLINE_DROPPED, VOID_TAGS } from './html-spec';
import { boundImagePatches, resolveBoundImage } from './boundsrc';

export interface EditCtx {
  eol: string;
  enc: FileEncoding;
  /** how void elements are written when created: '<br>' | '<br/>' | '<br />' */
  voidSlash: '' | '/' | ' /';
}

export interface OpResult {
  patches: Patch[];
  label: string;
  /** run on the re-parsed document; return an error message to abort and roll back */
  verify?: (next: SourceMap) => string | null;
  /** start offset (in the NEW text) of an element the editor should select afterwards */
  selectStart?: number;
}

export function makeCtx(map: SourceMap, enc: FileEncoding, eol: string): EditCtx {
  let voidSlash: EditCtx['voidSlash'] = '';
  for (const e of map.els) {
    if (e.implicit || !e.isVoid || e.foreign) continue;
    const st = map.text.slice(e.startTag.start, e.startTag.end);
    if (st.endsWith(' />')) voidSlash = ' /';
    else if (st.endsWith('/>')) voidSlash = '/';
    break;
  }
  return { eol, enc, voidSlash };
}

export function getEl(map: SourceMap, id: number): ElInfo {
  const e = map.els[id];
  if (!e) throw new EditError('not-found', `no element with id ${id}`);
  return e;
}

function writable(e: ElInfo): ElInfo {
  if (e.implicit) throw new EditError('read-only', `<${e.tagLower}> was created by the HTML parser and has no source tag`);
  if (e.readOnly) throw new EditError('read-only', e.readOnly);
  return e;
}

export function combine(label: string, results: OpResult[]): OpResult {
  return {
    label,
    patches: results.flatMap((r) => r.patches),
    verify: (m) => {
      for (const r of results) {
        const msg = r.verify?.(m);
        if (msg) return msg;
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------- attributes

const tagNameEnd = (e: ElInfo) => e.startTag.start + 1 + e.tag.length;

/** Map decoded-level edits within an attribute value to source patches. */
function mapAttrEdits(map: SourceMap, ctx: EditCtx, a: AttrInfo, oldDecoded: string, edits: TextEdit[]): Patch[] {
  const src = map.text;
  const ctxName = a.quote === "'" ? 'attr-sq' : 'attr-dq';
  const newDecoded = applyTextEdits(oldDecoded, edits);
  const rewrite = (): Patch[] => [
    { start: a.start, end: a.end, text: `${a.rawName}="${escapeFor(newDecoded, { eol: ctx.eol, enc: ctx.enc, ctx: 'attr-dq' })}"` },
  ];
  if (!a.quote) return rewrite();
  const units = scanUnitsForAttr(src, a);
  const bounds: number[] = []; // decoded offset at start of unit i
  let acc = 0;
  let joined = '';
  for (const u of units) {
    bounds.push(acc);
    acc += u.ch.length;
    joined += u.ch;
  }
  bounds.push(acc);
  if (joined !== oldDecoded) return rewrite();
  const toRaw = (d: number, isEnd: boolean): number | null => {
    const idx = bounds.indexOf(d);
    if (idx < 0) return null;
    if (idx >= units.length) return a.valueEnd;
    void isEnd;
    return units[idx].start;
  };
  const out: Patch[] = [];
  for (const ed of edits) {
    const s = toRaw(ed.start, false);
    const e = toRaw(ed.end, true);
    if (s === null || e === null) return rewrite();
    out.push({ start: s, end: e, text: escapeFor(ed.text, { eol: ctx.eol, enc: ctx.enc, ctx: ctxName }) });
  }
  return out;
}

function addAttrPatch(e: ElInfo, ctx: EditCtx, name: string, value: string): Patch {
  const pos = e.attrList.length ? Math.max(...e.attrList.map((a) => a.end)) : tagNameEnd(e);
  return { start: pos, end: pos, text: ` ${name}="${escapeFor(value, { eol: ctx.eol, enc: ctx.enc, ctx: 'attr-dq' })}"` };
}

function removeAttrPatch(e: ElInfo, a: AttrInfo): Patch {
  let prevEnd = tagNameEnd(e);
  for (const o of e.attrList) if (o.end <= a.start && o.end > prevEnd) prevEnd = o.end;
  return { start: prevEnd, end: a.end, text: '' };
}

export function opSetAttr(map: SourceMap, ctx: EditCtx, id: number, name: string, value: string | null): OpResult {
  const e = writable(getEl(map, id));
  name = name.toLowerCase();
  if (!/^[^\s"'<>/=\0]+$/.test(name)) throw new EditError('invalid', `invalid attribute name "${name}"`);
  const a = e.attrs.get(name);
  const label = `Set ${name}`;
  if (!a) {
    if (value === null) return { patches: [], label };
    return { patches: [addAttrPatch(e, ctx, name, value)], label };
  }
  if (value === null) return { patches: [removeAttrPatch(e, a)], label: `Remove ${name}` };
  if (!a.hasValue) {
    if (value === '') return { patches: [], label };
    return { patches: [{ start: a.end, end: a.end, text: `="${escapeFor(value, { eol: ctx.eol, enc: ctx.enc, ctx: 'attr-dq' })}"` }], label };
  }
  if (a.value === value) return { patches: [], label };
  const d = diffToPatch(a.value, value)!;
  return { patches: mapAttrEdits(map, ctx, a, a.value, [{ start: d.start, end: d.end, text: d.text }]), label };
}

/** attributes a lazy loader copies into `src` (reveal.js, lazysizes, lozad, vanilla-lazyload...) */
const LAZY_SRC = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy'];
/** candidate lists that would win over `src`, in the browser or in a lazy loader */
const SRCSETS = ['srcset', 'data-srcset', 'data-lazy-srcset'];

/**
 * Point an <img> at a new picture. An image a lazy loader fills (`data-src`) gets the URL there: the loader
 * copies it over `src`, so writing `src` alone would be undone as soon as the page runs. `src` is written when the
 * element has one or no lazy attribute exists; stale `srcset` variants are removed.
 */
export function opReplaceImage(map: SourceMap, ctx: EditCtx, id: number, url: string): OpResult {
  const e = writable(getEl(map, id));
  const parts: OpResult[] = [];
  // `:src="coverImage"`: the framework writes the attribute from a script value, so that value is what has to change
  const bound = resolveBoundImage(map, id);
  if (bound && !bound.ok) throw new EditError('unsupported', bound.message);
  if (bound && bound.ok) {
    parts.push({ patches: boundImagePatches(bound.places, url), label: 'Replace image' });
    const boundNames = new Set(bound.attrs.map((b) => b.target));
    for (const n of SRCSETS) if (e.attrs.has(n) && !boundNames.has(n)) parts.push(opSetAttr(map, ctx, id, n, null));
    return combine('Replace image', parts);
  }
  const lazy = LAZY_SRC.filter((n) => e.attrs.has(n));
  for (const n of lazy) parts.push(opSetAttr(map, ctx, id, n, url));
  if (e.attrs.has('src') || !lazy.length) parts.push(opSetAttr(map, ctx, id, 'src', url));
  for (const n of SRCSETS) if (e.attrs.has(n)) parts.push(opSetAttr(map, ctx, id, n, null));
  return combine('Replace image', parts);
}

// -------------------------------------------------------------------- styles

export function opSetStyle(map: SourceMap, ctx: EditCtx, id: number, changes: Record<string, string | null>): OpResult {
  const e = writable(getEl(map, id));
  const label = 'Style ' + Object.keys(changes).join(', ');
  const a = e.attrs.get('style');
  const clean: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(changes)) {
    if (!/^(--[\w-]+|[a-zA-Z-]+)$/.test(k)) throw new EditError('invalid', `invalid CSS property "${k}"`);
    clean[k] = v === null ? null : String(v).replace(/[\r\n]+/g, ' ');
  }
  if (!a) {
    const txt = freshStyle(clean);
    if (!txt) return { patches: [], label };
    return { patches: [addAttrPatch(e, ctx, 'style', txt)], label };
  }
  if (!a.hasValue) {
    const txt = freshStyle(clean);
    if (!txt) return { patches: [], label };
    return { patches: [{ start: a.end, end: a.end, text: `="${escapeFor(txt, { eol: ctx.eol, enc: ctx.enc, ctx: 'attr-dq' })}"` }], label };
  }
  const res = styleEdits(a.value, clean);
  if (res.empty && a.value.trim() === '' ) return { patches: [], label };
  if (res.empty) return { patches: [removeAttrPatch(e, a)], label };
  if (!res.edits.length) return { patches: [], label };
  return { patches: mapAttrEdits(map, ctx, a, a.value, res.edits), label };
}

// ---------------------------------------------------------------- text edits

function lineStartOf(src: string, pos: number): number {
  return Math.max(src.lastIndexOf('\n', pos - 1), src.lastIndexOf('\r', pos - 1)) + 1;
}

function indentInfo(src: string, pos: number): { onOwnLine: boolean; indent: string } {
  const ls = lineStartOf(src, pos);
  const pre = src.slice(ls, pos);
  if (/^[ \t]*$/.test(pre)) return { onOwnLine: true, indent: pre };
  return { onOwnLine: false, indent: /^[ \t]*/.exec(pre)![0] };
}

export interface WireNewAttrs {
  attrs?: [string, string][];
}

const NEW_TAG_OK = new Set([...INLINE_TAGS, 'br']);

function newOpenHtml(ctx: EditCtx, t: Extract<Tok, { k: 'o' | 'a' }>): string {
  if (!NEW_TAG_OK.has(t.tag) && !(t.k === 'a' && VOID_TAGS.has(t.tag))) {
    throw new EditError('unsupported', `<${t.tag}> cannot be created by text editing`);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(t.tag)) throw new EditError('invalid', 'bad tag name');
  let attrs = '';
  for (const [n, v] of t.attrs ?? []) {
    if (!/^[^\s"'<>/=\0]+$/.test(n)) continue;
    attrs += ` ${n}="${escapeFor(v, { eol: ctx.eol, enc: ctx.enc, ctx: 'attr-dq' })}"`;
  }
  if (VOID_TAGS.has(t.tag)) return `<${t.tag}${attrs}${ctx.voidSlash === ' /' ? ' /' : ctx.voidSlash === '/' ? '/' : ''}>`;
  return `<${t.tag}${attrs}>`;
}

/**
 * Browsers insert U+00A0 for typed spaces at the edges of text. For NEWLY written text, turn an
 * isolated nbsp into a regular space; keep it when it sits next to another space (so visual
 * double spaces survive).
 */
export function collapseNbsp(s: string): string {
  if (!s.includes('\u00a0')) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\u00a0') { out += c; continue; }
    const prev = s[i - 1];
    const next = s[i + 1];
    const adj = (x: string | undefined) => x !== undefined && /[\s\u00a0]/.test(x);
    out += adj(prev) || adj(next) ? c : ' ';
  }
  return out;
}

function textFor(map: SourceMap, ctx: EditCtx, toks: Tok[]): string {
  let out = '';
  let run = '';
  const flush = () => {
    if (run) out += escapeFor(collapseNbsp(run), { eol: ctx.eol, enc: ctx.enc, ctx: 'text' });
    run = '';
  };
  for (const t of toks) {
    if (t.k === 'c') { run += t.ch; continue; }
    flush();
    if (t.k === 'm') {
      if (t.data.includes('-->')) throw new EditError('invalid', 'comment contains -->');
      out += `<!--${t.data}-->`;
    } else if (t.k === 'o') {
      if (t.id !== null) throw new EditError('structural', 'text edit would re-order or duplicate existing elements; use the layer panel or code view');
      out += newOpenHtml(ctx, t);
    } else if (t.k === 'x') {
      if (t.id !== null) throw new EditError('structural', 'text edit would re-order or duplicate existing elements; use the layer panel or code view');
      out += `</${t.tag}>`;
    } else if (t.k === 'a') {
      if (t.id !== null) {
        const c = map.els[t.id];
        if (!c || c.implicit) throw new EditError('structural', 'cannot copy element');
        out += map.text.slice(c.start, c.end);
      } else out += newOpenHtml(ctx, t);
    } else throw new EditError('unsupported', 'runtime-generated content cannot be written to the source');
  }
  flush();
  return out;
}

/**
 * Translate a new inline token sequence for element `id` into minimal patches.
 * Only the tokens that differ from the source are rewritten; entities, comments,
 * attribute order and untouched markup remain byte-identical.
 */
export function opSetText(map: SourceMap, ctx: EditCtx, id: number, next: Tok[]): OpResult {
  const e = writable(getEl(map, id));
  const { toks, emptyPos } = sourceTokens(map, e);
  const label = 'Edit text';
  const hunks = diffSeq(toks, next, tokEq);
  const patches: Patch[] = [];
  for (const h0 of hunks) {
    let { a0, a1, b0, b1 } = h0;
    // never split a multi-code-point entity group
    while (a0 > 0 && a0 < toks.length && (toks[a0] as { cont?: boolean }).cont) { a0--; b0--; }
    while (a1 < toks.length && (toks[a1] as { cont?: boolean }).cont) { a1++; b1++; }
    let start: number;
    let end: number;
    if (a1 > a0) {
      start = toks[a0].s!;
      end = toks[a1 - 1].e!;
    } else {
      start = a0 < toks.length ? toks[a0].s! : toks.length ? toks[toks.length - 1].e! : emptyPos;
      end = start;
    }
    let text = textFor(map, ctx, next.slice(b0, b1));
    if (a0 === 0 && start === e.inner.start && LEADING_NEWLINE_DROPPED.has(e.tagLower) && /^[\r\n]/.test(text)) text = ctx.eol + text;
    patches.push({ start, end, text });
  }
  // merge touching patches (can arise from group expansion)
  const merged: Patch[] = [];
  for (const p of patches) {
    const prev = merged[merged.length - 1];
    if (prev && p.start <= prev.end) {
      prev.text += p.text;
      prev.end = Math.max(prev.end, p.end);
    } else merged.push({ ...p });
  }
  const start = e.start;
  return {
    patches: merged,
    label,
    verify: (nm) => {
      const ne = nm.els.find((x) => !x.implicit && x.start === start);
      if (!ne) return 'edited element not found after patch';
      let got: Tok[];
      try {
        got = sourceTokens(nm, ne).toks;
      } catch (err) {
        return 'edited element could not be re-read: ' + (err as Error).message;
      }
      if (got.length !== next.length) return `token count mismatch (${got.length} vs ${next.length})`;
      for (let i = 0; i < got.length; i++) {
        const x = got[i];
        const y = next[i];
        if (x.k !== y.k) return `token kind mismatch at ${i}`;
        // a typed space the browser made a nbsp is written as a plain space (collapseNbsp)
        if (x.k === 'c' && x.ch !== (y as typeof x).ch && !(x.ch === ' ' && (y as typeof x).ch === ' ')) return `char mismatch at ${i}`;
        if ((x.k === 'o' || x.k === 'x' || x.k === 'a') && x.tag !== (y as typeof x).tag) return `tag mismatch at ${i}`;
        if (x.k === 'm' && x.data !== (y as typeof x).data) return `comment mismatch at ${i}`;
      }
      return null;
    },
  };
}

/**
 * Replace the text of an element that holds nothing but text (an SVG <text>, which has no inline
 * formatting model). Only the part of the raw text that differs is rewritten.
 */
export function opSetPlainText(map: SourceMap, ctx: EditCtx, id: number, text: string): OpResult {
  const e = writable(getEl(map, id));
  if (e.isVoid || e.rawText || e.rcdata) throw new EditError('unsupported', `<${e.tagLower}> text cannot be edited this way`);
  if (e.nodes.some((n) => n.kind !== 'text')) throw new EditError('structural', 'this text contains nested elements or comments; edit it in the code view');
  const raw = map.text.slice(e.inner.start, e.inner.end);
  if (raw.includes('<![CDATA[')) throw new EditError('unsupported', 'CDATA text is not edited here; use the code view');
  const next = escapeFor(text, { eol: ctx.eol, enc: ctx.enc, ctx: 'text' });
  let p = 0;
  while (p < raw.length && p < next.length && raw[p] === next[p]) p++;
  let s = 0;
  while (s < raw.length - p && s < next.length - p && raw[raw.length - 1 - s] === next[next.length - 1 - s]) s++;
  const start = e.start;
  const innerStart = e.inner.start;
  return {
    patches: [{ start: innerStart + p, end: innerStart + raw.length - s, text: next.slice(p, next.length - s) }],
    label: 'Edit text',
    verify: (nm) => {
      const ne = nm.els.find((x) => !x.implicit && x.start === start);
      if (!ne) return 'edited element not found after patch';
      return nm.text.slice(ne.inner.start, ne.inner.end) === next ? null : 'text mismatch after patch';
    },
  };
}

export { textEditBlocker };

// ------------------------------------------------------- structural operations

function countExplicit(m: SourceMap): number {
  let n = 0;
  for (const e of m.els) if (!e.implicit) n++;
  return n;
}

function subtreeCount(map: SourceMap, e: ElInfo): number {
  let n = 1;
  const stack = [...e.nodes];
  while (stack.length) {
    const r = stack.pop()!;
    if (r.kind !== 'el') continue;
    const c = map.els[r.id];
    if (!c.implicit) n++;
    stack.push(...c.nodes);
  }
  return n;
}

/** Range to delete for an element, widened to the whole line if it sits alone on it. */
function removalRange(src: string, e: ElInfo): [number, number] {
  const start = e.start;
  const end = e.end;
  const ls = lineStartOf(src, start);
  if (!/^[ \t]*$/.test(src.slice(ls, start))) return [start, end];
  let i = end;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
  if (i >= src.length) return [ls, i];
  if (src[i] === '\r') { i++; if (src[i] === '\n') i++; return [ls, i]; }
  if (src[i] === '\n') return [ls, i + 1];
  return [start, end];
}

export function opDelete(map: SourceMap, _ctx: EditCtx, id: number): OpResult {
  const e = writable(getEl(map, id));
  if (['html', 'head', 'body'].includes(e.tagLower) && e.parent <= 0) throw new EditError('invalid', `<${e.tagLower}> cannot be deleted`);
  const [s, en] = removalRange(map.text, e);
  const expected = countExplicit(map) - subtreeCount(map, e);
  return {
    patches: [{ start: s, end: en, text: '' }],
    label: `Delete <${e.tagLower}>`,
    verify: (nm) => (countExplicit(nm) === expected ? null : `element count after delete is ${countExplicit(nm)}, expected ${expected}`),
  };
}

function copyText(map: SourceMap, ctx: EditCtx, e: ElInfo): string {
  // slice, with id attributes renamed so the copy does not create duplicate ids
  const src = map.text;
  const patches: Patch[] = [];
  const consider = (x: ElInfo) => {
    const a = x.attrs.get('id');
    if (a && a.hasValue && a.quote && a.value) {
      const units = a.value;
      void units;
      patches.push({ start: a.valueEnd - e.start, end: a.valueEnd - e.start, text: '-copy' });
    }
  };
  consider(e);
  const stack = [...e.nodes];
  while (stack.length) {
    const r = stack.pop()!;
    if (r.kind !== 'el') continue;
    const c = map.els[r.id];
    if (!c.implicit) consider(c);
    stack.push(...c.nodes);
  }
  void ctx;
  let t = src.slice(e.start, e.end);
  t = applyPatches(t, patches);
  return t;
}

export function opDuplicate(map: SourceMap, ctx: EditCtx, id: number): OpResult {
  const e = writable(getEl(map, id));
  if (['html', 'head', 'body'].includes(e.tagLower)) throw new EditError('invalid', `<${e.tagLower}> cannot be duplicated`);
  const src = map.text;
  let text = copyText(map, ctx, e);
  const ii = indentInfo(src, e.start);
  let pos = e.end;
  let ins: string;
  if (!e.endTag) {
    // implicit end: element text ends with trailing whitespace which belongs to it
    ins = text;
  } else {
    ins = ii.onOwnLine ? ctx.eol + ii.indent + text : text;
  }
  void pos;
  const expected = countExplicit(map) + subtreeCount(map, e);
  return {
    selectStart: e.end + (ins.length - text.length),
    patches: [{ start: e.end, end: e.end, text: ins }],
    label: `Duplicate <${e.tagLower}>`,
    verify: (nm) => (countExplicit(nm) === expected ? null : `element count after duplicate is ${countExplicit(nm)}, expected ${expected}`),
  };
}

function trimmedEnd(src: string, e: ElInfo): number {
  if (e.endTag) return e.end;
  let i = e.end;
  while (i > e.startTag.end && /\s/.test(src[i - 1])) i--;
  return i;
}

function planInsert(map: SourceMap, ctx: EditCtx, parentId: number, beforeId: number | null, html: string): Patch & { htmlOffset: number } {
  const p = planInsertRaw(map, ctx, parentId, beforeId, html);
  return { ...p, htmlOffset: p.text.indexOf(html) };
}

function planInsertRaw(map: SourceMap, ctx: EditCtx, parentId: number, beforeId: number | null, html: string): Patch {
  const src = map.text;
  const parent = getEl(map, parentId);
  if (beforeId !== null) {
    const before = getEl(map, beforeId);
    if (before.implicit) throw new EditError('read-only', 'reference element has no source');
    if (before.readOnly) throw new EditError('read-only', 'reference element: ' + before.readOnly);
    const ii = indentInfo(src, before.start);
    return { start: before.start, end: before.start, text: ii.onOwnLine ? html + ctx.eol + ii.indent : html };
  }
  if (parent.implicit) {
    const kids = explicitChildren(map, parent);
    if (!kids.length) throw new EditError('read-only', 'cannot insert into an element that has no source tags');
  } else writable(parent);
  if (parent.isVoid || parent.rawText || parent.rcdata || parent.foreign && false) {
    throw new EditError('invalid', `cannot insert children into <${parent.tagLower}>`);
  }
  const kids = explicitChildren(map, parent);
  if (kids.length) {
    const last = kids[kids.length - 1];
    if (last.readOnly) throw new EditError('read-only', 'reference element: ' + last.readOnly);
    const ii = indentInfo(src, last.start);
    const pos = trimmedEnd(src, last);
    return { start: pos, end: pos, text: ii.onOwnLine ? ctx.eol + ii.indent + html : html };
  }
  const inner = src.slice(parent.inner.start, parent.inner.end);
  if (/^\s*$/.test(inner) && /[\r\n]/.test(inner)) {
    const pi = indentInfo(src, parent.start);
    return { start: parent.inner.start, end: parent.inner.start, text: ctx.eol + pi.indent + '  ' + html };
  }
  return { start: parent.inner.end, end: parent.inner.end, text: html };
}

export function opInsertHtml(map: SourceMap, ctx: EditCtx, parentId: number, beforeId: number | null, html: string, label = 'Insert element'): OpResult {
  const sub = parseSource(html);
  const added = countExplicit(sub);
  if (added === 0) throw new EditError('invalid', 'nothing to insert');
  const p = planInsert(map, ctx, parentId, beforeId, html);
  const expected = countExplicit(map) + added;
  return {
    selectStart: p.start + p.htmlOffset,
    patches: [{ start: p.start, end: p.end, text: p.text }],
    label,
    verify: (nm) => (countExplicit(nm) === expected ? null : `element count after insert is ${countExplicit(nm)}, expected ${expected}`),
  };
}

export function opMove(map: SourceMap, ctx: EditCtx, id: number, parentId: number, beforeId: number | null): OpResult {
  const e = writable(getEl(map, id));
  if (['html', 'head', 'body'].includes(e.tagLower) && e.parent <= 0) throw new EditError('invalid', `<${e.tagLower}> cannot be moved`);
  const parent = getEl(map, parentId);
  if (parent.id === e.id || (!parent.implicit && parent.start >= e.start && parent.end <= e.end) || isDescendant(map, parent, e)) {
    throw new EditError('invalid', 'cannot move an element into itself');
  }
  if (beforeId === e.id) return { patches: [], label: 'Move' };
  // no-op: already directly before `beforeId` (or last when beforeId null)
  const sibs = explicitChildren(map, parent);
  const idx = sibs.findIndex((x) => x.id === e.id);
  if (idx >= 0) {
    const next = sibs[idx + 1] ?? null;
    if ((next?.id ?? null) === beforeId) return { patches: [], label: 'Move' };
  }
  if (beforeId !== null && !sibs.some((x) => x.id === beforeId)) throw new EditError('invalid', 'reference sibling is not a child of the target parent');
  if (beforeId !== null) {
    const b = getEl(map, beforeId);
    if (isDescendant(map, b, e)) throw new EditError('invalid', 'cannot move an element into itself');
  }
  const src = map.text;
  const [rs, re] = removalRange(src, e);
  let block = src.slice(e.start, e.end);
  if (!e.endTag) block = block.replace(/\s+$/, '');
  const ins = planInsert(map, ctx, parentId, beforeId, block);
  if (ins.start > rs && ins.start < re) throw new EditError('invalid', 'insertion point lies inside the moved element');
  const expected = countExplicit(map);
  return {
    selectStart: ins.start + ins.htmlOffset - (rs < ins.start ? re - rs : 0),
    patches: [{ start: rs, end: re, text: '' }, { start: ins.start, end: ins.end, text: ins.text }],
    label: `Move <${e.tagLower}>`,
    verify: (nm) => (countExplicit(nm) === expected ? null : `element count after move is ${countExplicit(nm)}, expected ${expected}`),
  };
}

function isDescendant(map: SourceMap, x: ElInfo, anc: ElInfo): boolean {
  for (let p = x.parent; p >= 0; p = map.els[p].parent) if (p === anc.id) return true;
  return false;
}

/** Move an element one step among its siblings. */
export function opReorder(map: SourceMap, ctx: EditCtx, id: number, dir: -1 | 1): OpResult {
  const e = getEl(map, id);
  const parent = e.parent >= 0 ? map.els[e.parent] : null;
  if (!parent) throw new EditError('invalid', 'root element');
  // find nearest explicit ancestor-or-self container (skip implicit wrappers)
  let container = parent;
  const sibs = explicitChildren(map, container);
  const idx = sibs.findIndex((x) => x.id === id);
  if (idx < 0) throw new EditError('invalid', 'element not found among siblings');
  const target = idx + dir;
  if (target < 0 || target >= sibs.length) return { patches: [], label: 'Reorder' };
  if (dir === -1) return opMove(map, ctx, id, container.id, sibs[target].id);
  const after = sibs[target + 1] ?? null;
  return opMove(map, ctx, id, container.id, after ? after.id : null);
}

export { mapOffset };
