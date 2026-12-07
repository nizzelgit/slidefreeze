import { describe, it, expect } from 'vitest';
import { byAttr, byTag, docOf } from './_ops-helpers';
import { opReplaceImage } from '../src/core/ops';
import { attrEditNeedsReload, hasScripts, isScriptReadAttr, repeatInfo } from '../src/core/scripted';
import { variableUses } from '../src/core/stylesheets';
import { buildEditSrcdoc, buildPreviewSrcdoc, sandboxShim, wrapperAliases } from '../src/canvas/inject';
import type { EditorDocument } from '../src/core/document';
import type { OpResult } from '../src/core/ops';

const boot = { token: 'tok', neutralize: true, live: false, slides: [], deckMode: 'auto' as const, restore: { slide: 0, scroll: [0, 0] as [number, number], selectId: null } };

function apply(doc: EditorDocument, res: OpResult): string {
  doc.apply(res);
  return doc.text;
}

describe('replace image', () => {
  const URL = 'data:image/png;base64,AAAA';
  it('writes src on a plain image and drops a stale srcset', () => {
    const d = docOf('<p><img src="a.png" srcset="a.png 1x, b.png 2x" alt="x"></p>');
    expect(apply(d, opReplaceImage(d.map, d.ctx, byTag(d, 'img').id, URL))).toBe(`<p><img src="${URL}" alt="x"></p>`);
  });
  it('writes the lazy attribute instead of adding src next to it (the loader would put the old picture back)', () => {
    const d = docOf('<img data-src="https://example.com/old.jpg" alt="x">');
    expect(apply(d, opReplaceImage(d.map, d.ctx, byTag(d, 'img').id, URL))).toBe(`<img data-src="${URL}" alt="x">`);
  });
  it('updates src and the lazy attribute when both exist, and removes every candidate list', () => {
    const d = docOf('<img src="placeholder.gif" data-src="old.jpg" data-srcset="old.jpg 1x, old2.jpg 2x" srcset="p.gif 1x" class="lazyload">');
    expect(apply(d, opReplaceImage(d.map, d.ctx, byTag(d, 'img').id, URL))).toBe(`<img src="${URL}" data-src="${URL}" class="lazyload">`);
  });
  it('adds src when the image has no source at all', () => {
    const d = docOf('<img alt="x">');
    expect(apply(d, opReplaceImage(d.map, d.ctx, byTag(d, 'img').id, URL))).toBe(`<img alt="x" src="${URL}">`);
  });
});

describe('elements a template framework repeats', () => {
  it('finds the single root of an Alpine <template x-for> / x-if', () => {
    const d = docOf('<div><template x-for="f in facts"><div id="card"><h3 id="in">t</h3></div></template><template x-if="open"><p id="p">x</p></template><template><b id="plain">y</b></template></div>');
    expect(repeatInfo(d.map, byAttr(d, 'card'))).toEqual({ kind: 'template-root', directive: 'x-for' });
    expect(repeatInfo(d.map, byAttr(d, 'p'))).toEqual({ kind: 'template-root', directive: 'x-if' });
    expect(repeatInfo(d.map, byAttr(d, 'in'))).toBeNull();
    expect(repeatInfo(d.map, byAttr(d, 'plain'))).toBeNull();
  });
  it('finds a Vue v-for element', () => {
    const d = docOf('<ul><li id="a" v-for="i in items">{{ i }}</li><li id="b">x</li></ul>');
    expect(repeatInfo(d.map, byAttr(d, 'a'))).toEqual({ kind: 'loop', directive: 'v-for' });
    expect(repeatInfo(d.map, byAttr(d, 'b'))).toBeNull();
  });
  it('looks through <transition>: the only element of a <template v-for> is the pattern of the whole list', () => {
    const d = docOf('<div><template v-for="s in slides"><transition name="fade"><section id="sec"><h2 id="h">t</h2></section></transition></template>'
      + '<transition v-for="x in xs"><p id="w">B</p></transition>'
      + '<template v-for="y in ys"><i id="one">1</i><i id="two">2</i></template>'
      + '<template v-for="z in zs"><b id="solo">1</b></template>'
      + '<transition><b id="free">C</b></transition>'
      + '<template v-for="q in qs"><em id="first">1</em><keep-alive><u id="kept">2</u></keep-alive></template></div>');
    expect(repeatInfo(d.map, byAttr(d, 'sec'))).toEqual({ kind: 'template-root', directive: 'v-for' });
    expect(repeatInfo(d.map, byAttr(d, 'h'))).toBeNull();
    expect(repeatInfo(d.map, byAttr(d, 'w'))).toEqual({ kind: 'template-root', directive: 'v-for' });
    expect(repeatInfo(d.map, byAttr(d, 'solo'))).toEqual({ kind: 'template-root', directive: 'v-for' });
    // one of several elements of the template: deleting it leaves the list in place
    expect(repeatInfo(d.map, byAttr(d, 'one'))).toBeNull();
    expect(repeatInfo(d.map, byAttr(d, 'free'))).toBeNull();
    expect(repeatInfo(d.map, byAttr(d, 'kept'))).toEqual({ kind: 'loop', directive: 'v-for' });
  });
});

