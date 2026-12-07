import type { ElInfo, SourceMap } from './sourcemap';
import type { Patch } from './patch';
import { classList, explicitChildren } from './sourcemap';

export interface Deck {
  kind: 'reveal' | 'impress' | 'marp' | 'class' | 'data-attr' | 'sections';
  /** element ids of the slides in presentation order */
  slides: number[];
}

function descendants(map: SourceMap, e: ElInfo, fn: (c: ElInfo) => boolean | void) {
  const stack: ElInfo[] = explicitChildren(map, e).reverse();
  while (stack.length) {
    const c = stack.pop()!;
    if (fn(c) === false) continue; // do not descend
    stack.push(...explicitChildren(map, c).reverse());
  }
}

function root(map: SourceMap): ElInfo | null {
  if (map.bodyId >= 0) return map.els[map.bodyId];
  if (map.rootId >= 0) return map.els[map.rootId];
  return map.els.find((e) => e.parent === -1) ?? null;
}

/** Detect a slide deck structure from the source (section/.slide/[data-slide]/reveal.js). */
export function detectDeck(map: SourceMap): Deck | null {
  const r = root(map);
  if (!r) return null;
  const all: ElInfo[] = [];
  descendants(map, r, (c) => {
    if (c.readOnly) return false;
    all.push(c);
  });
  // 1. reveal.js
  const slidesEl = all.find((e) => classList(e).includes('slides') && e.parent >= 0 && classList(map.els[e.parent]).includes('reveal'));
  if (slidesEl) {
    const out: number[] = [];
    const visit = (e: ElInfo) => {
      for (const c of explicitChildren(map, e)) {
        if (c.tagLower !== 'section') continue;
        const inner = explicitChildren(map, c).filter((x) => x.tagLower === 'section');
        if (inner.length) visit(c);
        else out.push(c.id);
      }
    };
    visit(slidesEl);
    if (out.length) return { kind: 'reveal', slides: out };
  }
  const outermost = (pred: (e: ElInfo) => boolean): ElInfo[] => {
    const res: ElInfo[] = [];
    const set = new Set<number>();
    for (const e of all) {
      if (!pred(e)) continue;
      let p = e.parent;
      let nested = false;
      while (p >= 0) {
        if (set.has(p)) { nested = true; break; }
        p = map.els[p].parent;
      }
      if (!nested) { res.push(e); set.add(e.id); }
    }
    return res;
  };
  // 2. impress.js: the steps inside #impress (they need no "slide" class)
  const impress = all.find((e) => e.attrs.get('id')?.value === 'impress');
  if (impress) {
    const steps = outermost((e) => classList(e).includes('step') && isInside(map, e, impress.id));
    if (steps.length >= 2) return { kind: 'impress', slides: steps.map((e) => e.id) };
  }
  // 3. Marp export: each slide is a <section> alone in <svg data-marpit-svg><foreignObject>
  const marp: number[] = [];
  for (const svg of all) {
    if (!svg.attrs.has('data-marpit-svg')) continue;
    const secs: ElInfo[] = [];
    for (const fo of explicitChildren(map, svg)) {
      if (fo.tagLower !== 'foreignobject') continue;
      for (const s of explicitChildren(map, fo)) if (s.tagLower === 'section') secs.push(s);
    }
    // split backgrounds put several layers into one slide: the content layer is the slide
    const content = secs.find((s) => s.attrs.get('data-marpit-advanced-background')?.value === 'content') ?? secs.find((s) => !s.attrs.has('data-marpit-advanced-background')) ?? secs[0];
    if (content) marp.push(content.id);
  }
  if (marp.length >= 2) return { kind: 'marp', slides: marp };
  // 4. class="slide"
  const bySlideClass = outermost((e) => {
    const cl = classList(e);
    return cl.includes('slide') || cl.includes('swiper-slide');
  });
  if (bySlideClass.length >= 2) return { kind: 'class', slides: bySlideClass.map((e) => e.id) };
  // 5. data-slide
  const byData = outermost((e) => e.attrs.has('data-slide') || e.attrs.has('data-slide-index'));
  if (byData.length >= 2) return { kind: 'data-attr', slides: byData.map((e) => e.id) };
  // 6. sibling sections
  let best: ElInfo[] = [];
  const containers = [r, ...all.filter((e) => explicitChildren(map, e).length >= 2)];
  for (const c of containers.slice(0, 2000)) {
    const secs = explicitChildren(map, c).filter((x) => x.tagLower === 'section');
    if (secs.length > best.length) best = secs;
  }
  if (best.length >= 2) return { kind: 'sections', slides: best.map((e) => e.id) };
  return null;
}

