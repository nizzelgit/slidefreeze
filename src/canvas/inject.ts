import injectedSource from './injected.js?raw';
import shimSource from './sandbox-shim.js?raw';
import { applyPatches, type Patch } from '../core/patch';
import type { SourceMap } from '../core/sourcemap';
import { SPEC_FOR_INJECTED } from '../core/html-spec';
import { baseElement, urlPatches, type PreviewAssets } from './assetrefs';
import type { ReplayStep } from '../core/protocol';

export type { PreviewAssets } from './assetrefs';

/** grid cell size in CSS px, and whether moves snap to the grid / to edges and centres of other elements */
export interface SnapConfig {
  grid: boolean;
  size: number;
  objects: boolean;
}

export interface BootConfig {
  token: string;
  neutralize: boolean;
  /** run the document for real on a pausable clock (Play/Pause) instead of freezing it */
  live: boolean;
  slides: number[];
  deckMode: 'auto' | 'single' | 'all';
  restore: { slide: number; scroll: [number, number]; selectId: number | null; clicks?: ReplayStep[]; interact?: boolean; snap?: SnapConfig };
}

/** id of a wrapper component -> its tag and its element children (id, tag, static classes); see `wrapperAliases`. */
export type AliasTable = Record<number, { tag: string; kids: [number, string, string[]][] }>;

/** Renderless components of in-DOM templates that pass their attributes on to the element they render. */
const WRAPPER_TAGS = new Set(['transition', 'keep-alive', 'suspense']);

/**
 * Vue's <transition>/<keep-alive>/<suspense> hand their attributes (also our data-wysiwyg-id) to the element they
 * render, which then looks like the wrapper itself. The canvas uses this table to give that element the id of the
 * child it was made from, so edits go to that child and not to the wrapper around all of them.
 */
export function wrapperAliases(map: SourceMap): AliasTable {
  const out: AliasTable = {};
  for (const e of map.els) {
    if (e.implicit || e.foreign || !WRAPPER_TAGS.has(e.tagLower)) continue;
    const kids: [number, string, string[]][] = [];
    for (const n of e.nodes) {
      if (n.kind !== 'el') continue;
      const c = map.els[n.id];
      if (c.implicit) continue;
      const cls = c.attrs.get('class');
      kids.push([c.id, c.tagLower, cls && cls.hasValue ? cls.value.split(/\s+/).filter(Boolean) : []]);
    }
    out[e.id] = { tag: e.tagLower, kids };
  }
  return out;
}

/** `<` escaped so the JSON can never close the script element. */
function safeJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** History/storage behaviour of an ordinary tab for the opaque-origin canvas (see sandbox-shim.js). */
export function sandboxShim(removeOwnElement: boolean): string {
  return shimSource.replace('__WYSIWYG_SHIM_REMOVE__', () => String(removeOwnElement));
}

export function injectedScript(boot: BootConfig & { alias?: AliasTable }): string {
  return sandboxShim(false) + '\n' + injectedSource.replace('__WYSIWYG_BOOT__', () => safeJson({ ...boot, spec: SPEC_FOR_INJECTED }));
}

function scriptInsertPos(map: SourceMap): number {
  const head = map.els.find((e) => !e.implicit && e.tagLower === 'head' && e.parent === map.rootId);
  if (head) return head.startTag.end;
  const html = map.els.find((e) => !e.implicit && e.tagLower === 'html' && e.parent === -1);
  if (html) return html.startTag.end;
  const m = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(map.text);
  return m ? m[0].length : 0;
}

/**
 * Preview-only patches that make relative assets load (see assetrefs.ts): a `<base>` at the head
 * (returned as text so the caller can put it in front of its own insertion there) and URL replacements.
 */
function assetPatches(map: SourceMap, assets: PreviewAssets | null | undefined): { base: string; patches: Patch[] } {
  if (!assets) return { base: '', patches: [] };
  const base = assets.baseHref ? baseElement(map, assets.baseHref) ?? '' : '';
  const patches = assets.urls && assets.urls.size ? urlPatches(map, assets.urls) : [];
  return { base, patches };
}

/**
 * Build the srcdoc for the edit canvas: the ORIGINAL text plus pure insertions
 * (data-wysiwyg-id attributes + editor script). The result is never saved.
 * `assets` adds the preview-only `<base>` / asset URL replacements (also never saved).
 */
export function buildEditSrcdoc(map: SourceMap, boot: BootConfig, assets?: PreviewAssets | null): string {
  const patches: Patch[] = [];
  const seen = new Set<number>();
  for (const e of map.els) {
    // template content is tagged too: scripts that cloneNode() it into the page carry the ids along, so the clones map back to their source
    if (e.implicit) continue;
    if (e.readOnly === 'start tag does not match source') continue;
    if (seen.has(e.startTag.start)) continue;
    seen.add(e.startTag.start);
    const pos = e.startTag.start + 1 + e.tag.length;
    patches.push({ start: pos, end: pos, text: ` data-wysiwyg-id="${e.id}"` });
    // neutralise things that would navigate/replace the canvas or block the injected script
    if (e.tagLower === 'meta') {
      const he = e.attrs.get('http-equiv');
      if (he && /^(refresh|content-security-policy)$/i.test(he.value.trim())) {
        patches.push({ start: he.start, end: he.start, text: 'data-wysiwyg-disabled-' });
      }
    }
  }
  const alias = wrapperAliases(map);
  const script = `<script data-wysiwyg-ui>${injectedScript(Object.keys(alias).length ? { ...boot, alias } : boot)}</script>`;
  const a = assetPatches(map, assets);
  patches.push(...a.patches);
  patches.push({ start: scriptInsertPos(map), end: scriptInsertPos(map), text: a.base + script });
  return applyPatches(map.text, patches);
}

/**
 * Preview mode: the document exactly as written, plus the sandbox compatibility script (which removes its own
 * element at once) and the preview-only asset `<base>` / URLs, if any.
 */
export function buildPreviewSrcdoc(map: SourceMap, assets?: PreviewAssets | null): string {
  const a = assetPatches(map, assets);
  const pos = scriptInsertPos(map);
  const shim = `<script data-wysiwyg-ui>${sandboxShim(true)}</script>`;
  return applyPatches(map.text, [...a.patches, { start: pos, end: pos, text: a.base + shim }]);
}
