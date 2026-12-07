import type { ElInfo, SourceMap } from './sourcemap';

/**
 * What a script makes of an element of the file: template directives that repeat it, and attributes that only
 * a script gives a meaning to. Pure source analysis; the canvas is not asked.
 */

export interface RepeatInfo {
  /**
   * 'template-root': the one element a `<template x-for>` / `<template x-if>` (Alpine) may contain, or the only
   * element inside a Vue `<template v-for>` (also through `<transition>` / `<keep-alive>`); the page shows a copy of
   * it per list entry. 'loop': the element carries the loop directive itself (Vue `v-for`).
   */
  kind: 'template-root' | 'loop';
  directive: string;
}

const TEMPLATE_DIRECTIVES = ['x-for', 'x-if'];
const LOOP_DIRECTIVES = ['v-for'];
/** renderless Vue components: what they contain is rendered in their place (see `wrapperAliases` in canvas/inject.ts) */
const WRAPPER_TAGS = new Set(['transition', 'keep-alive', 'suspense']);

function elementChildren(map: SourceMap, e: ElInfo): ElInfo[] {
  const out: ElInfo[] = [];
  for (const n of e.nodes) if (n.kind === 'el' && !map.els[n.id].implicit) out.push(map.els[n.id]);
  return out;
}

export function repeatInfo(map: SourceMap, e: ElInfo): RepeatInfo | null {
  const loop = LOOP_DIRECTIVES.find((d) => e.attrs.has(d));
  if (loop) return { kind: 'loop', directive: loop };
  // a <transition> / <keep-alive> around the element is not an element of the page: what repeats the wrapper repeats its content
  let sole = true;
  let c = e;
  let p = e.parent >= 0 ? map.els[e.parent] : null;
  while (p && !p.implicit && WRAPPER_TAGS.has(p.tagLower)) {
    if (elementChildren(map, p).length !== 1) sole = false;
    const wl = LOOP_DIRECTIVES.find((d) => p!.attrs.has(d));
    if (wl) return sole ? { kind: 'template-root', directive: wl } : { kind: 'loop', directive: wl };
    c = p;
    p = p.parent >= 0 ? map.els[p.parent] : null;
  }
  if (p && !p.implicit && p.tagLower === 'template') {
    const d = TEMPLATE_DIRECTIVES.find((x) => p!.attrs.has(x));
    if (d) return { kind: 'template-root', directive: d };
    // Vue: <template v-for> may hold several elements; the only one (also through a wrapper) is the pattern of the whole list
    const vl = LOOP_DIRECTIVES.find((x) => p!.attrs.has(x));
    if (vl && sole && elementChildren(map, p).length === 1) return { kind: 'template-root', directive: vl };
    if (vl && c !== e) return { kind: 'loop', directive: vl };
  }
  return null;
}

const DATA_SCRIPT_TYPE = /^(application\/(ld\+)?json|importmap|speculationrules|text\/(template|x-template|html|plain|x-handlebars-template))$/i;

/** The document runs at least one script (inline or external). */
export function hasScripts(map: SourceMap): boolean {
  return map.els.some((e) => {
    if (e.implicit || e.inTemplate || e.tagLower !== 'script') return false;
    const type = e.attrs.get('type')?.value.trim() ?? '';
    if (type && DATA_SCRIPT_TYPE.test(type)) return false;
    return e.attrs.has('src') || map.text.slice(e.inner.start, e.inner.end).trim() !== '';
  });
}

/**
 * Attributes the browser does nothing with by itself: `data-*` and the directives of template frameworks
 * (`x-…`, `v-…`, `:prop`, `@event`, `ng-…`). A page's script usually reads them once when it starts
 * (reveal's data-background-*, impress's data-x, a counter's data-target), so changing one on the live page shows
 * nothing until the page runs again.
 */
export function isScriptReadAttr(name: string): boolean {
  return /^(data-|x-|v-|ng-|[:@#])/i.test(name);
}

/** An edit of this attribute has to rebuild the canvas to be seen (as opposed to setting it on the live element). */
export function attrEditNeedsReload(map: SourceMap, name: string): boolean {
  return isScriptReadAttr(name) && hasScripts(map);
}
