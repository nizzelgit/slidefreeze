import { describe, it, expect } from 'vitest';
import { scanCss, flattenRules, checkCssValue, cssUnescape, type CssRule } from '../src/core/cssscan';
import {
  docSheets, docVariables, findRule, opSetRuleProp, resolveLiveRule, ruleRefOf, sheetIdentities, variableUses,
  cssEscapeUnencodable, effectiveDecl, type RuleNormalizer,
} from '../src/core/stylesheets';
import { EditorDocument } from '../src/core/document';
import { EditError } from '../src/core/errors';
import { fingerprint } from '../src/core/patch';
import { corpusFiles } from './_helpers';
import { parseFromCanvas } from '../src/core/protocol';

const enc = new TextEncoder();
const docOf = (html: string) => EditorDocument.fromBytes(enc.encode(html), 't.html');

const sel = (css: string, r: CssRule) => css.slice(r.start, r.preludeEnd);
const decls = (css: string, r: CssRule) => r.decls.map((d) => `${d.prop}=${css.slice(d.valueStart, d.valueEnd)}${d.important ? '!' : ''}`);

/** Test stand-in for the browser's normaliser: whitespace-insensitive, drops empty selectors. */
const testNorm: RuleNormalizer = {
  rule: (t) => {
    const b = t.indexOf('{');
    const selector = t.slice(0, b).trim();
    if (!selector || /^[}\d]/.test(selector)) return null;
    return fingerprint(t.replace(/\s+/g, ' ').replace(/\s*([{};:])\s*/g, '$1').replace(/;?}?$/, ''));
  },
  group: (p) => p.replace(/\s+/g, ' ').trim(),
};

/** The rule with this selector (n-th), with its sheet, as a RuleRef. */
function ref(doc: EditorDocument, selector: string, n = 0) {
  const m = doc.map;
  for (const sh of docSheets(m)) {
    const hits = sh.flat.filter((r) => r.kind === 'style' && m.text.slice(r.start, r.preludeEnd) === selector);
    if (hits[n]) return ruleRefOf(m, sh, hits[n]);
  }
  throw new Error('no rule ' + selector);
}

