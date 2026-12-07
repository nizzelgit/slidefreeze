import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';
import { CORPUS_DIR, corpusFiles } from './_helpers';
import { EditorDocument } from '../src/core/document';
import { buildEditSrcdoc, buildPreviewSrcdoc, type BootConfig } from '../src/canvas/inject';
import { findAssetRefs, findCssUrls, isRelativeRef, parseSrcset, rewriteCss, urlPatches, ownBase, isAbsoluteUrl } from '../src/canvas/assetrefs';
import { applyPatches } from '../src/core/patch';

type P5Node = DefaultTreeAdapterMap['node'];
type P5Element = DefaultTreeAdapterMap['element'];

const boot: BootConfig = { token: 'tok', neutralize: true, live: false, slides: [], deckMode: 'auto', restore: { slide: 0, scroll: [0, 0], selectId: null } };
const DOC_URL = 'http://127.0.0.1:5555/d/0123456789abcdef0123456789abcdef/deck.html';
const enc = (s: string) => new TextEncoder().encode(s);
const docOf = (s: string) => EditorDocument.fromBytes(enc(s), 'x.html');

/** remove exactly what the canvas copy inserts: our <base>, the editor script, ids */
function stripInsertions(s: string): string {
  return s
    .replace(/<base data-wysiwyg-ui href="[^"]*">/, '')
    .replace(/<script data-wysiwyg-ui>[\s\S]*?<\/script>/, '')
    .replace(/ data-wysiwyg-id="\d+"/g, '')
    .replace(/data-wysiwyg-disabled-/g, '');
}

/** the element a browser takes its base URL from: the first <base> with href in tree order (not in <template>) */
function effectiveBase(html: string): P5Element | null {
  const doc = parse(html);
  const stack: P5Node[] = [doc];
  const order: P5Element[] = [];
  const walk = (n: P5Node) => {
    if ('tagName' in n) order.push(n);
    if ('childNodes' in n) for (const c of n.childNodes) walk(c as P5Node);
  };
  walk(stack[0]);
  return order.find((e) => e.tagName === 'base' && e.namespaceURI === 'http://www.w3.org/1999/xhtml' && e.attrs.some((a) => a.name === 'href')) ?? null;
}
const attr = (e: P5Element | null, n: string) => e?.attrs.find((a) => a.name === n)?.value ?? null;