function isInside(map: SourceMap, e: ElInfo, ancestor: number): boolean {
  for (let p = e.parent; p >= 0; p = map.els[p].parent) if (p === ancestor) return true;
  return false;
}

/** Short human label for a slide (first heading or first text). */
export function slideTitle(map: SourceMap, id: number, max = 48): string {
  const e = map.els[id];
  let heading = '';
  let first = '';
  const stack: ElInfo[] = [e];
  // document order DFS
  const visit = (el: ElInfo) => {
    for (const n of el.nodes) {
      if (heading) return;
      if (n.kind === 'text') {
        const t = n.value.replace(/\s+/g, ' ').trim();
        if (!first && t && !el.rawText && el.tagLower !== 'style' && el.tagLower !== 'script') first = t;
        if (/^h[1-6]$/.test(el.tagLower) && t) heading = t;
      } else if (n.kind === 'el') {
        const c = map.els[n.id];
        if (c.tagLower === 'script' || c.tagLower === 'style' || c.tagLower === 'template') continue;
        visit(c);
      }
    }
  };
  void stack;
  // heading search must collect all text inside the heading
  const findHeading = (el: ElInfo): string => {
    for (const n of el.nodes) {
      if (n.kind !== 'el') continue;
      const c = map.els[n.id];
      if (/^h[1-6]$/.test(c.tagLower)) return textOf(map, c);
      const h = findHeading(c);
      if (h) return h;
    }
    return '';
  };
  heading = findHeading(e);
  if (!heading) visit(e);
  const t = (heading || first || `<${e.tagLower}>`).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function textOf(map: SourceMap, e: ElInfo): string {
  let s = '';
  for (const n of e.nodes) {
    if (n.kind === 'text') s += n.value;
    else if (n.kind === 'el') {
      const c = map.els[n.id];
      if (c.tagLower === 'br') s += ' ';
      else if (c.tagLower !== 'script' && c.tagLower !== 'style') s += textOf(map, c);
    }
  }
  return s.replace(/­/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * The slide a change of the document lies on, for showing it after undo/redo. `map` and `deck` are the document after
 * `patches` (in the coordinates of the text before them) were applied. Returns null when the change touches no slide
 * or lies on slide `current` anyway.
 */
export function slideOfChange(map: SourceMap, deck: Deck | null, patches: Patch[] | undefined, current: number): number | null {
  if (!deck || !deck.slides.length || !patches || !patches.length) return null;
  const first = patches.reduce((a, b) => (b.start < a.start ? b : a));
  // the first patch starts where it did before; what it put there is `text.length` long
  const from = first.start, to = first.start + first.text.length;
  let best = -1, bestLen = -1;
  deck.slides.forEach((id, i) => {
    const e = map.els[id];
    if (!e || to < e.start || from > e.end) return;
    const len = Math.min(to, e.end) - Math.max(from, e.start);
    // the larger overlap wins; at a boundary (text removed between two slides) the slide in front of it
    if (len > bestLen) { best = i; bestLen = len; }
  });
  if (best < 0) return null;
  const cur = map.els[deck.slides[current]];
  if (cur && from >= cur.start && to <= cur.end) return null;
  return best === current ? null : best;
}