describe('css scanner', () => {
  it('reads rules, declarations and ranges', () => {
    const css = '.a { color: red; background: url(x;y.png) no-repeat !important }\n@media (max-width: 600px) { .a{color:blue} }';
    const rules = scanCss(css);
    expect(rules.map((r) => r.kind)).toEqual(['style', 'group']);
    expect(sel(css, rules[0])).toBe('.a');
    expect(decls(css, rules[0])).toEqual(['color=red', 'background=url(x;y.png) no-repeat!']);
    expect(rules[1].atName).toBe('media');
    expect(sel(css, rules[1])).toBe('@media (max-width: 600px)');
    expect(decls(css, rules[1].children[0])).toEqual(['color=blue']);
    expect(rules[1].children[0].parent).toBe(rules[1]);
  });

  it('survives comments, strings with braces, escapes and url()', () => {
    const css = '/* } { */ .b::before { content: "}{;"; } .c\\{x { a: \'\\\'\' } .d { background: url( a{b}.png ) } .e{}';
    const flat = flattenRules(scanCss(css));
    expect(flat.map((r) => sel(css, r))).toEqual(['.b::before', '.c\\{x', '.d', '.e']);
    expect(decls(css, flat[0])).toEqual(['content="}{;"']);
    expect(decls(css, flat[2])).toEqual(['background=url( a{b}.png )']);
  });

  it('a raw newline ends a string (bad string), as in browsers', () => {
    const css = '.a { content: "abc\n color: red } .b { color: blue }';
    const flat = flattenRules(scanCss(css));
    expect(flat.map((r) => sel(css, r))).toEqual(['.a', '.b']);
  });

  it('a } inside parentheses does not close the block', () => {
    const css = '.a { x: (}) ; color: red } .b { color: blue }';
    const flat = flattenRules(scanCss(css));
    expect(flat.map((r) => sel(css, r))).toEqual(['.a', '.b']);
    expect(decls(css, flat[0])).toEqual(['x=(})', 'color=red']);
  });

  it('keyframes are not style rules, font-face holds declarations, statements end at ;', () => {
    const css = '@import url(a.css);@charset "x";@layer base, theme;@keyframes k { from { opacity: 0 } 50% { opacity: .5 } }@font-face{font-family:X;src:url(x.woff)}';
    const rules = scanCss(css);
    expect(rules.map((r) => `${r.kind}:${r.atName}`)).toEqual(['statement:import', 'statement:charset', 'statement:layer', 'keyframes:keyframes', 'decls:font-face']);
    expect(rules[3].children.map((r) => r.kind)).toEqual(['keyframe', 'keyframe']);
    expect(flattenRules(rules).some((r) => r.kind === 'style')).toBe(false);
    expect(decls(css, rules[4])).toEqual(['font-family=X', 'src=url(x.woff)']);
  });

  it('nesting is marked read-only, @scope children too', () => {
    const css = '.card { color: red; &:hover { color: blue } .x { y: z } } .p { @media print { color: red } } @scope (.a) { .b { color: red } } .ok{c:d}';
    const flat = flattenRules(scanCss(css));
    const by = (s: string) => flat.find((r) => sel(css, r) === s)!;
    expect(by('.card').readOnly).toMatch(/nesting/);
    expect(by('.card').decls).toEqual([]);
    expect(by('.p').readOnly).toMatch(/nesting/);
    expect(by('.b').readOnly).toMatch(/@scope/);
    expect(by('.ok').readOnly).toBeNull();
  });

  it('handles minified, CRLF, unterminated and garbage input', () => {
    const css = '.a{color:red;margin:0}.b{x:y}\r\n.c {\r\n  color: red;\r\n}\r\n.d { color: blue';
    const flat = flattenRules(scanCss(css));
    expect(flat.map((r) => sel(css, r))).toEqual(['.a', '.b', '.c', '.d']);
    expect(flat[3].closed).toBe(false);
    expect(decls(css, flat[3])).toEqual(['color=blue']);
    for (const g of ['{', '}', '}}}{{{', '@', '@media', '"', "/*", 'url(', '\\', 'a{b:"', '@media{', ';;;', '<!-- a{b:c} -->']) {
      expect(() => scanCss(g)).not.toThrow();
    }
    const cdo = '<!-- a{b:c} -->';
    expect(flattenRules(scanCss(cdo)).map((r) => sel(cdo, r))).toEqual(['a']);
  });

  it('!important variants and escaped property names', () => {
    const css = '.a{color:red!IMPORTANT;margin: 0 ! important;c\\olor: blue; --X: 1 }';
    const r = scanCss(css)[0];
    expect(decls(css, r)).toEqual(['color=red!', 'margin=0!', 'color=blue', '--X=1']);
    expect(cssUnescape('\\63 olor')).toBe('color');
  });

  it('checkCssValue refuses structure-breaking values', () => {
    for (const ok of ['red', '"a;b"', 'url(x;y)', 'rgb(1 2 3 / .5)', 'var(--x, 1px)', "'}'"]) expect(checkCssValue(ok).ok, ok).toBe(true);
    for (const bad of ['red;', 'a}b', '"open', 'url(x', '(a', 'a)', '/* x', 'x</style>', 'x\\', 'a ! b', 'a{b}']) expect(checkCssValue(bad).ok, bad).toBe(false);
  });
});

