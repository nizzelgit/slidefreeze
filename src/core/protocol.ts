/**
 * Strict message schema for the shell <-> canvas channel. Everything coming from the
 * (untrusted) document iframe is validated here; unknown shapes are dropped.
 */
import type { Tok } from './tokens';

export type WireItem =
  | { t: 's'; v: string }
  | { t: 'm'; v: string }
  | { t: 'r' }
  /** a formula KaTeX drew at runtime: the source holds it as TeX between delimiters */
  | { t: 'f'; tex: string; display: boolean }
  | { t: 'o' | 'a'; id: number | null; tag: string; attrs?: [string, string][] }
  | { t: 'x'; id: number | null; tag: string };

export interface SelectionInfo {
  id: number | null;
  tag: string;
  /** how many live elements were made from this source element (x-for / v-for / cloned templates show one element several times) */
  copies: number;
  runtime: boolean;
  rect: { x: number; y: number; w: number; h: number };
  movable: boolean;
  resizable: boolean;
  moveBlockedReason: string | null;
  textEditable: boolean;
  textRootId: number | null;
  isImage: boolean;
  position: string;
  display: string;
}

/** A style rule the canvas found (get-cascade). Everything here is untrusted: it is only a pointer the shell resolves in the source. */
export interface CascadeRule {
  /** where the rule lives: an inline <style> of the file, an external/imported/constructed sheet, or a <style> a script added */
  src: 'style' | 'link' | 'import' | 'constructed' | 'runtime';
  /** data-wysiwyg-id of the <style> element (src 'style') */
  styleId: number | null;
  /** keys of the grouping rules around it (`@media ...`), outermost first */
  path: string[];
  /** selector as the browser serialises it (display only) */
  sel: string;
  /** fingerprint of the rule's cssText and its position among identical rules (null: not identifiable) */
  fp: string | null;
  k: number;
  n: number;
  /** elements the selector matches (only for rules that match the selected element) */
  count: number;
  /** why the canvas considers it not editable (nesting, unsupported at-rule, not inline) */
  ro: string | null;
  /** matches the selected element itself */
  m: boolean;
}
export interface CascadeDecl {
  /** index into rules, -1 = the element's style attribute */
  r: number;
  v: string;
  imp: boolean;
  /** shorthand the value comes from when the longhand itself reads '' (var() in a shorthand) */
  via: string;
}
export interface CascadeProp {
  computed: string;
  /** declarations that apply, the winner first */
  decls: CascadeDecl[];
}
export interface CascadeVar {
  /** index into rules, -1 = a style attribute, -2 = not declared anywhere */
  r: number;
  v: string;
  imp: boolean;
  /** element (data-wysiwyg-id) that declares it when it is an ancestor; null = the element itself */
  on: number | null;
}
export interface Cascade {
  type: 'cascade';
  reqId: number;
  ok: boolean;
  rules: CascadeRule[];
  props: Map<string, CascadeProp>;
  vars: Map<string, CascadeVar>;
  /** stylesheets the page could not read (cross-origin <link>) */
  unreadable: number;
}

