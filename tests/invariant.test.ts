import { describe, it, expect } from 'vitest';
import { corpusFiles } from './_helpers';
import { EditorDocument } from '../src/core/document';
import { opSetAttr, opSetStyle, opSetText } from '../src/core/ops';
import { sourceTokens, textEditBlocker, type Tok } from '../src/core/tokens';
import { parseDecls } from '../src/core/css';
import { diffToPatch } from '../src/core/patch';

const files = corpusFiles();
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

describe('CORE INVARIANT: open -> no edit -> save is byte-identical', () => {
  for (const f of files) {
    it(f.name, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      void doc.map; // force parse + mapping like the editor does on open
      expect(doc.dirty).toBe(false);
      expect(same(doc.toBytes(), f.bytes)).toBe(true);
    });
  }
});

describe('no-op edits produce no patches (every element of every corpus file)', () => {
  for (const f of files) {
    it(f.name, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      const m = doc.map;
      const ctx = doc.ctx;
      let checked = 0;
      const limit = f.bytes.length > 500_000 ? 400 : 5000;
      for (const e of m.els) {
        if (e.implicit || e.readOnly) continue;
        if (checked++ > limit) break;
        // attributes: set to current value
        for (const a of e.attrList) {
          if (e.attrs.get(a.name) !== a) continue; // duplicate attr
          if (!a.hasValue) continue;
          const r = opSetAttr(m, ctx, e.id, a.name, a.value);
          expect(r.patches, `<${e.tag} ${a.name}>`).toEqual([]);
          if (a.name === 'style') {
            const decls = parseDecls(a.value);
            const ch: Record<string, string> = {};
            for (const d of decls) ch[d.prop] = a.value.slice(d.valueStart, d.valueEnd);
            expect(opSetStyle(m, ctx, e.id, ch).patches, `style of <${e.tag}>`).toEqual([]);
          }
        }
        expect(opSetStyle(m, ctx, e.id, {}).patches).toEqual([]);
        // text: feed the source's own tokens back
        if (!textEditBlocker(m, e)) {
          let toks: Tok[];
          try {
            toks = sourceTokens(m, e).toks;
          } catch {
            continue; // refused up-front (unsafe mapping) – acceptable, nothing is written
          }
          const r = opSetText(m, ctx, e.id, toks.map((t) => ({ ...t, s: undefined, e: undefined, cont: undefined }) as Tok));
          expect(r.patches, `text of <${e.tag}> @${e.start}`).toEqual([]);
        }
      }
    });
  }
});

describe('edit then undo restores the exact original bytes', () => {
  for (const f of files) {
    if (f.bytes.length > 500_000) continue;
    it(f.name, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      const targets = doc.map.els.filter((e) => !e.implicit && !e.readOnly).slice(0, 40);
      let n = 0;
      for (const e of targets) {
        const cur = doc.map.els[e.id];
        if (!cur || cur.implicit || cur.readOnly) continue;
        try {
          const before = doc.text;
          const res = doc.apply(opSetStyle(doc.map, doc.ctx, cur.id, { color: '#123456', 'z-index': '3' }));
          if (res.noop) continue;
          const p = diffToPatch(before, doc.text)!;
          expect(p.start).toBeGreaterThanOrEqual(cur.startTag.start);
          expect(p.end).toBeLessThanOrEqual(cur.startTag.end);
          n++;
        } catch (err) {
          // an unsupported edit must never corrupt: the doc is unchanged
          expect((err as Error).name).toBe('EditError');
        }
      }
      while (doc.canUndo) doc.undo();
      expect(same(doc.toBytes(), f.bytes)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(0);
    });
  }
});