describe('stylesheet ops', () => {
  const page = (css: string) => `<!DOCTYPE html><html><head><style>${css}</style></head><body><h1 class="t">x</h1></body></html>`;

  it('changes exactly one value and nothing else', () => {
    const doc = docOf(page('\n  .t { color: red; margin: 0 }\n  .u { color: red }\n'));
    const before = doc.text;
    const r = opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'color', 'blue');
    expect(r.patches).toHaveLength(1);
    doc.apply(r);
    expect(doc.text).toBe(before.replace('.t { color: red', '.t { color: blue'));
    doc.undo();
    expect(doc.text).toBe(before);
  });

  it('keeps !important and changes the declaration in effect inside the rule', () => {
    const doc = docOf(page('.t{color:red!important;color:green}'));
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'color', '#00f'));
    expect(doc.text).toContain('.t{color:#00f!important;color:green}');
  });

  it('adds declarations in the rule layout: multi-line, single-line, minified, empty', () => {
    const cases: [string, string][] = [
      ['.t {\n  color: red;\n}', '.t {\n  color: red;\n  top: 1px;\n}'],
      ['.t {\r\n    color: red; /* note */\r\n}', '.t {\r\n    color: red; /* note */\r\n    top: 1px;\r\n}'],
      ['.t {\n  color: red\n}', '.t {\n  color: red;\n  top: 1px\n}'],
      ['.t { color: red; }', '.t { color: red; top: 1px; }'],
      ['.t { color: red }', '.t { color: red; top: 1px }'],
      ['.t{color:red;margin:0}', '.t{color:red;margin:0;top:1px}'],
      ['.t{color:red;}', '.t{color:red;top:1px;}'],
      ['.t {}', '.t {top: 1px;}'],
      ['.t { }', '.t { top: 1px; }'],
      ['  .x {\n    a: b;\n  }\n  .t {\n  }', '  .x {\n    a: b;\n  }\n  .t {\n    top: 1px;\n  }'],
    ];
    for (const [css, want] of cases) {
      const doc = docOf(page(css));
      doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'top', '1px'));
      expect(doc.text, css).toBe(page(want));
    }
  });

  it('removes declarations cleanly', () => {
    const cases: [string, string][] = [
      ['.t {\n  color: red;\n  top: 1px;\n}', '.t {\n  color: red;\n}'],
      ['.t { color: red; top: 1px; }', '.t { color: red; }'],
      ['.t{top:1px;color:red}', '.t{color:red}'],
      ['.t{color:red;top:1px}', '.t{color:red;}'],
      ['.t{top:1px;color:red;top:2px}', '.t{color:red;}'],
    ];
    for (const [css, want] of cases) {
      const doc = docOf(page(css));
      doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'top', null));
      expect(doc.text, css).toBe(page(want));
    }
  });

  it('refuses read-only rules and bad values, and leaves the document alone', () => {
    const doc = docOf(page('.n { a: b; &:hover { c: d } } .t { color: red }'));
    const before = doc.text;
    expect(() => opSetRuleProp(doc.map, doc.ctx, ref(doc, '.n'), 'color', 'red')).toThrow(EditError);
    expect(() => opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'color', 'red;} body{x:y')).toThrow(EditError);
    expect(() => opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'color', 'x</style><script>')).toThrow(EditError);
    expect(() => opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'col;or', 'red')).toThrow(EditError);
    expect(doc.text).toBe(before);
  });

  it('refuses a stale reference', () => {
    const doc = docOf(page('.t { color: red }'));
    const r = ref(doc, '.t');
    doc.apply(opSetRuleProp(doc.map, doc.ctx, r, 'color', 'blue'));
    expect(() => opSetRuleProp(doc.map, doc.ctx, r, 'color', 'green')).toThrow(/changed/);
  });

  it('writes characters the encoding cannot hold as CSS escapes', () => {
    const src = '<html><head><meta charset="windows-1252"><style>.t{content:"a"}</style></head><body>\xe9</body></html>';
    const doc = EditorDocument.fromBytes(Uint8Array.from(src, (c) => c.charCodeAt(0)), 'w.html');
    expect(doc.enc.name).toBe('windows-1252');
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.t'), 'content', '"é→"'));
    expect(doc.text).toContain('.t{content:"é\\2192 "}');
    expect(() => doc.toBytes()).not.toThrow();
    expect(cssEscapeUnencodable('x', doc.enc)).toBe('x');
  });

  it('refuses rules inside SVG <style> and unterminated <style>', () => {
    const doc = docOf('<html><body><svg><style>.t{fill:red}</style></svg></body></html>');
    expect(docSheets(doc.map)[0].readOnly).toMatch(/SVG/);
    const doc2 = docOf('<html><head><style>.t{fill:red}');
    expect(docSheets(doc2.map)[0].readOnly).toBeTruthy();
  });

  it('skips <style type="text/x-template">', () => {
    const doc = docOf('<style type="text/x-template">.t{a:b}</style><style type="TEXT/CSS">.u{a:b}</style>');
    expect(docSheets(doc.map)).toHaveLength(1);
  });
});