describe('relative references', () => {
  it('classifies URLs', () => {
    for (const u of ['img/a.png', './a.png', '../a.png', 'a b.png', 'bild.png?x=1#y', 'css/deck.css']) expect(isRelativeRef(u), u).toBe(true);
    for (const u of ['', '  ', '#frag', '/root.png', '//cdn.example/x.js', 'https://x/y.png', 'data:image/png;base64,AA', 'blob:http://x/1', 'javascript:void 0', 'mailto:a@b', 'C:/x.png', '{{ img }}', '${src}']) expect(isRelativeRef(u), u).toBe(false);
    expect(isAbsoluteUrl('https://cdn/')).toBe(true);
    expect(isAbsoluteUrl('//cdn/')).toBe(true);
    expect(isAbsoluteUrl('sub/')).toBe(false);
  });

  it('finds url() and @import in CSS, skipping comments and other strings', () => {
    const css = `@import "a.css"; @import url(b.css); /* url(c.png) */ .x{background:url( 'd.png' ) ; content:"url(e.png)"} .y{src:url(f.woff2) format("woff2")} .z{b:url("g\\"h.png")}`;
    const got = findCssUrls(css).map((u) => [u.url, u.isImport, u.quoted]);
    expect(got).toEqual([['a.css', true, true], ['b.css', true, false], ['d.png', false, true], ['f.woff2', false, false], ['g"h.png', false, true]]);
    for (const u of findCssUrls(css)) if (!u.url.includes('"')) expect(css.slice(u.start, u.end)).toBe(u.url);
    expect(rewriteCss('a{b:url(x.png)} @import "y.css";', (u) => (u === 'x.png' ? 'data:image/png;base64,QUJD' : null))).toBe('a{b:url(data:image/png;base64,QUJD)} @import "y.css";');
  });

  it('parses srcset candidates', () => {
    expect(parseSrcset('a.png 1x, b.png 2x').map((c) => c.url)).toEqual(['a.png', 'b.png']);
    expect(parseSrcset('a.png, b.png 300w').map((c) => c.url)).toEqual(['a.png', 'b.png']);
    expect(parseSrcset('  data:image/png;base64,AA== 1x ,c.png').map((c) => c.url)).toEqual(['data:image/png;base64,AA==', 'c.png']);
  });

  it('lists the static references of the fixture deck', () => {
    const bytes = readFileSync(join(CORPUS_DIR, 'assets-deck', 'deck.html'));
    const doc = EditorDocument.fromBytes(new Uint8Array(bytes), 'deck.html');
    const refs = findAssetRefs(doc.map);
    expect(refs.map((r) => r.url).sort()).toEqual(['css/deck.css', 'img/bg.png', 'img/bg.png', 'img/bild.png', 'img/bild.png', 'img/bild.png', 'js/app.js'].sort());
    for (const r of refs) expect(doc.text.slice(r.start, r.end)).toBe(r.url);
    expect(refs.find((r) => r.url === 'css/deck.css')!.as).toBe('css');
  });

  it('ignores navigation targets and refs inside scripts', () => {
    const d = docOf('<a href="page2.html">x</a><form action="post.php"></form><script>var i = "img/x.png";</script><img src="ok.png">');
    expect(findAssetRefs(d.map).map((r) => r.url)).toEqual(['ok.png']);
  });

  it('replaces static references in the canvas copy only (data: URLs)', () => {
    const src = `<link rel=stylesheet href=css/a.css><style>.a{background:url(img/a.png)}</style><img src="img/a.png" srcset="img/a.png 1x, img/b.png 2x"><p style="background:url('img/a.png')">t</p><img src="x&amp;y.png">`;
    const d = docOf(src);
    const urls = new Map([['css/a.css', 'data:text/css;base64,QQ=='], ['img/a.png', 'data:image/png;base64,QUJD'], ['img/b.png', 'data:image/png;base64,REVG'], ['x&y.png', 'data:image/png;base64,WFk=']]);
    const out = buildPreviewSrcdoc(d.map, { urls });
    expect(out).toContain('<link rel=stylesheet href="data:text/css;base64,QQ==">');
    expect(out).toContain('url(data:image/png;base64,QUJD)}</style>');
    expect(out).toContain('<img src="data:image/png;base64,QUJD" srcset="data:image/png;base64,QUJD 1x, data:image/png;base64,REVG 2x">');
    expect(out).toContain(`url('data:image/png;base64,QUJD')`);
    expect(out).toContain('src="x&amp;y.png"'); // entity-encoded value: left alone rather than patched inexactly
    expect(d.text).toBe(src);
    expect(new TextDecoder().decode(d.toBytes())).toBe(src);
  });

  it('cannot break out of a <style> element or an attribute with a hostile replacement', () => {
    const d = docOf(`<style>.a{background:url(a.png)}</style><img src="a.png">`);
    const out = applyPatches(d.text, urlPatches(d.map, new Map([['a.png', 'x</style><script>alert(1)</script>"']])));
    expect(out.toLowerCase()).not.toContain('</style><script>');
    expect(out).not.toContain('"<script');
    expect(out).toContain('src="x&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;&quot;"');
  });
});

