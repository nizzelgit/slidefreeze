import { describe, expect, it } from 'vitest';
import { parseSource } from '../src/core/sourcemap';
import { sourceTokens, type Tok } from '../src/core/tokens';
import { alignLoose, attrShowing, counterAttrOf, rebaseEdit } from '../src/core/textmatch';
import { opSetText } from '../src/core/ops';
import { parseFromCanvas } from '../src/core/protocol';
import { docOf } from './_ops-helpers';

const chars = (s: string): Tok[] => [...s].map((ch) => ({ k: 'c', ch }) as Tok);
const R: Tok = { k: 'r' };

function setup(html: string, id: string) {
  const map = parseSource(html);
  const el = map.els.find((e) => !e.implicit && e.attrs.get('id')?.value === id)!;
  return { map, el, src: sourceTokens(map, el).toks };
}
/** Edit made on the page (before -> after, both in the page's unwrapped form) written back to the file. */
function edit(html: string, id: string, before: Tok[], after: Tok[]): string {
  const doc = docOf(html);
  const el = doc.map.els.find((e) => !e.implicit && e.attrs.get('id')?.value === id)!;
  const src = sourceTokens(doc.map, el).toks;
  const al = alignLoose(src, before);
  expect(al, 'page text should align with the file').not.toBeNull();
  doc.apply(opSetText(doc.map, doc.ctx, el.id, rebaseEdit(src, before, after, al!))); // throws when the result does not verify
  return doc.text;
}

describe('alignLoose: is the page text still the file text?', () => {
  it('accepts a headline whose words a script wrapped, across the file\'s line breaks and indentation', () => {
    const { src } = setup('<h1 id="h">\n    Wachstum auf\n    ganzer Linie\n  </h1>', 'h');
    expect(alignLoose(src, chars('Wachstum auf ganzer Linie'))).not.toBeNull();
    expect(alignLoose(src, chars('Wachstum auf ganzer Linie '))).not.toBeNull();
    expect(alignLoose(src, chars('Wachstum auf ganzerLinie'))).toBeNull();   // the file separates the words
    expect(alignLoose(src, chars('Wachstum auf ganzer Linien'))).toBeNull();
    expect(alignLoose(src, chars('Wachstum auf ganzer'))).toBeNull();
  });

  it('rejects whitespace inside a word of the file', () => {
    const { src } = setup('<p id="p">Hamburg</p>', 'p');
    expect(alignLoose(src, chars('Ham burg'))).toBeNull();
  });

  it('treats a script-made element as the source element it replaced, or as an addition', () => {
    const { src } = setup('<span id="s"><i data-lucide="user"></i> Selin Kaya</span>', 's');
    const al = alignLoose(src, [R, ...chars(' Selin Kaya')])!;
    expect(al).not.toBeNull();
    expect([al.s[0], al.e[0]]).toEqual([0, 2]); // <i> open + close
    // a cursor a script appended has no source
    const t = setup('<h2 id="t">Titel</h2>', 't');
    const al2 = alignLoose(t.src, [...chars('Titel'), R])!;
    expect([al2.s[5], al2.e[5]]).toEqual([5, 5]);
  });

  it('accepts a source element that became an opaque one under the same id', () => {
    const { src, map } = setup('<span id="s"><i data-lucide="user"></i> Selin</span>', 's');
    const iId = map.els.find((e) => e.tagLower === 'i')!.id;
    expect(alignLoose(src, [{ k: 'a', id: iId, tag: 'svg' }, ...chars(' Selin')])).not.toBeNull();
  });

  it('keeps source elements that are still there and refuses when one is gone', () => {
    const { src, map } = setup('<h1 id="h">Mehr <em>Zeit</em> im Alltag</h1>', 'h');
    const em = map.els.find((e) => e.tagLower === 'em')!.id;
    const kept: Tok[] = [...chars('Mehr '), { k: 'o', id: em, tag: 'em' }, ...chars('Zeit'), { k: 'x', id: em, tag: 'em' }, ...chars(' im Alltag')];
    expect(alignLoose(src, kept)).not.toBeNull();
    expect(alignLoose(src, chars('Mehr Zeit im Alltag'))).toBeNull(); // the script flattened the <em>: not safe to write back
  });

  it('skips comments only the file has', () => {
    const { src } = setup('<p id="p">Eins <!-- note --> zwei</p>', 'p');
    expect(alignLoose(src, chars('Eins zwei'))).not.toBeNull();
  });
});

