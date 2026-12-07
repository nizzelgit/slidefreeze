import { describe, expect, it } from 'vitest';
import { EditorDocument } from '../src/core/document';
import { applyPatches } from '../src/core/patch';
import { runtimeMovePatches } from '../src/core/scriptmove';

const html = (js: string) => `<!doctype html><svg id="s"><g id="g"></g></svg><script>\n${js}\n</script>`;
const load = (js: string) => EditorDocument.fromBytes(new TextEncoder().encode(html(js))).map;

const MARKS = `
g.appendChild(el('path',{d:smooth([[560,92],[600,152]])}));
[[520,92,'Übergangsphase','var(--symp)',-1],
 [845,96,'Austreibung','var(--symp)',-1],
 [700,182,'gehalten','var(--ventral)',1]
].forEach(([x,y,t,c,dir])=>{ g.appendChild(el('circle',{cx:x,cy:y,r:4})); g.appendChild(el('text',{x:x,y:y-14},t)); });
const pins = [[470,105,1],[62,376,2]];
`;

describe('runtimeMovePatches', () => {
  it('moves the data row behind a script-drawn label and leaves the rest of the file alone', () => {
    const map = load(MARKS);
    const r = runtimeMovePatches(map, { tag: 'text', x: 520, y: 78, text: 'Übergangsphase', dx: 10, dy: -5.5 });
    expect(Array.isArray(r)).toBe(true);
    const out = applyPatches(map.text, r as never);
    expect(out).toContain("[530,86.5,'Übergangsphase','var(--symp)',-1]");
    expect(out).toContain("[845,96,'Austreibung'");
    expect(out).toContain('[[560,92],[600,152]]');
  });

  it('finds the same row from the dot (no text)', () => {
    const map = load(MARKS);
    const r = runtimeMovePatches(map, { tag: 'circle', x: 845, y: 96, text: '', dx: 1, dy: 2 });
    expect(applyPatches(map.text, r as never)).toContain("[846,98,'Austreibung'");
  });

  it('matches rows whose label is a number', () => {
    const map = load(MARKS);
    const r = runtimeMovePatches(map, { tag: 'text', x: 470, y: 109.5, text: '1', dx: 4, dy: 4 });
    expect(applyPatches(map.text, r as never)).toContain('[474,109,1]');
  });

  it('refuses when nothing in the scripts matches', () => {
    const r = runtimeMovePatches(load(MARKS), { tag: 'text', x: 1, y: 2, text: 'nope', dx: 1, dy: 1 });
    expect(Array.isArray(r)).toBe(false);
  });

  it('refuses to guess between identical rows', () => {
    const r = runtimeMovePatches(load('const a=[[10,20,"x"],[10,20,"x"]];'), { tag: 'text', x: 10, y: 20, text: 'x', dx: 1, dy: 1 });
    expect(Array.isArray(r)).toBe(false);
  });
});