describe('<base> in the canvas copy', () => {
  const cases: [string, string][] = [
    ['full document', '<!doctype html>\n<html>\n<head>\n<title>t</title>\n</head>\n<body><img src="a.png"></body>\n</html>\n'],
    ['no <head>', '<!doctype html><html><body><img src="a.png"></body></html>'],
    ['no <html>/<head>', '<!doctype html><title>x</title><img src="a.png">'],
    ['doctype only', '<!doctype html>'],
    ['fragment', '<p>hello <img src="a.png"></p>'],
    ['empty', ''],
    ['comment before doctype', '<!-- c --><!DOCTYPE html><html><head></head><body><img src="a.png"></body></html>'],
    ['CRLF', '<!doctype html>\r\n<html>\r\n<head>\r\n<meta charset="utf-8">\r\n</head>\r\n<body>\r\n<img src="a.png">\r\n</body>\r\n</html>\r\n'],
    ['uppercase', '<!DOCTYPE HTML><HTML><HEAD><TITLE>x</TITLE></HEAD><BODY><IMG SRC="a.png"></BODY></HTML>'],
    ['head attrs', '<!doctype html><html lang="de"><head data-x="1"><link rel="stylesheet" href="a.css"></head><body></body></html>'],
    ['base in template only', '<!doctype html><head><template><base href="https://evil/"></template></head><body></body>'],
  ];
  for (const [name, src] of cases) {
    it(`edit and preview copies point at the document folder: ${name}`, () => {
      const d = docOf(src);
      for (const out of [buildEditSrcdoc(d.map, boot, { baseHref: DOC_URL }), buildPreviewSrcdoc(d.map, { baseHref: DOC_URL })]) {
        expect(out.match(/<base data-wysiwyg-ui/g)?.length).toBe(1);
        expect(stripInsertions(out)).toBe(d.text);
        const b = effectiveBase(out);
        expect(attr(b, 'href')).toBe(DOC_URL);
        expect(attr(b, 'data-wysiwyg-ui')).toBe('');
      }
      // never saved
      expect(new TextDecoder().decode(d.toBytes())).toBe(src);
      expect(d.text).not.toContain('wysiwyg');
    });
  }

  it('resolves the document’s own relative <base> against its folder', () => {
    const src = '<!doctype html><html><head><meta charset="utf-8"><base href="sub/dir/" target="_blank"></head><body><img src="a.png"></body></html>';
    const d = docOf(src);
    const out = buildPreviewSrcdoc(d.map, { baseHref: DOC_URL });
    const b = effectiveBase(out);
    expect(attr(b, 'href')).toBe('http://127.0.0.1:5555/d/0123456789abcdef0123456789abcdef/sub/dir/');
    expect(out).toContain('<base href="sub/dir/" target="_blank">'); // the document's own element is untouched (target still applies)
    expect(stripInsertions(out)).toBe(src);
    expect(ownBase(d.map)?.href).toBe('sub/dir/');
  });

  it('leaves an absolute <base> alone', () => {
    for (const href of ['https://cdn.example.com/deck/', '//cdn.example.com/deck/', 'file:///C:/decks/']) {
      const src = `<!doctype html><html><head><base href="${href}"></head><body><img src="a.png"></body></html>`;
      const d = docOf(src);
      // the only insertion is the sandbox compatibility script (history/storage), no <base>
      expect(stripInsertions(buildPreviewSrcdoc(d.map, { baseHref: DOC_URL }))).toBe(src);
      expect(buildPreviewSrcdoc(d.map, { baseHref: DOC_URL })).not.toContain('<base data-wysiwyg-ui');
      expect(stripInsertions(buildEditSrcdoc(d.map, boot, { baseHref: DOC_URL }))).toBe(src);
      expect(buildEditSrcdoc(d.map, boot, { baseHref: DOC_URL })).not.toContain('<base data-wysiwyg-ui');
    }
  });

  it('escapes the href', () => {
    const d = docOf('<p>x</p>');
    const out = buildPreviewSrcdoc(d.map, { baseHref: 'http://127.0.0.1:1/d/t/a"b&c.html' });
    expect(out).toContain('href="http://127.0.0.1:1/d/t/a&quot;b&amp;c.html"');
  });

  it('without assets the copies are exactly as before', () => {
    const d = docOf('<!doctype html><html><head></head><body><img src="a.png"></body></html>');
    // preview: the document as written plus the sandbox compatibility script, which takes its own element out again
    expect(stripInsertions(buildPreviewSrcdoc(d.map))).toBe(d.text);
    expect(buildPreviewSrcdoc(d.map).match(/<script data-wysiwyg-ui>/g)?.length).toBe(1);
    expect(buildPreviewSrcdoc(d.map, null)).toBe(buildPreviewSrcdoc(d.map));
    expect(buildEditSrcdoc(d.map, boot, {})).toBe(buildEditSrcdoc(d.map, boot));
  });

  for (const f of corpusFiles()) {
    if (f.bytes.length > 400_000) continue;
    it(`our <base> decides relative URLs and is never saved: ${f.name}`, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      const own = ownBase(doc.map);
      const out = buildEditSrcdoc(doc.map, boot, { baseHref: DOC_URL });
      expect(stripInsertions(out)).toBe(doc.text);
      if (own && isAbsoluteUrl(own.href)) {
        expect(out).not.toContain('<base data-wysiwyg-ui');
      } else {
        expect(attr(effectiveBase(out), 'data-wysiwyg-ui')).toBe('');
      }
      expect(Buffer.compare(Buffer.from(doc.toBytes()), Buffer.from(f.bytes))).toBe(0);
    });
  }
});
