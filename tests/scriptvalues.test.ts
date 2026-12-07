import { describe, expect, it } from 'vitest';
import { parseSource } from '../src/core/sourcemap';
import { applyPatches } from '../src/core/patch';
import { findScriptNumbers, numbersIn, ownAttrPlaces, scanJsNumbers, valuePatches } from '../src/core/scriptvalues';
import { findScriptStrings, stringPatches } from '../src/core/scriptstrings';

const lits = (s: string) => scanJsNumbers(s, 0, s.length).map((n) => s.slice(n.start, n.end));

describe('scanJsNumbers', () => {
  it('finds literals, skips identifiers, strings, comments, templates and hex', () => {
    expect(lits("var arc57 = 57; x = 326.7*(1-.57); // 99\n/* 98 */ s = '57%'; t = `57 ${3}`; h = 0x57; o.a1 = 1e3;")).toEqual(['57', '326.7', '1', '.57', '1e3']);
  });
});

describe('findScriptNumbers / valuePatches', () => {
  const html = `<!doctype html><html><body>
<span id="pct57">0</span><div data-count="57"></div><i style="color:#57C9A2"></i>
<script>
const arc = document.querySelector('#arc57');
setTimeout(()=>{ arc.style.strokeDashoffset = 326.7*(1-.57); },150);
pct.textContent = Math.round(57*e) + '%';
</script></body></html>`;

  it('finds the value, the fraction and the data attribute, but not colours or ids', () => {
    const found = findScriptNumbers(parseSource(html), 57);
    expect(found.map((f) => [f.where, f.kind, f.text])).toEqual([
      ['attr', 'exact', '57'],
      ['script', 'fraction', '.57'],
      ['script', 'exact', '57'],
    ]);
    expect(found[2].line).toBe(6);
  });

  it('changes only the literals, scaling the fraction', () => {
    const map = parseSource(html);
    const out = applyPatches(html, valuePatches(findScriptNumbers(map, 57), 62.5));
    expect(out).toContain('data-count="62.5"');
    expect(out).toContain('326.7*(1-.625)');
    expect(out).toContain('Math.round(62.5*e)');
    expect(out).toContain('#57C9A2');
    expect(out.length - html.length).toBe(2 + 1 + 2);
  });

  it('ignores external scripts and non-JS script types', () => {
    const h = '<script src="a.js">57</script><script type="application/json">{"a":57}</script><script>let a = 57;</script>';
    expect(findScriptNumbers(parseSource(h), 57)).toHaveLength(1);
  });

  it('numbersIn reads displayed text', () => {
    expect(numbersIn('57%')).toEqual([57]);
    expect(numbersIn('25.000 und 151.000')).toEqual([25000, 151000]);
    expect(numbersIn('1,3 %')).toEqual([1.3]);
    expect(numbersIn('1.234,5')).toEqual([1234.5]);
    expect(numbersIn('3,5 von 10, 10')).toEqual([3.5, 10]);
  });
});

describe('ownAttrPlaces: of equal values, the ones of the clicked counter', () => {
  const html = `<body><section>
<div class="kpi"><span class="num" id="a" data-target="75">0</span><div class="bar"><i id="abar" data-width="75"></i></div></div>
<div class="kpi"><span class="num" id="b" data-target="75">0</span><div class="bar"><i data-width="40"></i></div></div>
<div class="ring" id="ring" data-percent="92"><svg></svg><b class="num" id="c" data-target="92">0</b></div>
<p id="free">75</p>
</section></body>`;
  const map = parseSource(html);
  const id = (v: string) => map.els.find((e) => e.attrs.get('id')?.value === v)!.id;
  const places = (n: number) => findScriptNumbers(map, n).map((o) => (o.where === 'attr' ? o.start : -1));
  const texts = (n: number, near: string) => ownAttrPlaces(map, places(n), id(near)).map((i) => {
    const o = findScriptNumbers(map, n)[i];
    return html.slice(html.lastIndexOf(' ', o.start) + 1, o.end + 1) + '@' + html.slice(0, o.start).split('\n').length;
  });

  it('ticks the counter and the bar that belongs to it, not the equal counter next to it', () => {
    expect(places(75)).toHaveLength(3);
    expect(texts(75, 'a')).toEqual(['data-target="75"@2', 'data-width="75"@2']);
    expect(texts(75, 'abar')).toEqual(['data-target="75"@2', 'data-width="75"@2']);
    expect(texts(75, 'b')).toEqual(['data-target="75"@3']);
  });
  it('finds the partner on the box around the number', () => {
    expect(texts(92, 'c')).toEqual(['data-percent="92"@4', 'data-target="92"@4']);
    expect(texts(92, 'ring')).toEqual(['data-percent="92"@4', 'data-target="92"@4']);
  });
  it('is empty for an element that has no such attribute near it', () => {
    expect(ownAttrPlaces(map, places(75), id('free'))).toEqual([]);
    expect(ownAttrPlaces(map, [-1, -1], id('a'))).toEqual([]);
    expect(ownAttrPlaces(map, places(75), 99999)).toEqual([]);
  });
});

describe('script strings', () => {
  const html = `<div id="typed"></div><script>
const txt = '„Erstelle das Bild einer Katze mit 4 Beinen.“';
const other = "it's";
</script>`;
  it('finds the literal that equals the shown text and rewrites it with escaping', () => {
    const map = parseSource(html);
    const hits = findScriptStrings(map, '„Erstelle das Bild einer Katze mit 4 Beinen.“');
    expect(hits).toHaveLength(1);
    const out = applyPatches(html, stringPatches(hits, "Zeichne 'eine' Katze"));
    expect(out).toContain(String.raw`const txt = 'Zeichne \'eine\' Katze';`);
    expect(out).toContain(`const other = "it's";`);
  });
  it('handles escapes in the existing literal', () => {
    const h = String.raw`<script>var a = 'it\'s \u00e4';</script>`;
    expect(findScriptStrings(parseSource(h), "it's ä")).toHaveLength(1);
  });
});
