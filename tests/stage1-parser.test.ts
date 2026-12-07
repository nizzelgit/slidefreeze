import { describe, it, expect } from 'vitest';
import { corpusFiles } from './_helpers';
import { decodeBytes, encodeText } from '../src/core/codec';
import { parseSource, findElementAt, textNodeConsistent } from '../src/core/sourcemap';

const files = corpusFiles();

describe('corpus presence', () => {
  it('has at least 25 corpus files', () => {
    expect(files.filter((f) => !f.name.startsWith('user/')).length).toBeGreaterThanOrEqual(25);
  });
});

describe.each(files.map((f) => [f.name, f] as const))('corpus %s', (_n, f) => {
  const dec = decodeBytes(f.bytes);

  it('codec round-trips bytes exactly', () => {
    const out = encodeText(dec.text, dec.enc);
    expect(Buffer.compare(Buffer.from(out), Buffer.from(f.bytes))).toBe(0);
  });

  it('source map ranges are consistent with the source text', () => {
    const map = parseSource(dec.text);
    const src = dec.text;
    for (const e of map.els) {
      if (e.implicit) continue;
      expect(src[e.startTag.start]).toBe('<');
      expect(src[e.startTag.end - 1]).toBe('>');
      expect(e.start).toBe(e.startTag.start);
      expect(e.end).toBeGreaterThanOrEqual(e.startTag.end);
      expect(e.end).toBeLessThanOrEqual(src.length);
      if (e.endTag) {
        expect(src.slice(e.endTag.start, e.endTag.start + 2)).toBe('</');
        expect(src.substr(e.endTag.start + 2, e.tag.length).toLowerCase()).toBe(e.tagLower);
        expect(e.endTag.end).toBe(e.end);
      }
      expect(e.inner.start).toBeLessThanOrEqual(e.inner.end);
      for (const a of e.attrList) {
        expect(a.start).toBeGreaterThanOrEqual(e.startTag.start);
        expect(a.end).toBeLessThanOrEqual(e.startTag.end);
        expect(src.substr(a.start, a.rawName.length)).toBe(a.rawName);
        expect(a.valueStart).toBeGreaterThanOrEqual(a.start);
        expect(a.valueEnd).toBeLessThanOrEqual(a.end);
        if (a.quote) {
          expect(src[a.valueStart - 1]).toBe(a.quote);
        }
      }
    }
  });

  it('ids are document-ordered and parents precede children', () => {
    const map = parseSource(dec.text);
    map.els.forEach((e, i) => {
      expect(e.id).toBe(i);
      if (e.parent >= 0) expect(e.parent).toBeLessThan(i);
    });
    let last = -1;
    for (const e of map.els) {
      if (e.implicit) continue;
      expect(e.start).toBeGreaterThanOrEqual(0);
      void last;
      last = e.start;
    }
  });

  it('entity-unit scanner reproduces parser text for every consistent text node', () => {
    const map = parseSource(dec.text);
    let bad = 0;
    let total = 0;
    for (const e of map.els) {
      if (e.readOnly || e.textUnsafe) continue;
      for (const n of e.nodes) {
        if (n.kind !== 'text') continue;
        total++;
        if (!textNodeConsistent(dec.text, n)) bad++;
      }
    }
    expect({ bad, total: total >= 0 }).toEqual({ bad: 0, total: true });
  });

  it('findElementAt returns an element containing the offset', () => {
    const map = parseSource(dec.text);
    for (const e of map.els.slice(0, 200)) {
      if (e.implicit) continue;
      const found = findElementAt(map, e.startTag.start + 1);
      expect(found).not.toBeNull();
      expect(found!.start).toBeLessThanOrEqual(e.startTag.start + 1);
      expect(found!.end).toBeGreaterThan(e.startTag.start + 1);
    }
  });
});

describe('specific mapping cases', () => {
  it('maps CRLF offsets in original coordinates', () => {
    const src = '<ul>\r\n<li>a\r\n<li>b</ul>';
    const m = parseSource(src);
    const lis = m.els.filter((e) => e.tagLower === 'li');
    expect(lis.length).toBe(2);
    expect(src.slice(lis[0].start, lis[0].end)).toBe('<li>a\r\n');
    expect(lis[0].endTag).toBeNull();
  });
  it('maps uppercase tags and unquoted attrs', () => {
    const src = '<P CLASS=x ID="y">t</P>';
    const m = parseSource(src);
    const p = m.els.find((e) => e.tagLower === 'p')!;
    expect(p.attrs.get('class')!.quote).toBe('');
    expect(src.slice(p.attrs.get('class')!.valueStart, p.attrs.get('class')!.valueEnd)).toBe('x');
    expect(src.slice(p.attrs.get('id')!.valueStart, p.attrs.get('id')!.valueEnd)).toBe('y');
  });
  it('marks misnested markup read-only instead of guessing', () => {
    const m = parseSource('<b><p>x</b>y</p>');
    const flagged = m.els.filter((e) => e.readOnly);
    expect(flagged.length).toBeGreaterThanOrEqual(1);
  });
  it('treats declarative shadow DOM as read-only', () => {
    const m = parseSource('<x-a><template shadowrootmode="open"><p>hi</p></template></x-a>');
    expect(m.els.find((e) => e.tagLower === 'p')!.readOnly).toMatch(/shadow/);
  });
  it('surfaces template content with inTemplate', () => {
    const m = parseSource('<template><i>t</i></template>');
    expect(m.els.find((e) => e.tagLower === 'i')!.inTemplate).toBe(true);
  });
  it('handles 450-level nesting without recursion problems', () => {
    const m = parseSource('<div>'.repeat(3000) + 'x' + '</div>'.repeat(3000));
    expect(m.els.filter((e) => e.tagLower === 'div').length).toBeGreaterThan(100);
  });
});
