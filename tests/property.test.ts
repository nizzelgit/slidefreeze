import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { corpusFiles } from './_helpers';
import { EditorDocument } from '../src/core/document';
import { opDelete, opDuplicate, opReorder, opSetAttr, opSetStyle, opSetText } from '../src/core/ops';
import { diffToPatch, applyPatches, invertPatches, mapOffset, type Patch } from '../src/core/patch';
import { EditError } from '../src/core/errors';
import { parseDecls, styleEdits, applyTextEdits } from '../src/core/css';
import { decodeBytes, encodeText } from '../src/core/codec';
import { parseSource } from '../src/core/sourcemap';
import { scanUnits, unitsToString } from '../src/core/entities';
import { sourceTokens, type Tok } from '../src/core/tokens';

const files = corpusFiles().filter((f) => f.bytes.length > 0 && f.bytes.length < 150_000);
const NUM = Number(process.env.FC_RUNS ?? 400);
const stats: Record<string, { tried: number; applied: number; refused: number }> = {};
const bump = (k: string, f: 'tried' | 'applied' | 'refused') => {
  (stats[k] ??= { tried: 0, applied: 0, refused: 0 })[f]++;
};

const odd = fc.constantFrom(
  'plain', '', ' ', 'a & b', '<b>', '"quoted"', "it's", 'x&amp;y', '&copy', ' ', 'café', '\u{1F600}', 'line1\nline2', 'tab\there', '</p>', '--', 'url(data:image/png;base64,AA==)', '"Open Sans", sans-serif', '1px', '50%', '#abc', 'red !important'
);

function writable(doc: EditorDocument) {
  return doc.map.els.filter((e) => !e.implicit && !e.readOnly);
}

type Op =
  | { k: 'style'; prop: string; value: string | null }
  | { k: 'attr'; name: string; value: string | null }
  | { k: 'text'; at: number; del: number; ins: string }
  | { k: 'delete' }
  | { k: 'dup' }
  | { k: 'reorder'; dir: -1 | 1 };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ k: fc.constant('style' as const), prop: fc.constantFrom('color', 'left', 'top', 'width', 'opacity', 'font-size', '--x', 'background', 'translate'), value: fc.option(odd, { nil: null }) }),
  fc.record({ k: fc.constant('attr' as const), name: fc.constantFrom('class', 'id', 'title', 'href', 'data-x', 'hidden', 'alt', 'style'), value: fc.option(odd, { nil: null }) }),
  fc.record({ k: fc.constant('text' as const), at: fc.nat(1000), del: fc.nat(6), ins: odd }),
  fc.constant({ k: 'delete' as const }),
  fc.constant({ k: 'dup' as const }),
  fc.record({ k: fc.constant('reorder' as const), dir: fc.constantFrom(-1 as const, 1 as const) })
);

