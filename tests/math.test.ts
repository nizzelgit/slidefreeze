import { describe, expect, it } from 'vitest';
import { parseSource } from '../src/core/sourcemap';
import { applyPatches } from '../src/core/patch';
import { findMathSources, formulaResolver, mathPatches, pageDelimiters, pickMathHits, texSpliceCandidates, tokenOffset } from '../src/core/math';
import { sourceTokens } from '../src/core/tokens';
import { wireToTokens } from '../src/core/protocol';

const edit = (html: string, tex: string, next: string, nth = 0, count = 1) => {
  const map = parseSource(html);
  const hits = pickMathHits(findMathSources(map, tex), nth, count);
  return applyPatches(html, mathPatches(map, hits, next));
};

describe('formula sources', () => {
  it('rewrites TeX written as text between delimiters, keeping the delimiters', () => {
    const html = '<p>Es gilt $$\\frac{a}{b} < 1$$ immer.</p>';
    expect(edit(html, '\\frac{a}{b} < 1', '\\frac{a}{b} > 2')).toBe('<p>Es gilt $$\\frac{a}{b} &gt; 2$$ immer.</p>');
  });

  it('finds TeX written with HTML entities', () => {
    const html = '<span class="math">x &lt; y &amp;&amp; y &gt; z</span>';
    expect(findMathSources(parseSource(html), 'x < y && y > z')).toHaveLength(1);
  });

  it('rewrites TeX inside a script string with its backslashes doubled', () => {
    const html = '<div id="f"></div><script>katex.render("\\\\sqrt{x}", f);</script>';
    const out = edit(html, '\\sqrt{x}', '\\sqrt[3]{x}');
    expect(out).toBe('<div id="f"></div><script>katex.render("\\\\sqrt[3]{x}", f);</script>');
  });

  it('does not match script-escaped TeX as plain text', () => {
    const html = '<script>var a = "\\\\alpha";</script>';
    const hits = findMathSources(parseSource(html), '\\alpha');
    expect(hits.map((h) => h.kind)).toEqual(['js']);
  });

  it('with several copies of one formula changes only the clicked one when the counts agree', () => {
    const html = '<p>$x^2$</p><p>$x^2$</p>';
    expect(edit(html, 'x^2', 'x^3', 1, 2)).toBe('<p>$x^2$</p><p>$x^3$</p>');
    expect(edit(html, 'x^2', 'x^3', 0, 3)).toBe('<p>$x^3$</p><p>$x^3$</p>'); // counts differ: all copies
  });

  it('follows the line ending of the file for multi-line TeX', () => {
    const html = '<p>$$a\r\n+ b$$</p>';
    expect(findMathSources(parseSource(html), 'a\n+ b')).toHaveLength(1);
    expect(edit(html, 'a\n+ b', 'a\n+ c')).toBe('<p>$$a\r\n+ c$$</p>');
  });

  it('finds nothing for TeX a script assembles', () => {
    expect(findMathSources(parseSource('<script>r("\\\\frac{" + a + "}{2}")</script>'), '\\frac{3}{2}')).toEqual([]);
  });
});