export type FromCanvas =
  | Cascade
  /** result of a soft rule edit: false = the live page could not be brought to the file's state, re-render */
  | { type: 'rule-applied'; reqId: number; ok: boolean }
  | { type: 'ready'; runtimeCount: number; title: string }
  | { type: 'select'; info: SelectionInfo | null }
  | { type: 'hover'; id: number | null }
  /**
   * `flat`: the same content with script-made wrappers unwrapped (sent when the element holds script-made parts);
   * `rt`: the double-clicked element was made by a script, this is its text (fallback: look it up in the scripts);
   * `hit`: the source element inside the text that was double-clicked
   */
  | { type: 'text-begin'; id: number; items: WireItem[]; flat?: WireItem[]; rt?: string; hit?: number; rtHost?: number; around?: string[] }
  /** `flat`: the items are in the unwrapped form the edit was started in */
  | { type: 'text-commit'; id: number; items: WireItem[]; flat?: boolean }
  | { type: 'editing'; id: number | null; on: boolean }
  /** new plain text for an SVG <text> element (the canvas already shows it) */
  | { type: 'svg-text'; id: number; text: string }
  /** double-click on an element a script created: look for the text in the scripts */
  | { type: 'runtime-text'; text: string; host: number | null; around: string[] }
  /** number of script-made elements, re-counted when the running page is paused */
  | { type: 'runtime-count'; count: number }
  /** sent before the `text-begin` / `runtime-text` of a double-click: the element of the file that was hit */
  | { type: 'dbl-target'; id: number }
  /** answer to `get-around`: short texts shown next to an element */
  | { type: 'around'; reqId: number; texts: string[] }
  /** double-click on a KaTeX formula: its TeX, whether it is a display formula, the source element of pre-rendered markup (null when a script drew it) and which copy of that TeX it is */
  | { type: 'math-edit'; tex: string; display: boolean; id: number | null; nth: number; count: number }
  /** "insert formula" while editing text: the text element and what lies in front of the caret (the text is committed first) */
  | { type: 'math-insert-at'; id: number; items: WireItem[] }
  /** drag of a script-created drawing part, in drawing units */
  | { type: 'runtime-move'; tag: string; x: number; y: number; text: string; dx: number; dy: number }
  | { type: 'style'; id: number; props: Record<string, string>; label: string; coalesce: string }
  | { type: 'key'; key: string; ctrl: boolean; shift: boolean; alt: boolean }
  | { type: 'notice'; level: 'info' | 'warn'; msg: string }
  | { type: 'log'; level: 'warn'; msg: string }
  | { type: 'replace-image'; id: number }
  /** a click that reached the page (Interact, or while playing): the source element, which copy of it (script-made clones share an id) and the child indexes down to a script-made target */
  | { type: 'interact-click'; id: number; nth: number; path: number[] }
  /** a navigation key the page got while playing (only reported when the editor found no slides: it is the page's only position memory) */
  | { type: 'interact-key'; key: string }
  /** answer to `page-key` (PageDown/PageUp on a deck without slides in the file): keys of what the page looked like before and after the press */
  | { type: 'page-state'; sid: number; before: string; after: string }
  | { type: 'deck'; count: number; mode: string; current: number }
  | { type: 'computed'; reqId: number; props: Record<string, string> | null; rect?: { x: number; y: number; w: number; h: number } }
  | { type: 'ack'; reqId: number }
  | { type: 'state'; reqId: number; scroll: [number, number]; slide: number; editing: boolean }
  | { type: 'pong'; n: number };

/** One thing the user did to the running page that is done again after a reload: a click (plain id, or id + copy + child path) or a navigation key. */
export type ReplayStep = number | { id: number; nth: number; path: number[] } | { key: string };
/** keys that may be replayed into the page (deck navigation) */
export const REPLAY_KEYS = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Enter'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e9;
const isStr = (v: unknown, max = 1_000_000): v is string => typeof v === 'string' && v.length <= max;
const MAX_ITEMS = 200_000;

function num(v: unknown): number {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}
function rect(v: unknown) {
  const o = isObj(v) ? v : {};
  return { x: num(o.x), y: num(o.y), w: num(o.w), h: num(o.h) };
}

export function parseWireItems(v: unknown): WireItem[] | null {
  if (!Array.isArray(v) || v.length > MAX_ITEMS) return null;
  const out: WireItem[] = [];
  for (const it of v) {
    if (!isObj(it)) return null;
    switch (it.t) {
      case 's':
        if (!isStr(it.v, 10_000_000)) return null;
        out.push({ t: 's', v: it.v });
        break;
      case 'm':
        if (!isStr(it.v)) return null;
        out.push({ t: 'm', v: it.v });
        break;
      case 'r':
        out.push({ t: 'r' });
        break;
      case 'f':
        if (!isStr(it.tex, 5000)) return null;
        out.push({ t: 'f', tex: it.tex, display: it.display === true });
        break;
      case 'o':
      case 'a':
      case 'x': {
        const id = it.id === null || it.id === undefined ? null : isInt(it.id) ? it.id : undefined;
        if (id === undefined || !isStr(it.tag, 40) || !/^[a-z][a-z0-9-]*$/.test(it.tag as string)) return null;
        if (it.t === 'x') out.push({ t: 'x', id, tag: it.tag as string });
        else {
          let attrs: [string, string][] | undefined;
          if (it.attrs !== undefined) {
            if (!Array.isArray(it.attrs) || it.attrs.length > 100) return null;
            attrs = [];
            for (const a of it.attrs) {
              if (!Array.isArray(a) || a.length !== 2 || !isStr(a[0], 200) || !isStr(a[1], 100_000)) return null;
              attrs.push([a[0], a[1]]);
            }
          }
          out.push({ t: it.t as 'o' | 'a', id, tag: it.tag as string, attrs });
        }
        break;
      }
      default:
        return null;
    }
  }
  return out;
}

