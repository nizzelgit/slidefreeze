import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { byTag, docOf } from './_ops-helpers';
import { opReplaceImage } from '../src/core/ops';
import { encodeUrlLiteral, resolveBoundImage } from '../src/core/boundsrc';
import { EditError } from '../src/core/errors';
import { EditorDocument } from '../src/core/document';

const URL = 'data:image/png;base64,AAAA';

function replace(html: string, url = URL, n = 0): string {
  const d = docOf(html);
  const r = opReplaceImage(d.map, d.ctx, byTag(d, 'img', n).id, url);
  d.apply(r);
  return d.text;
}

function refusal(html: string, n = 0): string {
  const d = docOf(html);
  try {
    opReplaceImage(d.map, d.ctx, byTag(d, 'img', n).id, URL);
  } catch (e) {
    expect(e).toBeInstanceOf(EditError);
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
}

const vue = (data: string, img = '<img :src="cover" alt="c">') =>
  `<div id="app">${img}</div>\n<script>\nVue.createApp({\n  data() {\n    return {\n${data}\n    };\n  },\n}).mount('#app');\n</script>\n`;

describe('replace image bound by a framework (:src / v-bind:src / x-bind:src)', () => {
  it('rewrites the string literal of a Vue data() property, not the attribute', () => {
    const html = vue(`      cover: 'old.png',\n      n: 1,`);
    expect(replace(html)).toBe(html.replace(`'old.png'`, `'${URL}'`));
  });

  it('follows v-bind:src and x-bind:src too, and keeps the quote style of the literal', () => {
    const html = vue(`      cover: "old.png"`, '<img v-bind:src="cover">');
    expect(replace(html)).toBe(html.replace(`"old.png"`, `"${URL}"`));
    const alpine = `<div x-data="{ pic: 'a.png' }"><img x-bind:src="pic"></div>`;
    expect(replace(alpine)).toBe(`<div x-data="{ pic: '${URL}' }"><img x-bind:src="pic"></div>`);
  });

  it('resolves a const and a property path (the last name is the key)', () => {
    const html = `<img :src="assets.hero">\n<script>\nconst assets = { hero: 'h.jpg', logo: 'l.svg' };\n</script>`;
    expect(replace(html)).toBe(html.replace(`'h.jpg'`, `'${URL}'`));
    const c = `<img :src="img">\n<script>\nconst img = \`i.png\`;\ncreateApp({ data: () => ({ img }) })\n</script>`;
    expect(replace(c)).toBe(c.replace('`i.png`', '`' + URL + '`'));
  });

  it('rewrites a literal written in the binding itself, with the attribute quoting', () => {
    expect(replace(`<img :src="'img/a.png'">`)).toBe(`<img :src="'${URL}'">`);
    expect(replace(`<img :src='"img/a.png"'>`, 'x.png?a=1&b="2"')).toBe(`<img :src='"x.png?a=1&amp;b=\\"2\\""'>`);
    expect(replace(`<img :src="'img/a.png'">`, `it's`)).toBe(`<img :src="'it\\'s'">`);
  });

  it('escapes the URL for the literal (quotes, backslashes, </script>)', () => {
    expect(encodeUrlLiteral(`a'b\\c`, "'", '')).toBe(`a\\'b\\\\c`);
    expect(encodeUrlLiteral('x</script>', '"', '')).toBe('x\\x3C/script>');
    expect(encodeUrlLiteral(`a'b&c`, "'", '"')).toBe(`a\\'b&amp;c`);
    expect(encodeUrlLiteral(`a'b`, "'", "'")).toBe(`a\\&#39;b`);
    const html = vue(`      cover: 'old.png'`);
    const out = replace(html, `it's.png`);
    expect(out).toContain(`cover: 'it\\'s.png'`);
  });

  it('only changes the bound literal when a static src exists as well', () => {
    const html = vue(`      cover: 'old.png'`, '<img src="placeholder.gif" :src="cover" srcset="p.gif 1x">');
    expect(replace(html)).toBe(html.replace(`'old.png'`, `'${URL}'`).replace(' srcset="p.gif 1x"', ''));
  });

  it('is one edit that undo takes back byte-exactly', () => {
    const html = vue(`      cover: 'old.png'`);
    const d = docOf(html);
    d.apply(opReplaceImage(d.map, d.ctx, byTag(d, 'img').id, URL));
    expect(d.text).not.toBe(html);
    d.undo();
    expect(d.text).toBe(html);
  });

  it('refuses a computed value and says where it comes from', () => {
    const msg = refusal(vue(`      cover: 'data:image/svg+xml,' + encodeURIComponent(SVG),`));
    expect(msg).toContain(':src="cover"');
    expect(msg).toContain('computes "cover"');
    expect(msg).toContain('code view');
    expect(msg).toContain('not changed');
    expect(refusal(vue('', '<img :src="base + name">'))).toContain('computes');
    expect(refusal(vue(`      cover: \`img/\${n}.png\``))).toContain('computes "cover"');
    expect(refusal(vue('      n: 1', '<img :src="cover">\n<script>new Vue({ computed: { cover() { return "a.png" } } })</script>'))).toContain('computes "cover"');
  });

  it('refuses when the name has several values or none in the file', () => {
    const html = vue(`      cover: 'a.png'`) + `<script>\nfunction next() { app.cover = 'b.png'; }\n</script>`;
    expect(refusal(html)).toMatch(/set in 2 places \(lines \d+, \d+\)/);
    expect(refusal(vue(`      other: 'a.png'`))).toContain('not given a value in this file');
  });

  it('refuses a field of a v-for / x-for entry (each copy has its own picture)', () => {
    const v = vue(`      slides: [{ image: 'a.png' }]`, '<template v-for="(slide, i) in slides"><img :src="slide.image"></template>');
    expect(refusal(v)).toContain('each entry of the list that v-for repeats');
    const own = vue(`      slides: [{ image: 'a.png' }]`, '<img v-for="s in slides" :src="s.image">');
    expect(refusal(own)).toContain('v-for');
    const a = `<div x-data="{ items: [{ src: 'a.png' }] }"><template x-for="{ src } in items"><img :src="src"></template></div>`;
    expect(refusal(a)).toContain('x-for');
  });

  it('a copy inside v-for that binds an app-level value is resolved (every copy shows the same picture)', () => {
    const html = vue(`      cover: 'old.png',\n      slides: [1, 2]`, '<template v-for="s in slides"><img :src="cover"></template>');
    expect(replace(html)).toBe(html.replace(`'old.png'`, `'${URL}'`));
  });

  it('refuses a bound srcset and leaves unbound images to the attribute path', () => {
    expect(refusal(vue(`      cover: 'a.png'`, '<img src="a.png" :srcset="cover">'))).toContain('list of image candidates');
    const d = docOf('<img src="a.png" :alt="t">');
    expect(resolveBoundImage(d.map, byTag(d, 'img').id)).toBeNull();
  });

  it('lazy-load bindings (:data-src) are followed like :src', () => {
    const html = vue(`      cover: 'old.png'`, '<img class="lazyload" :data-src="cover">');
    expect(replace(html)).toBe(html.replace(`'old.png'`, `'${URL}'`));
  });

  it('the cover image of the Vue AI deck is computed: nothing is written, the reason names the line', () => {
    const bytes = readFileSync(new globalThis.URL('../corpus/ai-decks/vue-cdn-deck.html', import.meta.url));
    const d = EditorDocument.fromBytes(new Uint8Array(bytes), 'vue-cdn-deck.html');
    const img = d.map.els.find((e) => e.tagLower === 'img' && e.attrs.has(':src'))!;
    const r = resolveBoundImage(d.map, img.id);
    expect(r && !r.ok && r.message).toContain('computes "coverImage" (line 314)');
  });
});