describe('an edited formula keeps the spelling of the file', () => {
  const orig = String.raw`L(\theta) = \frac{1}{N} \sum_{i=1}^{N} \left( y_i - f_\theta(x_i) \right)^2`;
  // how a formula editor spells the same formula: no spaces, every index in braces
  const base = String.raw`L(\theta)=\frac{1}{N}\sum_{i=1}^{N}\left(y_{i}-f_{\theta}(x_{i})\right)^2`;

  it('something typed at the end is appended to the original', () => {
    expect(texSpliceCandidates(orig, base, base + '+c')[0]).toBe(orig + '+c');
  });
  it('a changed number is the only change', () => {
    const next = base.replace(String.raw`\frac{1}{N}`, String.raw`\frac{2}{N}`);
    expect(texSpliceCandidates(orig, base, next)).toContain(orig.replace(String.raw`\frac{1}{N}`, String.raw`\frac{2}{N}`));
  });
  it('an edit inside a group the file writes without braces replaces that group', () => {
    const next = base.replace('y_{i}', 'y_{ij}');
    expect(texSpliceCandidates(orig, base, next)).toContain(orig.replace('y_i', 'y_{ij}'));
  });
  it('gives the original for no edit, and nothing when the editor reads the formula differently', () => {
    expect(texSpliceCandidates(orig, base, base)).toEqual([orig]);
    expect(texSpliceCandidates(String.raw`a \over b`, String.raw`\frac{a}{b}`, String.raw`\frac{a}{c}`)).toEqual([]);
  });
  it('every candidate keeps both ends of the original that the edit did not reach', () => {
    for (const c of texSpliceCandidates(orig, base, base.replace('^{N}', '^{M}'))) {
      expect(c.startsWith(String.raw`L(\theta) = \frac{1}{N} \sum_{i=1}`)).toBe(true);
      expect(c.endsWith(String.raw`\left( y_i - f_\theta(x_i) \right)^2`)).toBe(true);
    }
  });
  it('the patch covers only the characters that differ', () => {
    const html = '<p>$$a + b = c$$</p>';
    const map = parseSource(html);
    expect(mathPatches(map, findMathSources(map, 'a + b = c'), 'a + b = c+d')).toEqual([{ start: 14, end: 14, text: '+d' }]);
    expect(mathPatches(map, findMathSources(map, 'a + b = c'), 'a + x = c')).toEqual([{ start: 9, end: 10, text: 'x' }]);
    expect(mathPatches(map, findMathSources(map, 'a + b = c'), 'a + b = c')).toEqual([]);
  });
});

describe('formulas inside running text', () => {
  const page = (body: string, cfg = '') => `<!doctype html><html><body>${body}<script>renderMathInElement(document.body${cfg});</script></body></html>`;

  it('knows the delimiters the page declares, and none without auto-render', () => {
    expect(pageDelimiters(parseSource('<p>x</p>'))).toBeNull();
    const d = pageDelimiters(parseSource(page('', ", { delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }] }")))!;
    expect(d.inline).toEqual(['$', '$']);
    expect(d.display).toEqual(['$$', '$$']);
    expect(pageDelimiters(parseSource(page('')))!.inline).toEqual(['\\(', '\\)']);
  });

  const toks = (html: string, _unused = 0) => {
    const map = parseSource(html);
    return { map, src: sourceTokens(map, map.els.find((e) => e.tagLower === 'p')!) };
  };

  it('resolves rendered formulas to their source characters, in order, with the right delimiters', () => {
    const html = page('<p>a \\(x^2\\) b $$y$$ c \\(x^2\\) d</p>');
    const { map, src } = toks(html, 0);
    const f = formulaResolver(src.toks, map);
    expect(f('x^2', false)!.join('')).toBe('\\(x^2\\)');
    expect(f('y', true)!.join('')).toBe('$$y$$');
    expect(f('x^2', false)!.join('')).toBe('\\(x^2\\)');
    expect(f('x^2', false)).toBeNull(); // no third copy
  });

  it('turns wire items with formulas into the very tokens of the source', () => {
    const html = page('<p>Es gilt \\(a &lt; b\\) fast.</p>');
    const { map, src } = toks(html, 0);
    const live = wireToTokens([{ t: 's', v: 'Es gilt ' }, { t: 'f', tex: 'a < b', display: false }, { t: 's', v: ' fast.' }], formulaResolver(src.toks, map));
    expect(live.map((t) => (t.k === 'c' ? t.ch : '?')).join('')).toBe(src.toks.map((t) => (t.k === 'c' ? t.ch : '?')).join(''));
  });

  it('finds the source offset in front of a token', () => {
    const html = '<p>ab<b>cd</b></p>';
    const { src } = toks(html, 0);
    expect(tokenOffset(src.toks, src.emptyPos, 1)).toBe(html.indexOf('b<b>'));
    expect(tokenOffset(src.toks, src.emptyPos, 3)).toBe(html.indexOf('cd'));
    expect(tokenOffset(src.toks, src.emptyPos, src.toks.length)).toBe(html.indexOf('</p>'));
  });
});
