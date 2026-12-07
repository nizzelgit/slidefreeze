import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSource } from '../src/core/sourcemap';
import { applyPatches } from '../src/core/patch';
import { scanJs } from '../src/core/jsscan';
import { findScriptNumbers, numberReadings, numbersIn, pickNumber } from '../src/core/scriptvalues';
import { findScriptStrings, pickBest, stringPatches, textChangeProblem } from '../src/core/scriptstrings';
import { findMathSources } from '../src/core/math';
import { CORPUS_DIR as CORPUS } from './_helpers';

const toks = (s: string, jsx = false) => scanJs(s, 0, s.length, { jsx }).map((t) => `${t.k}:${s.slice(t.start, t.end)}`);
const corpus = (name: string) => readFileSync(join(CORPUS, name), 'utf8');
/** applies the change and returns the changed lines */
function change(html: string, shown: string, next: string, pick = 0, opts: Parameters<typeof findScriptStrings>[2] = { parts: true }) {
  const map = parseSource(html);
  const hits = findScriptStrings(map, shown, opts);
  const out = applyPatches(html, stringPatches([hits[pick]], next));
  const a = html.split('\n'), b = out.split('\n');
  return b.filter((l, i) => l !== a[i]).map((l) => l.trim());
}

describe('scanJs', () => {
  it('is not derailed by regular expressions, comments and nested templates', () => {
    expect(toks("const q = /['\"]/.test(s) ? 'a' : \"b\"; // don't\nx = a / 2 / b; t = `n ${f(`in ${3}`)} m`;")).toEqual([
      'str:a', 'str:b', 'num:2', 'tpl:n ${f(`in ${3}`)} m', 'tpl:in ${3}', 'num:3',
    ]);
  });

  it('reads JSX: text between tags, attribute strings, expressions; apostrophes in text are text', () => {
    const src = "const a = <p className=\"lead\" title='x'>Don't panic {n > 3 ? 'many' : <b>few</b>} left</p>; const s = 'after';";
    expect(toks(src, true)).toEqual(['str:lead', 'str:x', "jsx:Don't panic ", 'num:3', 'str:many', 'jsx:few', 'jsx: left', 'str:after']);
    // without JSX the same `<` is a comparison
    expect(toks('if (a <b && c> d) x = 1;', true)).toEqual(['num:1']);
  });

  it('marks numbers that are settings of the program', () => {
    const src = "parseInt(h, 10); setTimeout(go, 150); a[0]; for (let i = 0; i < 5; i++) {} x.toFixed(1); o = { value: 57, duration: 800 }; y = 12 * e; if (n === 3) n += 2;";
    const roles = scanJs(src, 0, src.length).filter((t) => t.k === 'num').map((t) => `${src.slice(t.start, t.end)}:${t.k === 'num' ? t.role : ''}`);
    expect(roles).toEqual(['10:code', '150:code', '0:code', '0:code', '5:code', '1:code', '57:value', '800:code', '12:value', '3:code', '2:code']);
  });
});

describe('numbers', () => {
  it('reads numbers the way the page writes them', () => {
    expect(numbersIn('11,8 %')).toEqual([11.8]);
    expect(numbersIn('€1.2M')).toEqual([1.2]);
    expect(numbersIn('1.240')).toEqual([1240]);
    expect(numbersIn('0.125')).toEqual([0.125]);
    expect(numberReadings('4,2')).toEqual([4.2]);
    expect(numberReadings('1.240')).toEqual([1240, 1.24]);
    expect(numberReadings('abc')).toEqual([]);
  });

  it('does not offer a radix as content and finds numbers in Babel scripts and x-data', () => {
    const data = parseSource(corpus('41-script-data-deck.html'));
    expect(findScriptNumbers(data, 10).map((n) => n.role)).toEqual(['code']);
    expect(pickNumber(data, [10]).hits).toBe('code');
    expect(pickNumber(data, [45312, 64])).toEqual({ numbers: [64, 45312], hits: 'value' });
    expect(pickNumber(data, [45312]).hits).toBe('none');
    expect(findScriptNumbers(data, 64).map((n) => n.context.slice(0, 16))).toEqual(['<div id="app" x-', "document.getElem"]);
    expect(findScriptNumbers(data, 11.8)).toHaveLength(1);
    const jsx = parseSource(corpus('40-script-jsx.html'));
    expect(findScriptNumbers(jsx, 14.2).map((n) => [n.role, n.line])).toEqual([['value', 18]]);
  });
});