describe('attributes a script reads', () => {
  it('classifies data-* and framework directives, not what the browser renders itself', () => {
    for (const n of ['data-x', 'data-background-gradient', 'x-data', 'v-if', ':class', '@click', 'ng-model']) expect(isScriptReadAttr(n), n).toBe(true);
    for (const n of ['class', 'id', 'title', 'href', 'src', 'alt', 'width', 'xlink:href', 'viewBox', 'aria-label', 'style']) expect(isScriptReadAttr(n), n).toBe(false);
  });
  it('needs a reload only when the document runs a script', () => {
    const plain = docOf('<p data-note="x" id="p">t</p><script type="application/json">{"a":1}</script><template><script>var t</script></template><script></script>');
    expect(hasScripts(plain.map)).toBe(false);
    expect(attrEditNeedsReload(plain.map, 'data-note')).toBe(false);
    for (const s of ['<script>var a = 1</script>', '<script src="deck.js"></script>', '<script type="module">import "./x.js"</script>']) {
      const d = docOf('<p data-note="x">t</p>' + s);
      expect(hasScripts(d.map), s).toBe(true);
      expect(attrEditNeedsReload(d.map, 'data-note')).toBe(true);
      expect(attrEditNeedsReload(d.map, 'title')).toBe(false);
    }
  });
});

describe('uses of a CSS variable', () => {
  it('counts stylesheets, style attributes and inline scripts', () => {
    const d = docOf('<style>:root{--brand:#f00;--other:1px}h1{color:var(--brand)}p{border:1px solid var( --brand , red)}</style><h1 style="background:var(--brand)">t</h1>' +
      '<script>tailwind.config = { colors: { brand: "var(--brand)" } }</script><script src="x.js"></script>');
    expect(variableUses(d.map, '--brand')).toBe(4);
    expect(variableUses(d.map, '--other')).toBe(0);
    // --brand-soft must not count as --brand
    const e = docOf('<style>:root{--brand:#f00;--brand-soft:#fee}a{color:var(--brand-soft)}</style>');
    expect(variableUses(e.map, '--brand')).toBe(0);
  });
});

describe('canvas copy: wrapper components and the sandbox compatibility script', () => {
  it('lists renderless wrappers with their element children', () => {
    const d = docOf('<div id="app"><transition name="s"><section class="slide a" v-if="x"><p>t</p></section><section class="slide b" v-else></section></transition><keep-alive><my-view></my-view></keep-alive><p>x</p></div>');
    const al = wrapperAliases(d.map);
    const tr = byTag(d, 'transition'), ka = byTag(d, 'keep-alive');
    expect(Object.keys(al).map(Number).sort((a, b) => a - b)).toEqual([tr.id, ka.id]);
    expect(al[tr.id]).toEqual({ tag: 'transition', kids: [[byTag(d, 'section', 0).id, 'section', ['slide', 'a']], [byTag(d, 'section', 1).id, 'section', ['slide', 'b']]] });
    expect(al[ka.id].kids).toEqual([[byTag(d, 'my-view').id, 'my-view', []]]);
    expect(buildEditSrcdoc(d.map, boot)).toContain('"alias":{');
    expect(buildEditSrcdoc(docOf('<p>t</p>').map, boot)).not.toContain('"alias":{');
  });
  it('the shim is self-contained, cannot close its script element and is in both copies', () => {
    for (const s of [sandboxShim(true), sandboxShim(false)]) {
      expect(s.toLowerCase()).not.toContain('</script');
      expect(s).not.toContain('__WYSIWYG_SHIM_REMOVE__');
      expect(() => new Function(s)).not.toThrow();
    }
    const d = docOf('<!doctype html><html><head><title>t</title></head><body><p>x</p></body></html>');
    const pre = buildPreviewSrcdoc(d.map);
    expect(pre.startsWith('<!doctype html><html><head><script data-wysiwyg-ui>')).toBe(true);
    expect(pre.replace(/<script data-wysiwyg-ui>[\s\S]*?<\/script>/, '')).toBe(d.text);
    expect(buildEditSrcdoc(d.map, boot)).toContain('replaceState');
    expect(d.text).not.toContain('replaceState');
  });
  it('History and storage behave like a tab when the browser refuses (simulated opaque origin)', () => {
    const calls: unknown[][] = [];
    class History {
      _s: unknown = null;
      get state() { return this._s; }
      replaceState(s: unknown, t: string, url?: string) { if (url !== undefined && !String(url).startsWith('about:srcdoc')) throw new Error('SecurityError'); calls.push(['replace', s, url]); this._s = s; }
      pushState(s: unknown, t: string, url?: string) { if (url !== undefined) throw new Error('SecurityError'); calls.push(['push', s, url]); this._s = s; }
    }
    const history = new History();
    const win: Record<string, unknown> = { History, history, addEventListener() {} };
    for (const n of ['localStorage', 'sessionStorage']) Object.defineProperty(win, n, { configurable: true, get() { throw new Error('SecurityError'); } });
    new Function('window', 'document', 'location', 'history', sandboxShim(false))(win, {}, { href: 'about:srcdoc' }, history);
    // hash URL: kept on the document's own address
    history.replaceState({ n: 1 }, '', '#3');
    expect(calls.pop()).toEqual(['replace', { n: 1 }, 'about:srcdoc#3']);
    // a URL the browser refuses in every form: the state is still stored
    history.pushState({ n: 2 }, '', '/other?page=2');
    expect(calls.pop()).toEqual(['push', { n: 2 }, undefined]);
    expect(history.state).toEqual({ n: 2 });
    history.replaceState({ n: 3 }, '');
    expect(history.state).toEqual({ n: 3 });
    const ls = win.localStorage as Storage;
    ls.setItem('a', '1');
    (ls as unknown as Record<string, string>).b = '2';
    expect([ls.getItem('a'), ls.getItem('b'), ls.length, ls.key(1), (ls as unknown as Record<string, string>).a, ls.getItem('nope')]).toEqual(['1', '2', 2, 'b', '1', null]);
    ls.removeItem('a');
    expect(ls.length).toBe(1);
    expect(Object.keys(ls)).toEqual(['b']);
    expect(win.sessionStorage).not.toBe(win.localStorage);
  });
});
