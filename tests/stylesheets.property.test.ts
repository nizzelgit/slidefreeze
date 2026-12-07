import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { scanCss, flattenRules, type CssRule } from '../src/core/cssscan';
import { docSheets, opSetRuleProp, ruleRefOf, effectiveDecl } from '../src/core/stylesheets';
import { EditorDocument } from '../src/core/document';
import { EditError } from '../src/core/errors';
import { applyPatches, diffToPatch, invertPatches } from '../src/core/patch';
import { corpusFiles } from './_helpers';

const NUM = Number(process.env.FC_RUNS ?? 400);
const enc = new TextEncoder();

/** Structural invariants of a scan result over [from, to). */
function checkRanges(s: string, rules: CssRule[], from: number, to: number) {
  let prev = from;
  for (const r of rules) {
    expect(r.start).toBeGreaterThanOrEqual(prev);
    expect(r.preludeEnd).toBeGreaterThanOrEqual(r.start);
    expect(r.end).toBeLessThanOrEqual(to);
    expect(r.end).toBeGreaterThan(r.start);
    if (r.blockStart >= 0) {
      expect(r.preludeEnd).toBeLessThanOrEqual(r.blockStart);
      expect(s[r.blockStart]).toBe('{');
      expect(r.blockEnd).toBeGreaterThan(r.blockStart);
      expect(r.blockEnd).toBeLessThanOrEqual(to);
      if (r.closed) expect(s[r.blockEnd]).toBe('}');
      let dp = r.blockStart + 1;
      for (const d of r.decls) {
        expect(d.start).toBeGreaterThanOrEqual(dp);
        expect(d.nameEnd).toBeLessThanOrEqual(d.colon);
        expect(s[d.colon]).toBe(':');
        expect(d.valueStart).toBeGreaterThan(d.colon);
        expect(d.valueEnd).toBeGreaterThanOrEqual(d.valueStart);
        expect(d.end).toBeGreaterThanOrEqual(d.valueEnd);
        expect(d.end).toBeLessThanOrEqual(r.blockEnd);
        if (d.semi >= 0) { expect(s[d.semi]).toBe(';'); expect(d.semi).toBeGreaterThanOrEqual(d.end); dp = d.semi + 1; }
        else dp = d.end;
      }
      checkRanges(s, r.children, r.blockStart + 1, r.blockEnd);
    }
    prev = r.end;
  }
}

const sel = fc.constantFrom('.a', 'h1, h2', '#x > p', ':root', '.b::before', 'a[href$=".pdf"]', '.c\\{', '[data-x="}"]', '*', 'p:is(.x, .y)');
const prop = fc.constantFrom('color', 'margin', 'background', '--accent', '--x', 'font-family', 'content', 'TOP');
const val = fc.constantFrom('red', '0 auto', 'url(x;y.png)', '"a;b}"', "'{'", 'var(--x, 1px)', '/* c */ blue', 'rgb(1 2 3 / .5)', '(})', '#FFF', '', 'calc(1px + 2%)');
const sp = fc.constantFrom('', ' ', '\n  ', '\r\n\t', ' /* x */ ');
const decl = fc.tuple(prop, sp, val, fc.boolean(), fc.constantFrom(';', '', ';;', ' ;')).map(([p, s, v, imp, t]) => `${p}:${s}${v}${imp ? ' !important' : ''}${t}`);
const block = fc.tuple(fc.array(decl, { maxLength: 4 }), sp).map(([ds, s]) => `{${s}${ds.join(s)}${s}}`);
const styleRule = fc.tuple(sel, sp, block).map(([a, s, b]) => `${a}${s}${b}`);
const rule: fc.Arbitrary<string> = fc.oneof(
  { weight: 5, arbitrary: styleRule },
  { weight: 1, arbitrary: fc.array(styleRule, { maxLength: 3 }).map((rs) => `@media (max-width: 600px) { ${rs.join(' ')} }`) },
  { weight: 1, arbitrary: fc.array(styleRule, { maxLength: 2 }).map((rs) => `@layer base {${rs.join('\n')}}`) },
  { weight: 1, arbitrary: fc.constant('@keyframes k { from { opacity: 0 } 50% { color: red } }') },
  { weight: 1, arbitrary: fc.constant('@font-face { font-family: X; src: url(a.woff) }') },
  { weight: 1, arbitrary: fc.constant('@import url("a.css");') },
  { weight: 1, arbitrary: fc.constant('.n { color: red; &:hover { color: blue } }') },
  { weight: 1, arbitrary: fc.constant('/* } { " */') },
  { weight: 1, arbitrary: fc.constantFrom('}', '{', '"', "'", '(', ')', '\\', '@', ';', 'url(', '/*', '<!--', '-->') },
);
const css = fc.tuple(fc.array(rule, { maxLength: 8 }), sp).map(([rs, s]) => rs.join(s));
const garbage = fc.string({ unit: fc.constantFrom(...'{}()[];:"\'\\/*@!.#- \n\rabcurl<>,%'.split('')), maxLength: 120 });