describe('rebaseEdit: an edit on the re-arranged text becomes a minimal change of the file', () => {
  it('changes one word and keeps the file\'s formatting', () => {
    const html = '<h1 id="h" data-split>\n    Wachstum auf\n    ganzer Linie\n  </h1>';
    expect(edit(html, 'h', chars('Wachstum auf ganzer Linie'), chars('Wachstum auf breiter Linie')))
      .toBe('<h1 id="h" data-split>\n    Wachstum auf\n    breiter Linie\n  </h1>');
  });

  it('appends in front of the trailing indentation and inserts behind the leading one', () => {
    const html = '<p id="p">\n  Eins zwei\n</p>';
    expect(edit(html, 'p', chars('Eins zwei'), chars('Eins zwei drei'))).toBe('<p id="p">\n  Eins zwei drei\n</p>');
    expect(edit(html, 'p', chars('Eins zwei'), chars('Null Eins zwei'))).toBe('<p id="p">\n  Null Eins zwei\n</p>');
  });

  it('leaves a replaced icon alone and removes it when the user deleted it', () => {
    const html = '<span id="s"><i data-lucide="user" class="w-4"></i> Moderation: Selin Kaya</span>';
    const before = [R, ...chars(' Moderation: Selin Kaya')];
    expect(edit(html, 's', before, [R, ...chars(' Moderation: Selin Öztürk')]))
      .toBe('<span id="s"><i data-lucide="user" class="w-4"></i> Moderation: Selin Öztürk</span>');
    expect(edit(html, 's', before, chars('Moderation: Selin Kaya'))).toBe('<span id="s">Moderation: Selin Kaya</span>');
  });

  it('writes entities for typed special characters and keeps existing ones', () => {
    const html = '<code id="c">a &lt; b &amp;&amp; lr=0.01</code>';
    expect(edit(html, 'c', chars('a < b && lr=0.01'), chars('a < b && lr=0.05 & more')))
      .toBe('<code id="c">a &lt; b &amp;&amp; lr=0.05 &amp; more</code>');
  });

  it('refuses when a script-made piece shows up in what was typed', () => {
    const { src } = setup('<p id="p">Eins</p>', 'p');
    const before = chars('Eins');
    const al = alignLoose(src, before)!;
    expect(() => rebaseEdit(src, before, [...chars('Eins'), R], al)).toThrow(/script/);
  });

  it('an unchanged text gives the unchanged tokens', () => {
    const { src } = setup('<p id="p">\n Eins <b>zwei</b>\n</p>', 'p');
    const live = src.filter((t, i) => !(t.k === 'c' && /\s/.test(t.ch) && (i < 2 || i === src.length - 1)));
    const al = alignLoose(src, live)!;
    expect(al).not.toBeNull();
    expect(rebaseEdit(src, live, live, al)).toEqual(src);
  });
});

describe('counterAttrOf / attrShowing: text a script fills in from an attribute', () => {
  const page = (body: string, script: string) => `<body>${body}<script>${script}</script></body>`;

  it('finds a placeholder whose value is in a data attribute the script reads', () => {
    for (const [body, script, name] of [
      ['<span id="c" class="counter" data-target="84.3">0</span>', 'document.querySelectorAll(".counter").forEach(el => run(el, +el.dataset.target))', 'data-target'],
      ['<div id="c" data-count="11300">0</div>', 'anime({ targets: "[data-count]" })', 'data-count'],
      ['<b id="c" data-count-to="57">0 %</b>', 'const to = el.dataset["countTo"]', 'data-count-to'],
    ] as const) {
      const { map, el } = setup(page(body, script), 'c');
      expect(counterAttrOf(map, el), body).toMatchObject({ id: el.id, name });
    }
  });

  it('does not take ordinary numbers for counters', () => {
    // no script reads the attribute
    let s = setup(page('<span id="c" data-col="3">0</span>', 'init()'), 'c');
    expect(counterAttrOf(s.map, s.el)).toBeNull();
    // `e.target` is not `dataset.target`
    s = setup(page('<span id="c" data-target="5">0</span>', 'on("click", e => e.target.focus())'), 'c');
    expect(counterAttrOf(s.map, s.el)).toBeNull();
    // the file already shows the value
    s = setup(page('<span id="c" data-target="84.3">84,3</span>', 'x.dataset.target'), 'c');
    expect(counterAttrOf(s.map, s.el)).toBeNull();
    // text, not a number
    s = setup(page('<span id="c" data-target="84.3">Umsatz</span>', 'x.dataset.target'), 'c');
    expect(counterAttrOf(s.map, s.el)).toBeNull();
  });

  it('with only external scripts, a 0 next to a numeric data value counts as a counter', () => {
    let s = setup('<body><span id="c" data-target="48200">0</span><script src="deck.js"></script></body>', 'c');
    expect(counterAttrOf(s.map, s.el)).toMatchObject({ name: 'data-target', value: '48200' });
    s = setup('<body><span id="c" data-level="3">2</span><script src="deck.js"></script></body>', 'c');
    expect(counterAttrOf(s.map, s.el)).toBeNull();
  });

  it('can be limited to the elements that are edited together', () => {
    const { map, el } = setup(page('<div id="d">Text<div><span data-target="5">0</span></div></div>', 'x.dataset.target'), 'd');
    expect(counterAttrOf(map, el)).not.toBeNull();
    expect(counterAttrOf(map, el, new Set([el.id]))).toBeNull();
  });

  it('finds the attribute that holds the text the page shows', () => {
    const { map, el } = setup('<h1 id="h"><span data-typewriter="Rekordquartal bei Umsatz"></span></h1>', 'h');
    expect(attrShowing(map, el, ' Rekordquartal  bei Umsatz ')).toMatchObject({ name: 'data-typewriter' });
    expect(attrShowing(map, el, 'Rekordquartal')).toBeNull();
    expect(attrShowing(map, el, 'h')).toBeNull();
  });
});

describe('protocol: text-begin / text-commit extras from the (untrusted) canvas', () => {
  const items = [{ t: 's', v: 'a' }];
  it('accepts the optional fields and nothing malformed', () => {
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items })).toEqual({ type: 'text-begin', id: 3, items });
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items, flat: items, rt: 'x', hit: 7 })).toEqual({ type: 'text-begin', id: 3, items, flat: items, rt: 'x', hit: 7 });
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items, flat: 'no' })).toBeNull();
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items, flat: [{ t: 'zz' }] })).toBeNull();
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items, rt: 5 })).toBeNull();
    expect(parseFromCanvas({ type: 'text-begin', id: 3, items, hit: -1 })).toBeNull();
    expect(parseFromCanvas({ type: 'text-commit', id: 3, items, flat: true })).toEqual({ type: 'text-commit', id: 3, items, flat: true });
    expect(parseFromCanvas({ type: 'text-commit', id: 3, items, flat: 'yes', rt: 'x' })).toEqual({ type: 'text-commit', id: 3, items });
  });
});