const CASCADE_SRC = new Set(['style', 'link', 'import', 'constructed', 'runtime']);
const PROP_NAME = /^-{0,2}[A-Za-z][A-Za-z0-9-]*$/;
const VAR_NAME = /^--[A-Za-z0-9_-]{1,200}$/;
const FP = /^\d{1,9}:[0-9a-f]{1,8}:[0-9a-f]{1,8}$/;
const isIntIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** Strict validation of a get-cascade answer; any violation drops the whole message. */
export function parseCascade(d: Record<string, unknown>): Cascade | null {
  if (!isInt(d.reqId)) return null;
  if (d.ok !== true) return { type: 'cascade', reqId: d.reqId, ok: false, rules: [], props: new Map(), vars: new Map(), unreadable: 0 };
  if (!Array.isArray(d.rules) || d.rules.length > 400 || !isObj(d.props) || !isObj(d.vars)) return null;
  const rules: CascadeRule[] = [];
  for (const r of d.rules) {
    if (!isObj(r) || typeof r.src !== 'string' || !CASCADE_SRC.has(r.src)) return null;
    const styleId = r.styleId === null ? null : isInt(r.styleId) ? r.styleId : undefined;
    if (styleId === undefined || (r.src === 'style') !== (styleId !== null)) return null;
    if (!Array.isArray(r.path) || r.path.length > 16 || !r.path.every((p) => isStr(p, 2000))) return null;
    if (!isStr(r.sel, 2000) || !(r.fp === null || (isStr(r.fp, 40) && FP.test(r.fp)))) return null;
    if (!isIntIn(r.n, 0, 100_000) || !isIntIn(r.k, 0, 100_000) || (r.fp !== null && r.k >= r.n)) return null;
    if (!isIntIn(r.count, 0, 10_000_000) || !(r.ro === null || isStr(r.ro, 200)) || typeof r.m !== 'boolean') return null;
    rules.push({ src: r.src as CascadeRule['src'], styleId, path: [...(r.path as string[])], sel: r.sel, fp: r.fp as string | null, k: r.k, n: r.n, count: r.count, ro: r.ro as string | null, m: r.m });
  }
  const props = new Map<string, CascadeProp>();
  const pk = Object.keys(d.props);
  if (pk.length > 100) return null;
  for (const k of pk) {
    const p = d.props[k];
    if (k.length > 100 || !PROP_NAME.test(k) || !isObj(p) || !isStr(p.computed, 4000) || !Array.isArray(p.decls) || p.decls.length > 50) return null;
    const decls: CascadeDecl[] = [];
    for (const x of p.decls) {
      if (!isObj(x) || !isIntIn(x.r, -1, rules.length - 1) || !isStr(x.v, 4000) || typeof x.imp !== 'boolean' || !isStr(x.via, 60)) return null;
      decls.push({ r: x.r, v: x.v, imp: x.imp, via: x.via });
    }
    props.set(k, { computed: p.computed, decls });
  }
  const vars = new Map<string, CascadeVar>();
  const vk = Object.keys(d.vars);
  if (vk.length > 30) return null;
  for (const k of vk) {
    const v = d.vars[k];
    if (!VAR_NAME.test(k) || !isObj(v) || !isIntIn(v.r, -2, rules.length - 1) || !isStr(v.v, 4000) || typeof v.imp !== 'boolean') return null;
    const on = v.on === null ? null : isInt(v.on) ? v.on : undefined;
    if (on === undefined) return null;
    vars.set(k, { r: v.r, v: v.v, imp: v.imp, on });
  }
  if (!isIntIn(d.unreadable, 0, 100_000)) return null;
  return { type: 'cascade', reqId: d.reqId, ok: true, rules, props, vars, unreadable: d.unreadable };
}