describe('script texts', () => {
  const jsx = corpus('40-script-jsx.html');
  const data = corpus('41-script-data-deck.html');
  const mer = corpus('42-script-mermaid.html');

  it('finds string literals and JSX text in a Babel script', () => {
    const map = parseSource(jsx);
    expect(findScriptStrings(map, 'EU Sovereign Region').map((s) => s.kind)).toEqual(['string']);
    expect(findScriptStrings(map, "Don't panic: margins are up").map((s) => s.kind)).toEqual(['jsx']);
    expect(findScriptStrings(map, 'Presented by Maya Lindqvist, CFO').map((s) => s.kind)).toEqual(['jsx']);
    expect(findScriptStrings(map, 'What ships next').map((s) => s.kind)).toEqual(['string']);
  });

  it('writes JSX text with the characters JSX cannot hold escaped, keeping the indentation', () => {
    expect(change(jsx, "Don't panic: margins are up", 'Up {a lot} <now> & more')).toEqual(['<p className="lead">Up &#123;a lot&#125; &lt;now&gt; &amp; more</p>']);
    const map = parseSource(jsx);
    const out = applyPatches(jsx, stringPatches(findScriptStrings(map, 'Presented by Maya Lindqvist, CFO'), 'Presented by the CFO'));
    expect(out).toContain('<p title="Shown on hover">\n          Presented by the CFO\n        </p>');
    expect(change(jsx, 'Shown on hover', 'Say "hi" & go')).toEqual(['<p title="Say &quot;hi&quot; &amp; go">']);
    expect(change(jsx, 'Copilot (beta)', "It's \\ here")).toEqual(["{ title: 'It\\'s \\\\ here', when: 'Q1' },"]);
  });

  it('edits the visible text of a string that contains markup', () => {
    const map = parseSource(data);
    const [h] = findScriptStrings(map, 'Welcome to Halcyon');
    expect(h.kind).toBe('markup');
    expect(change(data, 'Welcome to Halcyon', 'Welcome at Halcyon')).toEqual(["title: 'Welcome at <span>Halcyon</span>',"]);
    expect(change(data, 'Welcome to Halcyon', 'Welcome to Halcyon Labs')).toEqual(["title: 'Welcome to <span>Halcyon Labs</span>',"]);
    expect(textChangeProblem(h, 'Hello Halcyon Labs')).toMatch(/one part at a time/);
    expect(stringPatches([h], 'Hello Halcyon Labs')).toEqual([]);
    // a single stretch between tags, and text with a character reference
    expect(change(data, 'Halcyon', 'Aurora <3')).toEqual(["title: 'Welcome to <span>Aurora &lt;3</span>',"]);
    expect(change(data, 'Write it down.', "Don't forget.")).toEqual(["bullets: ['<strong>Don\\'t forget.</strong> Decisions live in documents.', 'Ship small &amp; often.'],"]);
    expect(change(data, 'Ship small & often.', 'Ship small & safe.')).toEqual(["bullets: ['<strong>Write it down.</strong> Decisions live in documents.', 'Ship small &amp; safe.'],"]);
    // a piece of a template literal between two ${...}
    expect(change(data, 'Internal use only', 'Confidential')).toEqual([expect.stringContaining('</ul><p class="note">Confidential</p>`;')]);
  });

  it('never matches inside a tag, inside a word, or short fragments as a part', () => {
    const map = parseSource(data);
    expect(findScriptStrings(map, 'section', { parts: true }).filter((s) => s.kind !== 'string')).toEqual([]);
    expect(findScriptStrings(map, 'Welc', { parts: true })).toEqual([]);
    expect(findScriptStrings(map, '10', { parts: true }).map((s) => s.kind)).toEqual([]);
    expect(findScriptStrings(map, 'Halcyon')).toEqual([]);
  });

  it('ticks one place: the only one, the best one, or the one next to the texts shown with it', () => {
    const map = parseSource(data);
    const about = findScriptStrings(map, 'About us', { parts: true });
    expect(about.map((s) => s.line)).toEqual([42, 47]);
    expect(pickBest(map, about)).toEqual([]);
    expect(pickBest(map, about, ['How we work', 'Four day week', 'Internal use only', 'Next'])).toEqual([1]);
    expect(pickBest(map, about, ['Who we are', 'Remote first'])).toEqual([0]);
    expect(pickBest(map, findScriptStrings(map, 'Bayern', { parts: true }))).toEqual([0]);
  });

  it('finds a data-attribute, code in x-data and canvas labels', () => {
    expect(change(data, 'Rekordquartal bei Umsatz und Auftragseingang', 'Starkes "Q3" & mehr')).toEqual(['<h2 class="typewriter"><span data-typewriter="Starkes &quot;Q3&quot; &amp; mehr"></span></h2>']);
    expect(change(data, '31. Januar 2027', '15. "Feb" 2027')).toEqual([`<div id="app" x-data="{ deadline: '15. &quot;Feb&quot; 2027', seats: 64 }">`]);
    expect(change(data, 'Speicher & Wallbox', 'Speicher')).toEqual(["const chartLabels = ['Speicher', 'Dach'];"]);
  });

  it('patches a diagram label and highlighted code in the text of the element a library redrew', () => {
    const map = parseSource(mer);
    const pre = map.els.find((e) => e.attrs.get('class')?.value === 'mermaid')!;
    const code = map.els.find((e) => e.tagLower === 'code')!;
    // a diagram's own text is found without being pointed at (the "# Value" search knows no element)
    expect(findScriptStrings(map, 'Save checkpoint').map((s) => [s.kind, s.line])).toEqual([['page', 20]]);
    // ...but ordinary page text is not: that is typed over on the page
    expect(findScriptStrings(map, 'Training loop')).toEqual([]);
    expect(findScriptStrings(map, 'train.py')).toEqual([]);
    const [label] = findScriptStrings(map, 'Save checkpoint', { host: pre });
    expect(label.kind).toBe('page');
    expect(change(mer, 'Save checkpoint', 'Keep best model', 0, { host: pre })).toEqual(['C --> I[Keep best model]']);
    expect(change(mer, '200 OK (38 ms)', '201 Created (12 ms)', 0, { host: pre })).toEqual(['G-->>C: 201 Created (12 ms)']);
    expect(textChangeProblem(label, 'Save [all]')).toMatch(/diagram label/);
    expect(stringPatches([label], 'Save [all]')).toEqual([]);
    expect(change(mer, '0.01', '0.05', 0, { host: code })).toEqual(['optimizer = SGD(model.parameters(), lr=0.05)']);
    expect(findScriptStrings(map, '128', { host: code }).map((s) => s.kind)).toEqual(['page']);
  });

  it('formulas are still found in script strings, now also in Babel scripts', () => {
    const h = String.raw`<script type="text/babel">const f = <Tex src={'a^2 + \\frac{1}{2}'} />;</script>`;
    expect(findMathSources(parseSource(h), String.raw`a^2 + \frac{1}{2}`).map((x) => x.kind)).toEqual(['js']);
  });
});