describe('live rule identity', () => {
  const page = (css: string) => `<html><head><style>${css}</style></head><body></body></html>`;

  it('maps a reported rule back to exactly one source rule', () => {
    const doc = docOf(page('.a{color:red} @media (x) { .a{color:red} } .a { color: red } .b{}'));
    const sh = docSheets(doc.map)[0];
    const ids = sheetIdentities(doc.map, sh, testNorm);
    const rules = sh.flat.filter((r) => r.kind === 'style');
    const [a1, a2, a3] = rules.map((r) => ids.get(r)!);
    expect(a1.fp).toBe(a3.fp);
    expect([a1.k, a1.n, a3.k, a3.n]).toEqual([0, 2, 1, 2]);
    expect(a2.path).toEqual(['@media (x)']);
    const res = resolveLiveRule(doc.map, a3, testNorm);
    expect(res.ok && res.rule).toBe(rules[2]);
    // count mismatch (browser sees 3 identical rules, file 2) -> refused
    expect(resolveLiveRule(doc.map, { ...a3, n: 3 }, testNorm).ok).toBe(false);
    // unknown fingerprint (script changed the rule) -> refused
    expect(resolveLiveRule(doc.map, { ...a1, fp: 'zz' }, testNorm).ok).toBe(false);
    // not a style element
    expect(resolveLiveRule(doc.map, { ...a1, styleId: 0 }, testNorm).ok).toBe(false);
  });

  it('nested rules never resolve', () => {
    const doc = docOf(page('.n { color: red; &:hover { color: blue } }'));
    const sh = docSheets(doc.map)[0];
    expect([...sheetIdentities(doc.map, sh, testNorm).values()].every((v) => v === null)).toBe(true);
  });
});

describe('variables', () => {
  it('lists custom properties per rule and counts their uses', () => {
    const doc = docOf('<style>:root{--accent:#f00;--pad: 4px}@media (prefers-color-scheme: dark){:root{--accent:#0f0}} .x{color:var(--accent);margin:var( --pad , 1px)}</style><p style="color: var(--accent)">');
    const vs = docVariables(doc.map);
    expect(vs.map((v) => `${v.context}|${v.name}=${v.value}`)).toEqual([':root|--accent=#f00', ':root|--pad=4px', '@media (prefers-color-scheme: dark) › :root|--accent=#0f0']);
    expect(variableUses(doc.map, '--accent')).toBe(2);
    expect(variableUses(doc.map, '--pad')).toBe(1);
    const v = vs[2];
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ruleRefOf(doc.map, v.sheet, v.rule), '--accent', '#123456'));
    expect(doc.text).toContain('{:root{--accent:#123456}}');
    expect(doc.text).toContain(':root{--accent:#f00;');
  });
});

describe('protocol: cascade messages from the (untrusted) canvas', () => {
  const rule = { src: 'style', styleId: 3, path: ['@media x'], sel: '.a', fp: '12:abc:def', k: 0, n: 1, count: 2, ro: null, m: true };
  const good = { type: 'cascade', reqId: 5, ok: true, rules: [rule], props: { color: { computed: 'red', decls: [{ r: 0, v: 'red', imp: false, via: '' }, { r: -1, v: 'blue', imp: false, via: '' }] } }, vars: { '--x': { r: 0, v: '1', imp: false, on: null } }, unreadable: 0 };
  it('accepts a well-formed answer', () => {
    const m = parseFromCanvas(good);
    expect(m && m.type === 'cascade' && m.props.get('color')!.decls).toHaveLength(2);
  });
  it('drops malformed or oversized answers', () => {
    const bad: unknown[] = [
      { ...good, rules: [{ ...rule, src: 'evil' }] },
      { ...good, rules: [{ ...rule, styleId: null }] },
      { ...good, rules: [{ ...rule, fp: 'x' }] },
      { ...good, rules: [{ ...rule, k: 1, n: 1 }] },
      { ...good, rules: [{ ...rule, sel: 'x'.repeat(2001) }] },
      { ...good, rules: [{ ...rule, path: Array(17).fill('a') }] },
      { ...good, rules: Array(401).fill(rule) },
      { ...good, props: { color: { computed: 'red', decls: [{ r: 1, v: 'red', imp: false, via: '' }] } } },
      { ...good, props: JSON.parse('{"__proto__": {"computed": "", "decls": []}}') },
      { ...good, props: { 'a b': { computed: '', decls: [] } } },
      { ...good, vars: { x: { r: 0, v: '', imp: false, on: null } } },
      { ...good, vars: { '--x': { r: 5, v: '', imp: false, on: null } } },
      { ...good, unreadable: -1 },
    ];
    for (const b of bad) expect(parseFromCanvas(b), JSON.stringify(b).slice(0, 120)).toBeNull();
    expect(parseFromCanvas({ type: 'rule-applied', reqId: 'x', ok: true })).toBeNull();
    expect(parseFromCanvas({ type: 'cascade', reqId: 1, ok: false })).toMatchObject({ ok: false });
  });
});