export function parseFromCanvas(d: unknown): FromCanvas | null {
  if (!isObj(d) || typeof d.type !== 'string') return null;
  switch (d.type) {
    case 'cascade':
      return parseCascade(d);
    case 'rule-applied':
      return isInt(d.reqId) ? { type: 'rule-applied', reqId: d.reqId, ok: d.ok === true } : null;
    case 'ready':
      return { type: 'ready', runtimeCount: isInt(d.runtimeCount) ? d.runtimeCount : 0, title: isStr(d.title, 1000) ? d.title : '' };
    case 'select': {
      if (d.info === null) return { type: 'select', info: null };
      if (!isObj(d.info)) return null;
      const i = d.info;
      return {
        type: 'select',
        info: {
          id: i.id === null ? null : isInt(i.id) ? i.id : null,
          tag: isStr(i.tag, 80) ? i.tag : '',
          copies: isInt(i.copies) && i.copies >= 1 ? i.copies : 1,
          runtime: i.runtime === true,
          rect: rect(i.rect),
          movable: i.movable === true,
          resizable: i.resizable === true,
          moveBlockedReason: isStr(i.moveBlockedReason, 300) ? (i.moveBlockedReason as string) : null,
          textEditable: i.textEditable === true,
          textRootId: i.textRootId === null ? null : isInt(i.textRootId) ? i.textRootId : null,
          isImage: i.isImage === true,
          position: isStr(i.position, 40) ? i.position : '',
          display: isStr(i.display, 40) ? i.display : '',
        },
      };
    }
    case 'hover':
      return { type: 'hover', id: d.id === null ? null : isInt(d.id) ? d.id : null };
    case 'text-begin':
    case 'text-commit': {
      if (!isInt(d.id)) return null;
      const items = parseWireItems(d.items);
      if (!items) return null;
      if (d.type === 'text-commit') return d.flat === true ? { type: 'text-commit', id: d.id, items, flat: true } : { type: 'text-commit', id: d.id, items };
      const begin: Extract<FromCanvas, { type: 'text-begin' }> = { type: 'text-begin', id: d.id, items };
      if (d.flat !== undefined) {
        const flat = parseWireItems(d.flat);
        if (!flat) return null;
        begin.flat = flat;
      }
      if (d.hit !== undefined) {
        if (!isInt(d.hit)) return null;
        begin.hit = d.hit;
      }
      if (d.rt !== undefined) {
        if (!isStr(d.rt, 5000)) return null;
        begin.rt = d.rt;
      }
      // for the script value dialog, should `rt` turn out to be script text (see `runtime-text`)
      if (isInt(d.rtHost)) begin.rtHost = d.rtHost;
      if (Array.isArray(d.around)) begin.around = d.around.filter((t): t is string => isStr(t, 300)).slice(0, 30);
      return begin;
    }
    case 'runtime-text': {
      if (!isStr(d.text, 5000)) return null;
      // texts shown next to the clicked one; they only help to tell equal candidates apart
      const around = Array.isArray(d.around) ? d.around.filter((t): t is string => isStr(t, 300)).slice(0, 30) : [];
      return { type: 'runtime-text', text: d.text, host: isInt(d.host) ? d.host : null, around };
    }
    case 'dbl-target':
      return isInt(d.id) ? { type: 'dbl-target', id: d.id } : null;
    case 'around':
      return isInt(d.reqId) ? { type: 'around', reqId: d.reqId, texts: Array.isArray(d.texts) ? d.texts.filter((t): t is string => isStr(t, 300)).slice(0, 30) : [] } : null;
    case 'runtime-count':
      return isInt(d.count) ? { type: 'runtime-count', count: d.count } : null;
    case 'math-edit':
      if (!isStr(d.tex, 5000) || !isInt(d.nth) || !isInt(d.count)) return null;
      return { type: 'math-edit', tex: d.tex, display: d.display === true, id: d.id === null ? null : isInt(d.id) ? d.id : null, nth: d.nth, count: d.count };
    case 'math-insert-at': {
      if (!isInt(d.id)) return null;
      const items = parseWireItems(d.items);
      return items ? { type: 'math-insert-at', id: d.id, items } : null;
    }
    case 'runtime-move':
      if (!isStr(d.tag, 20) || !isStr(d.text, 5000)) return null;
      for (const k of ['x', 'y', 'dx', 'dy'] as const) if (typeof d[k] !== 'number' || !isFinite(d[k] as number)) return null;
      return { type: 'runtime-move', tag: d.tag, x: d.x as number, y: d.y as number, text: d.text, dx: d.dx as number, dy: d.dy as number };
    case 'svg-text':
      return isInt(d.id) && isStr(d.text, 5000) ? { type: 'svg-text', id: d.id, text: d.text } : null;
    case 'editing':
      return { type: 'editing', id: d.id === null ? null : isInt(d.id) ? d.id : null, on: d.on === true };
    case 'style': {
      if (!isInt(d.id) || !isObj(d.props)) return null;
      const props: Record<string, string> = {};
      const ALLOWED = /^(left|top|right|bottom|width|height|translate)$/;
      for (const [k, v] of Object.entries(d.props)) {
        if (!ALLOWED.test(k) || !isStr(v, 200)) return null;
        props[k] = v;
      }
      return { type: 'style', id: d.id, props, label: isStr(d.label, 60) ? d.label : 'Style', coalesce: isStr(d.coalesce, 80) ? d.coalesce : '' };
    }
    case 'key':
      if (!isStr(d.key, 20)) return null;
      return { type: 'key', key: d.key, ctrl: d.ctrl === true, shift: d.shift === true, alt: d.alt === true };
    case 'notice':
      return { type: 'notice', level: d.level === 'warn' ? 'warn' : 'info', msg: isStr(d.msg, 500) ? d.msg : '' };
    case 'log':
      return { type: 'log', level: 'warn', msg: isStr(d.msg, 500) ? d.msg : '' };
    case 'replace-image':
      return isInt(d.id) ? { type: 'replace-image', id: d.id } : null;
    case 'interact-click': {
      if (!isInt(d.id)) return null;
      const path = Array.isArray(d.path) && d.path.length <= 64 && d.path.every((n) => isInt(n)) ? (d.path as number[]) : [];
      return { type: 'interact-click', id: d.id, nth: isInt(d.nth) ? d.nth : 0, path };
    }
    case 'interact-key':
      return isStr(d.key, 20) && REPLAY_KEYS.includes(d.key) ? { type: 'interact-key', key: d.key } : null;
    case 'page-state':
      return isInt(d.sid) && isStr(d.before, 100) && isStr(d.after, 100) ? { type: 'page-state', sid: d.sid, before: d.before, after: d.after } : null;
    case 'deck':
      return { type: 'deck', count: isInt(d.count) ? d.count : 0, mode: isStr(d.mode, 20) ? d.mode : 'none', current: typeof d.current === 'number' ? d.current : -1 };
    case 'computed': {
      if (!isInt(d.reqId)) return null;
      let props: Record<string, string> | null = null;
      if (isObj(d.props)) {
        props = {};
        for (const [k, v] of Object.entries(d.props)) if (isStr(k, 80) && isStr(v, 2000)) props[k] = v;
      }
      return { type: 'computed', reqId: d.reqId, props, rect: rect(d.rect) };
    }
    case 'state': {
      if (!isInt(d.reqId) || !Array.isArray(d.scroll)) return null;
      return { type: 'state', reqId: d.reqId, scroll: [num(d.scroll[0]), num(d.scroll[1])], slide: typeof d.slide === 'number' ? d.slide : 0, editing: d.editing === true };
    }
    case 'ack':
      return isInt(d.reqId) ? { type: 'ack', reqId: d.reqId } : null;
    case 'pong':
      return { type: 'pong', n: isInt(d.n) ? d.n : 0 };
    default:
      return null;
  }
}

