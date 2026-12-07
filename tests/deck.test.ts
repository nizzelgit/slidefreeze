import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORPUS_DIR } from './_helpers';
import { parseSource } from '../src/core/sourcemap';
import { decodeBytes } from '../src/core/codec';
import { detectDeck, slideOfChange, slideTitle } from '../src/core/deck';
import { applyPatches } from '../src/core/patch';
import { parseFromCanvas } from '../src/core/protocol';

const mapOf = (html: string) => parseSource(html);
const corpus = (name: string) => parseSource(decodeBytes(new Uint8Array(readFileSync(join(CORPUS_DIR, name)))).text);

describe('deck detection', () => {
  it('impress.js: the steps inside #impress are the slides, also without a "slide" class', () => {
    const map = mapOf('<body><div class="fallback"><p>old browser</p></div><div id="impress"><div id="a" class="step"><h1>A</h1></div><div id="b" class="step slide"><h1>B</h1><div class="step-note">x</div></div><div id="c" class="step"><h1>C</h1></div></div></body>');
    const deck = detectDeck(map)!;
    expect(deck.kind).toBe('impress');
    expect(deck.slides.map((id) => map.els[id].attrs.get('id')?.value)).toEqual(['a', 'b', 'c']);
  });

  it('a .step outside #impress is not a slide', () => {
    const map = mapOf('<body><ol><li class="step">1</li><li class="step">2</li></ol></body>');
    expect(detectDeck(map)).toBeNull();
  });

  it('Marp export: one <section> per <svg data-marpit-svg>, the content layer of a split background', () => {
    const svg = (inner: string) => `<svg data-marpit-svg="" viewBox="0 0 1280 720"><foreignObject width="1280" height="720">${inner}</foreignObject></svg>`;
    const map = mapOf('<body><div id=":$p">' +
      svg('<section id="1"><h1>One</h1></section>') +
      svg('<section id="2bg" data-marpit-advanced-background="background"></section></foreignObject><foreignObject width="1280" height="720"><section id="2" data-marpit-advanced-background="content"><h1>Two</h1></section>') +
      svg('<section id="3"><h1>Three</h1></section>') + '</div></body>');
    const deck = detectDeck(map)!;
    expect(deck.kind).toBe('marp');
    expect(deck.slides.map((id) => map.els[id].attrs.get('id')?.value)).toEqual(['1', '2', '3']);
    expect(slideTitle(map, deck.slides[1])).toBe('Two');
  });

  it('the offline fixtures are detected as the decks they stand for', () => {
    expect(detectDeck(corpus('41-reveal-api-stub.html'))).toMatchObject({ kind: 'reveal', slides: { length: 5 } });
    expect(detectDeck(corpus('42-impress-api-stub.html'))).toMatchObject({ kind: 'impress', slides: { length: 3 } });
    expect(detectDeck(corpus('43-swiper-api-stub.html'))).toMatchObject({ kind: 'class', slides: { length: 4 } });
    expect(detectDeck(corpus('44-marp-bespoke-stub.html'))).toMatchObject({ kind: 'marp', slides: { length: 3 } });
    expect(detectDeck(corpus('45-script-rendered-deck.html'))).toBeNull();
    expect(detectDeck(corpus('01-reveal-deck.html'))!.kind).toBe('reveal');
  });
});

describe('replay steps from the canvas', () => {
  it('a click carries the source id, which copy and the path to a script-made child', () => {
    expect(parseFromCanvas({ type: 'interact-click', id: 18, nth: 2, path: [4, 0] })).toEqual({ type: 'interact-click', id: 18, nth: 2, path: [4, 0] });
    expect(parseFromCanvas({ type: 'interact-click', id: 18 })).toEqual({ type: 'interact-click', id: 18, nth: 0, path: [] });
    expect(parseFromCanvas({ type: 'interact-click', id: 18, path: [1, 'x'] })).toEqual({ type: 'interact-click', id: 18, nth: 0, path: [] });
    expect(parseFromCanvas({ type: 'interact-click', id: -1 })).toBeNull();
  });
  it('only navigation keys are accepted', () => {
    expect(parseFromCanvas({ type: 'interact-key', key: 'ArrowRight' })).toEqual({ type: 'interact-key', key: 'ArrowRight' });
    expect(parseFromCanvas({ type: 'interact-key', key: 'a' })).toBeNull();
    expect(parseFromCanvas({ type: 'interact-key', key: 42 })).toBeNull();
  });
  it('the state of the page around a replayed key: two short fingerprints and the id of the request', () => {
    expect(parseFromCanvas({ type: 'page-state', sid: 3, before: 'a1', after: 'b2' })).toEqual({ type: 'page-state', sid: 3, before: 'a1', after: 'b2' });
    expect(parseFromCanvas({ type: 'page-state', sid: 3, before: '', after: '' })).toEqual({ type: 'page-state', sid: 3, before: '', after: '' });
    expect(parseFromCanvas({ type: 'page-state', sid: 'x', before: 'a', after: 'b' })).toBeNull();
    expect(parseFromCanvas({ type: 'page-state', sid: 1, before: 'a', after: 7 })).toBeNull();
    expect(parseFromCanvas({ type: 'page-state', sid: 1, before: 'a'.repeat(101), after: 'b' })).toBeNull();
  });
});

describe('the slide an undone change lies on', () => {
  const html = '<div class="reveal"><div class="slides">\n<section><h2>One</h2></section>\n<section><h2>Two</h2></section>\n<section><h2>Three</h2></section>\n</div></div>';
  const at = (text: string, patches: { start: number; end: number; text: string }[], current: number) => {
    const map = parseSource(applyPatches(text, patches));
    return slideOfChange(map, detectDeck(map), patches, current);
  };
  it('undo of "duplicate slide 2" (the copy, shown as slide 3, is removed) goes back to slide 2', () => {
    const copy = '\n<section><h2>Two</h2></section>';
    const p = html.indexOf(copy) + copy.length;
    const withCopy = html.slice(0, p) + copy + html.slice(p);
    // the undo patch removes the copy: its place is the boundary between slide 2 and the old slide 3
    expect(at(withCopy, [{ start: p, end: p + copy.length, text: '' }], 2)).toBe(1);
    // redo puts the copy back: that is slide 3
    expect(at(html, [{ start: p, end: p, text: copy }], 1)).toBe(2);
  });
  it('a change inside the slide that is shown, or outside every slide, moves nothing', () => {
    const p = html.indexOf('Two');
    expect(at(html, [{ start: p, end: p + 3, text: 'Zwei' }], 1)).toBeNull();
    expect(at(html, [{ start: p, end: p + 3, text: 'Zwei' }], 0)).toBe(1);
    expect(at(html, [{ start: 0, end: 0, text: '<!-- x -->' }], 2)).toBeNull();
    expect(slideOfChange(parseSource(html), detectDeck(parseSource(html)), undefined, 0)).toBeNull();
    expect(slideOfChange(parseSource('<p>x</p>'), null, [{ start: 0, end: 0, text: 'a' }], 0)).toBeNull();
  });
});