describe('corpus fixtures for stylesheet edits', () => {
  const file = (n: string) => corpusFiles().find((f) => f.name === n)!;

  it('35-css-rules: structure as the browser sees it', () => {
    const doc = EditorDocument.fromBytes(file('35-css-rules.html').bytes, '35.html');
    const [sh] = docSheets(doc.map);
    const style = sh.flat.filter((r) => r.kind === 'style').map((r) => `${doc.text.slice(r.start, r.preludeEnd)}${r.readOnly ? ' (ro)' : ''}`);
    expect(style).toEqual([':root', ':root', '[data-theme="warm"]', 'h2', '.card', '.note', '.note b', '.lead', '.wide', '.grid', '.layered', '.cq', '.nest (ro)', '.esc\\:colon', '.dup', '.dup', '.bad', '.after-bad']);
    const bad = sh.flat.find((r) => doc.text.slice(r.start, r.preludeEnd) === '.bad')!;
    expect(decls(doc.text, bad)).toEqual(['color=red']);
    expect(sh.flat.filter((r) => r.kind === 'keyframe')).toHaveLength(3);
    const card = sh.flat.find((r) => doc.text.slice(r.start, r.preludeEnd) === '.card')!;
    expect(decls(doc.text, card)[2]).toMatch(/^background=url\("data:image\/svg\+xml;utf8,<svg/);
  });

  it('36-css-minified-crlf: minified, tab-indented and legacy <!-- --> rules keep their layout', () => {
    const f = file('36-css-minified-crlf.html');
    const doc = EditorDocument.fromBytes(f.bytes, '36.html');
    expect(docSheets(doc.map)).toHaveLength(3); // text/x-template is not CSS
    expect(docSheets(doc.map)[1].media).toBe('print');
    const before = doc.text;
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.u'), 'color', 'red'));
    expect(doc.text).toBe(before.replace('.u{background:url(a;b.png)}', '.u{background:url(a;b.png);color:red}'));
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.tabbed'), 'padding', '1px'));
    expect(doc.text).toContain('\tmargin: 0;\r\n\tpadding: 1px;\r\n  }');
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.legacy'), 'color', '#666'));
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.legacy'), 'top', '0'));
    expect(doc.text).toContain('  .legacy {\r\n    color: #666;\r\n    font-family: "Trebuchet MS", sans-serif;\r\n    top: 0\r\n  }');
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.x>.y'), 'padding', '8px'));
    expect(doc.text).toContain('.x>.y{padding:8px!important}');
    doc.apply(opSetRuleProp(doc.map, doc.ctx, ref(doc, '.e'), 'color', 'blue'));
    expect(doc.text).toContain('.e{color:blue}');
    while (doc.canUndo) doc.undo();
    expect(Buffer.compare(Buffer.from(doc.toBytes()), Buffer.from(f.bytes))).toBe(0);
  });
});

describe('corpus: every stylesheet scans, no-op edits produce no patches', () => {
  for (const f of corpusFiles()) {
    if (f.bytes.length > 500_000) continue;
    it(f.name, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      for (const sh of docSheets(doc.map)) {
        for (const r of sh.flat) {
          expect(r.start).toBeGreaterThanOrEqual(sh.start);
          expect(r.end).toBeLessThanOrEqual(sh.end);
          if (r.kind !== 'style' || r.readOnly || sh.readOnly) continue;
          const rr = ruleRefOf(doc.map, sh, r);
          expect(findRule(doc.map, rr).rule).toBe(r);
          for (const d of r.decls) {
            if (effectiveDecl(r, d.prop) !== d) continue;
            const v = doc.text.slice(d.valueStart, d.valueEnd);
            if (!checkCssValue(v).ok || v === '') continue;
            expect(opSetRuleProp(doc.map, doc.ctx, rr, d.prop, v + (d.important ? ' !important' : '')).patches, `${d.prop} in ${f.name}`).toEqual([]);
          }
        }
      }
    });
  }
});