/**
 * Expand wire items into diffable tokens. `formula` gives the source characters of a formula the page drew
 * (null when the file does not hold it as TeX, which then never matches).
 */
export function wireToTokens(items: WireItem[], formula?: (tex: string, display: boolean) => string[] | null): Tok[] {
  const out: Tok[] = [];
  for (const it of items) {
    switch (it.t) {
      case 's':
        for (const ch of it.v) out.push({ k: 'c', ch });
        break;
      case 'f': {
        const chars = formula?.(it.tex, it.display) ?? null;
        if (chars) for (const ch of chars) out.push({ k: 'c', ch });
        else out.push({ k: 'r' });
        break;
      }
      case 'm':
        out.push({ k: 'm', data: it.v });
        break;
      case 'r':
        out.push({ k: 'r' });
        break;
      case 'o':
        out.push({ k: 'o', id: it.id, tag: it.tag, attrs: it.attrs });
        break;
      case 'a':
        out.push({ k: 'a', id: it.id, tag: it.tag, attrs: it.attrs });
        break;
      case 'x':
        out.push({ k: 'x', id: it.id, tag: it.tag });
        break;
    }
  }
  return out;
}

/**
 * Policy normalisation of what the browser's editing produced, relative to the source tokens:
 * - a single trailing placeholder <br> that did not exist in the source is dropped.
 */
export function normalizeEdited(source: Tok[], next: Tok[]): { toks: Tok[]; changed: boolean } {
  let toks = next;
  let changed = false;
  const isNewBr = (t: Tok | undefined) => !!t && t.k === 'a' && t.tag === 'br' && t.id === null;
  const isBr = (t: Tok | undefined) => !!t && t.k === 'a' && t.tag === 'br';
  if (toks.length && isNewBr(toks[toks.length - 1]) && !isBr(toks[toks.length - 2]) && !isBr(source[source.length - 1])) {
    toks = toks.slice(0, -1);
    changed = true;
  }
  return { toks, changed };
}