describe('property: css scanner', () => {
  it('never throws on arbitrary input; ranges are in bounds, ordered and non-overlapping', () => {
    fc.assert(
      fc.property(fc.oneof(css, garbage, fc.string({ maxLength: 80 })), fc.nat(5), (text, pad) => {
        const s = 'x'.repeat(pad) + text + 'y';
        const from = pad;
        const to = pad + text.length;
        const rules = scanCss(s, from, to);
        checkRanges(s, rules, from, to);
        // every rule of the flattened list is reachable exactly once
        const flat = flattenRules(rules);
        expect(new Set(flat).size).toBe(flat.length);
      }),
      { numRuns: NUM * 4, seed: 42 }
    );
  });
});

describe('property: stylesheet ops', () => {
  const ops = fc.record({
    which: fc.nat(50),
    prop: fc.constantFrom('color', 'margin', '--accent', 'top', 'content'),
    value: fc.option(fc.constantFrom('blue', '"x;y"', 'url(a;b)', '1px !important', 'var(--q)', 'é→', '', 'bad;', 'a}b'), { nil: null }),
  });

  function run(text: string, op: { which: number; prop: string; value: string | null }) {
    const doc = EditorDocument.fromBytes(enc.encode(text), 't.html');
    const before = doc.text;
    const cands = docSheets(doc.map).flatMap((sh) => sh.flat.filter((r) => r.kind === 'style').map((r) => ({ sh, r })));
    if (!cands.length) return 'none';
    const { sh, r } = cands[op.which % cands.length];
    let res;
    try {
      res = opSetRuleProp(doc.map, doc.ctx, ruleRefOf(doc.map, sh, r), op.prop, op.value);
    } catch (e) {
      expect(e).toBeInstanceOf(EditError);
      return 'refused';
    }
    try {
      if (doc.apply(res).noop) return 'noop';
    } catch (e) {
      expect(e).toBeInstanceOf(EditError);
      expect(doc.text).toBe(before);
      return 'rolled back';
    }
    const after = doc.text;
    // the change is confined to the rule's block, and a value change to the declaration's value
    const d = diffToPatch(before, after)!;
    expect(d.start).toBeGreaterThanOrEqual(r.blockStart);
    expect(d.end).toBeLessThanOrEqual(r.blockEnd);
    const cur = effectiveDecl(r, op.prop);
    if (op.value !== null && cur && !/important/.test(op.value)) {
      expect(d.start).toBeGreaterThanOrEqual(cur.valueStart - 1);
      expect(d.end).toBeLessThanOrEqual(cur.valueEnd);
    }
    // inversion and undo restore the exact bytes
    expect(applyPatches(after, invertPatches(before, res.patches))).toBe(before);
    doc.undo();
    expect(doc.text).toBe(before);
    doc.redo();
    expect(doc.text).toBe(after);
    return 'applied';
  }

  it('random edits on generated stylesheets: confined, verified, invertible', () => {
    const seen: Record<string, number> = {};
    fc.assert(
      fc.property(css, ops, (c, op) => {
        const k = run(`<html><head><style>\n${c}\n</style></head><body></body></html>`, op);
        seen[k] = (seen[k] ?? 0) + 1;
      }),
      { numRuns: NUM * 2, seed: 4321 }
    );
    if (process.env.FC_STATS) console.log(JSON.stringify(seen));
    expect(seen.applied ?? 0).toBeGreaterThan(NUM / 4);
  });

  it('random edits on corpus stylesheets: confined, verified, invertible', () => {
    const files = corpusFiles().filter((f) => f.bytes.length > 0 && f.bytes.length < 200_000);
    const seen: Record<string, number> = {};
    fc.assert(
      fc.property(fc.nat(files.length - 1), ops, (fi, op) => {
        const text = new TextDecoder().decode(files[fi].bytes);
        if (!/<style/i.test(text) || /�/.test(text)) return;
        const doc = EditorDocument.fromBytes(files[fi].bytes, files[fi].name);
        if (doc.enc.name !== 'utf-8') return;
        const k = run(text, op);
        seen[k] = (seen[k] ?? 0) + 1;
      }),
      { numRuns: NUM, seed: 99 }
    );
    if (process.env.FC_STATS) console.log(JSON.stringify(seen));
    expect(seen.applied ?? 0).toBeGreaterThan(5);
  });
});