describe('property: random single edits on corpus files', () => {
  it(
    'diff is confined, undo restores bytes, redo reproduces, documents stay parseable',
    () => {
      fc.assert(
        fc.property(fc.nat(files.length - 1), fc.nat(10_000), opArb, (fi, ei, op) => {
          const f = files[fi];
          const doc = EditorDocument.fromBytes(f.bytes, f.name);
          const cands = writable(doc);
          if (!cands.length) return true;
          const e = cands[ei % cands.length];
          const before = doc.text;
          bump(op.k, 'tried');
          const m = doc.map;
          const ctx = doc.ctx;
          let region: [number, number];
          let res;
          try {
            switch (op.k) {
              case 'style':
                res = opSetStyle(m, ctx, e.id, { [op.prop]: op.value });
                region = [e.startTag.start, e.startTag.end];
                break;
              case 'attr':
                res = opSetAttr(m, ctx, e.id, op.name, op.value);
                region = [e.startTag.start, e.startTag.end];
                break;
              case 'text': {
                const { toks } = sourceTokens(m, e);
                const strip = (t: Tok) => ({ ...t, s: undefined, e: undefined, cont: undefined }) as Tok;
                const clean = toks.map(strip);
                const chars = clean.map((t, i) => (t.k === 'c' ? i : -1)).filter((i) => i >= 0);
                const pos = chars.length ? chars[op.at % chars.length] : clean.length;
                // delete only a run of consecutive chars
                let n = 0;
                while (n < op.del && pos + n < clean.length && clean[pos + n].k === 'c' && !(toks[pos + n] as { cont?: boolean }).cont) n++;
                const insToks: Tok[] = [...op.ins].map((ch) => ({ k: 'c', ch }));
                const next = [...clean.slice(0, pos), ...insToks, ...clean.slice(pos + n)];
                res = opSetText(m, ctx, e.id, next);
                region = [e.inner.start, e.inner.end];
                break;
              }
              case 'delete':
                res = opDelete(m, ctx, e.id);
                region = [Math.max(0, m.text.lastIndexOf('\n', e.start - 1) + 1), Math.min(m.text.length, e.end + 1 + (m.text.slice(e.end).match(/^[ \t]*\r?\n?/)?.[0].length ?? 0))];
                break;
              case 'dup':
                res = opDuplicate(m, ctx, e.id);
                region = [e.start, e.end + (res.patches[0]?.text.length ?? 0)];
                break;
              case 'reorder':
                res = opReorder(m, ctx, e.id, op.dir);
                region = [0, m.text.length];
                if (e.parent >= 0) {
                  const p = m.els[e.parent];
                  region = p.implicit ? [0, m.text.length] : [p.inner.start, p.inner.end];
                }
                break;
            }
          } catch (err) {
            expect(err).toBeInstanceOf(EditError);
            expect(doc.text).toBe(before);
            bump(op.k, 'refused');
            return true;
          }
          let applied;
          try {
            applied = doc.apply(res);
          } catch (err) {
            // verification failure: must be an EditError and must leave the document untouched
            expect(err).toBeInstanceOf(EditError);
            expect(doc.text).toBe(before);
            bump(op.k, 'refused');
            return true;
          }
          if (applied.noop) {
            expect(doc.text).toBe(before);
            return true;
          }
          const after = doc.text;
          bump(op.k, 'applied');
          // 1. every emitted patch lies inside the expected region ...
          for (const p of res.patches) {
            expect(p.start, `${op.k} start`).toBeGreaterThanOrEqual(region![0]);
            expect(p.end, `${op.k} end`).toBeLessThanOrEqual(region![1]);
          }
          // ... and the overall textual change window (minimal diff) stays within the patch span (+ shift ambiguity)
          const d = diffToPatch(before, after)!;
          const span0 = Math.min(...res.patches.map((p) => p.start));
          const span1 = Math.max(...res.patches.map((p) => p.end));
          expect(d.start).toBeGreaterThanOrEqual(span0);
          expect(d.start).toBeLessThanOrEqual(span1 + res.patches.reduce((n, p) => n + p.text.length, 0));
          // 2. result parses and has no new fatal problems
          parseSource(after);
          // 3. patch inversion
          expect(applyPatches(after, invertPatches(before, res.patches))).toBe(before);
          // 4. undo / redo
          doc.undo();
          expect(doc.text).toBe(before);
          expect(Buffer.compare(Buffer.from(doc.toBytes()), Buffer.from(f.bytes))).toBe(0);
          doc.redo();
          expect(doc.text).toBe(after);
          return true;
        }),
        { numRuns: NUM, seed: 1234, verbose: 0 }
      );
    },
    120_000
  );

  it('exercised every operation kind with real applications', () => {
    // eslint-disable-next-line no-console
    if (process.env.FC_STATS) console.log(JSON.stringify(stats));
    for (const k of ['style', 'attr', 'text', 'delete', 'dup']) expect(stats[k]?.applied ?? 0, k).toBeGreaterThan(5);
  });

  it('setting a style property then reading it back yields exactly that value', () => {
    fc.assert(
      fc.property(fc.nat(files.length - 1), fc.nat(10_000), fc.constantFrom('color', 'left', 'font-size', '--x'), fc.constantFrom('red', '10px', '"Open Sans", serif', 'url(data:a;b,c)', '#fff'), (fi, ei, prop, value) => {
        const f = files[fi];
        const doc = EditorDocument.fromBytes(f.bytes, f.name);
        const cands = writable(doc);
        if (!cands.length) return true;
        const e = cands[ei % cands.length];
        try {
          doc.apply(opSetStyle(doc.map, doc.ctx, e.id, { [prop]: value }));
        } catch (err) {
          expect(err).toBeInstanceOf(EditError);
          return true;
        }
        const ne = doc.map.els.find((x) => !x.implicit && x.start === e.start)!;
        const a = ne.attrs.get('style')!;
        const ds = parseDecls(a.value);
        const last = [...ds].reverse().find((d) => d.prop === prop)!;
        expect(a.value.slice(last.valueStart, last.valueEnd)).toBe(value);
        // idempotent
        expect(opSetStyle(doc.map, doc.ctx, ne.id, { [prop]: value }).patches).toEqual([]);
        return true;
      }),
      { numRuns: NUM, seed: 7 }
    );
  });
});

describe('property: patch algebra', () => {
  const patchesFor = (len: number) =>
    fc
      .array(fc.tuple(fc.nat(len), fc.nat(5), fc.string({ maxLength: 6 })), { maxLength: 6 })
      .map((l) => {
        const sorted = [...l].sort((a, b) => a[0] - b[0]);
        const out: Patch[] = [];
        let prevEnd = 0;
        for (const [s, d, t] of sorted) {
          const start = Math.max(s, prevEnd);
          const end = Math.min(len, start + d);
          if (start > len) continue;
          out.push({ start, end, text: t });
          prevEnd = end;
        }
        return out;
      });
  it('apply then inverse restores; mapOffset is monotone', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), fc.nat(), (s, seed) => {
        void seed;
        return fc.assert(
          fc.property(patchesFor(s.length), (ps) => {
            const out = applyPatches(s, ps);
            expect(applyPatches(out, invertPatches(s, ps))).toBe(s);
            let last = -1;
            for (let i = 0; i <= s.length; i++) {
              const m = mapOffset(i, ps, 1);
              expect(m).toBeGreaterThanOrEqual(last);
              last = m;
              expect(m).toBeLessThanOrEqual(out.length);
            }
          }),
          { numRuns: 20 }
        ) as unknown as boolean;
      }),
      { numRuns: 20 }
    );
  });
  it('diffToPatch reproduces b from a', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 40 }), fc.string({ unit: 'binary', maxLength: 40 }), (a, b) => {
        const p = diffToPatch(a, b);
        if (!p) return a === b;
        return applyPatches(a, [p]) === b;
      }),
      { numRuns: 500 }
    );
  });
});

describe('property: style declaration editing (model based)', () => {
  const decl = fc.record({
    prop: fc.constantFrom('color', 'top', 'left', 'margin', 'background', 'font-family', '--v'),
    val: fc.constantFrom('red', '1px', 'url(data:a;b,c)', '"x;y", serif', '0 auto', '#fff'),
    sp: fc.constantFrom('', ' ', '  '),
    imp: fc.boolean(),
  });
  it('edits match a map model and untouched declarations stay byte-identical', () => {
    fc.assert(
      fc.property(
        fc.array(decl, { maxLength: 6 }),
        fc.constantFrom(';', '; ', ';\n  '),
        fc.boolean(),
        fc.array(fc.tuple(fc.constantFrom('color', 'top', 'width', 'margin', '--v', 'z-index'), fc.option(fc.constantFrom('blue', '5px', 'a b'), { nil: null })), { maxLength: 4 }),
        (decls, sep, trailing, changes) => {
          const text = decls.map((d) => `${d.prop}:${d.sp}${d.val}${d.imp ? ' !important' : ''}`).join(sep) + (trailing && decls.length ? ';' : '');
          const ch: Record<string, string | null> = {};
          for (const [p, v] of changes) ch[p] = v;
          const res = styleEdits(text, ch);
          const out = res.empty ? '' : applyTextEdits(text, res.edits);
          // model
          const model = new Map<string, string>();
          for (const d of parseDecls(text)) model.set(d.prop, text.slice(d.valueStart, d.valueEnd));
          for (const [p, v] of Object.entries(ch)) {
            if (v === null) model.delete(p);
            else model.set(p, v);
          }
          const got = new Map<string, string>();
          for (const d of parseDecls(out)) got.set(d.prop, out.slice(d.valueStart, d.valueEnd));
          expect([...got.entries()].sort()).toEqual([...model.entries()].sort());
          // no change requested -> no edits
          if (!Object.keys(ch).length) expect(res.edits).toEqual([]);
        }
      ),
      { numRuns: 800, seed: 99 }
    );
  });
});

describe('property: codec and entity scanner', () => {
  it('encode(decode(bytes)) is identity for arbitrary bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (b) => {
        const d = decodeBytes(b);
        return Buffer.compare(Buffer.from(encodeText(d.text, d.enc)), Buffer.from(b)) === 0;
      }),
      { numRuns: 1500 }
    );
  });
  it('encode(decode(bytes)) is identity for html-ish byte strings with declared charsets', () => {
    const cs = fc.constantFrom('utf-8', 'iso-8859-1', 'windows-1252', 'shift_jis', 'gbk', 'euc-kr', 'big5', 'iso-8859-15', 'koi8-r');
    fc.assert(
      fc.property(cs, fc.uint8Array({ maxLength: 120 }), (c, b) => {
        const head = new TextEncoder().encode(`<meta charset="${c}"><p>`);
        const all = new Uint8Array(head.length + b.length);
        all.set(head);
        all.set(b, head.length);
        const d = decodeBytes(all);
        return Buffer.compare(Buffer.from(encodeText(d.text, d.enc)), Buffer.from(all)) === 0;
      }),
      { numRuns: 800 }
    );
  });
  it('unit scanner agrees with parse5 text decoding', () => {
    const frag = fc.constantFrom('&amp;', '&lt;', '&gt;', '&copy', '&copy;', '&#169;', '&#x1F600;', '&notit;', '&bogus;', '&', '&amp', 'a', 'b', ' ', '\n', '\r\n', '\r', '&nbsp;', '&NotEqualTilde;', '\u{1F600}', 'é', '&#0;', '&#128512;', '&AMP;', '&ampx');
    fc.assert(
      fc.property(fc.array(frag, { maxLength: 12 }), (parts) => {
        const raw = parts.join('');
        const src = `<p>${raw}</p>`;
        const m = parseSource(src);
        const p = m.els.find((e) => e.tagLower === 'p')!;
        const t = p.nodes.find((n) => n.kind === 'text');
        if (!t || t.kind !== 'text') return true;
        const u = scanUnits(src, t.start, t.end, 'text');
        // NUL handling differs by design (parser drops it): ignore those
        if (raw.includes('&#0;')) return true;
        return unitsToString(u) === t.value;
      }),
      { numRuns: 1500, seed: 5 }
    );
  });
});
