import { describe, it, expect } from 'vitest';
import { EditorDocument } from '../src/core/document';
import { opSetAttr, opSetStyle, opSetText, opDelete, opDuplicate, opMove, opInsertHtml, opReorder } from '../src/core/ops';
import { byAttr, byTag, toksOf, plain, enc } from './_ops-helpers';
import { EditError } from '../src/core/errors';

const mk = (s: string) => EditorDocument.fromBytes(enc.encode(s), 't.html');
const run = (d: EditorDocument, r: ReturnType<typeof opSetAttr>) => {
  d.apply(r);
  return d.text;
};

describe('attributes', () => {
  it('replaces a double-quoted value in place', () => {
    const d = mk('<p class="a  b"   id=x>hi</p>');
    const e = byTag(d, 'p');
    expect(run(d, opSetAttr(d.map, d.ctx, e.id, 'class', 'c'))).toBe('<p class="c"   id=x>hi</p>');
  });
  it('keeps single quotes', () => {
    const d = mk("<p title='it&#39;s'>hi</p>");
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'p').id, 'title', "it's 2"))).toBe("<p title='it&#39;s 2'>hi</p>");
  });
  it('quotes an unquoted value only when needed', () => {
    const d = mk('<p id=x class=a>hi</p>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'p').id, 'id', 'y'))).toBe('<p id="y" class=a>hi</p>');
  });
  it('adds an attribute after the last one', () => {
    const d = mk('<img src=a.png alt="x"/>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'img').id, 'width', '10'))).toBe('<img src=a.png alt="x" width="10"/>');
  });
  it('adds an attribute to a tag without attributes', () => {
    const d = mk('<div>x</div>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'div').id, 'id', 'q'))).toBe('<div id="q">x</div>');
  });
  it('removes an attribute including its leading whitespace', () => {
    const d = mk('<div id="a"   class="b" data-x=1>x</div>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'div').id, 'class', null))).toBe('<div id="a" data-x=1>x</div>');
  });
  it('escapes ampersands and quotes', () => {
    const d = mk('<a href="x">l</a>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'a').id, 'href', '?a=1&b="2"'))).toBe('<a href="?a=1&amp;b=&quot;2&quot;">l</a>');
  });
  it('is a no-op when the value is unchanged', () => {
    const d = mk('<a href="a&amp;b">l</a>');
    expect(opSetAttr(d.map, d.ctx, byTag(d, 'a').id, 'href', 'a&b').patches).toEqual([]);
  });
  it('edits only the changed part of an attribute containing entities', () => {
    const d = mk('<a href="a&amp;b=1&amp;c=2">l</a>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'a').id, 'href', 'a&b=1&c=3'))).toBe('<a href="a&amp;b=1&amp;c=3">l</a>');
  });
  it('turns a boolean attribute into a valued one', () => {
    const d = mk('<p style>x</p>');
    expect(run(d, opSetAttr(d.map, d.ctx, byTag(d, 'p').id, 'style', 'color:red'))).toBe('<p style="color:red">x</p>');
  });
  it('rejects bad attribute names', () => {
    const d = mk('<p>x</p>');
    expect(() => opSetAttr(d.map, d.ctx, byTag(d, 'p').id, 'on click', '1')).toThrow(EditError);
  });
});

describe('styles', () => {
  const st = (html: string, ch: Record<string, string | null>, tag = 'p') => {
    const d = mk(html);
    d.apply(opSetStyle(d.map, d.ctx, byTag(d, tag).id, ch));
    return d.text;
  };
  it('replaces a value in place', () => {
    expect(st('<p style="color: red; top: 1px">x</p>', { color: 'blue' })).toBe('<p style="color: blue; top: 1px">x</p>');
  });
  it('appends after trailing semicolon', () => {
    expect(st('<p style="color: red;">x</p>', { top: '2px' })).toBe('<p style="color: red; top: 2px;">x</p>');
  });
  it('appends without trailing semicolon', () => {
    expect(st('<p style="color: red">x</p>', { top: '2px' })).toBe('<p style="color: red; top: 2px">x</p>');
  });
  it('mimics compact formatting', () => {
    expect(st('<p style="color:red;top:1px">x</p>', { left: '3px' })).toBe('<p style="color:red;top:1px;left:3px">x</p>');
  });
  it('creates a style attribute minimally', () => {
    expect(st('<p class="a">x</p>', { color: 'red' })).toBe('<p class="a" style="color: red;">x</p>');
  });
  it('removes a declaration', () => {
    expect(st('<p style="color: red; top: 1px; left: 2px">x</p>', { top: null })).toBe('<p style="color: red; left: 2px">x</p>');
    expect(st('<p style="color: red; top: 1px">x</p>', { top: null })).toBe('<p style="color: red;">x</p>');
  });
  it('removes the attribute when empty', () => {
    expect(st('<p class="a" style="color: red">x</p>', { color: null })).toBe('<p class="a">x</p>');
  });
  it('keeps !important', () => {
    expect(st('<p style="color: red !important">x</p>', { color: 'blue' })).toBe('<p style="color: blue !important">x</p>');
  });
  it('handles url(data:...;base64) with semicolons', () => {
    expect(st('<p style="background: url(data:image/png;base64,AAA=) no-repeat; color: blue">x</p>', { color: 'red' })).toBe(
      '<p style="background: url(data:image/png;base64,AAA=) no-repeat; color: red">x</p>'
    );
  });
  it('handles entities in style values', () => {
    expect(st('<p style="font-family: &quot;Open Sans&quot;, sans-serif; color: green">x</p>', { color: 'red' })).toBe(
      '<p style="font-family: &quot;Open Sans&quot;, sans-serif; color: red">x</p>'
    );
    expect(st('<p style="color: green">x</p>', { 'font-family': '"Open Sans", serif' })).toBe(
      '<p style="color: green; font-family: &quot;Open Sans&quot;, serif">x</p>'
    );
  });
  it('edits the last duplicate', () => {
    expect(st('<p style="color:red;color:blue">x</p>', { color: 'green' })).toBe('<p style="color:red;color:green">x</p>');
  });
  it('handles comments and uppercase', () => {
    expect(st('<p style="/* c1 */ color: red; /* c2 */ background: #fff /* c3 */">x</p>', { color: 'blue' })).toBe(
      '<p style="/* c1 */ color: blue; /* c2 */ background: #fff /* c3 */">x</p>'
    );
    expect(st('<p style="COLOR:Red;Font-Size:12PX">x</p>', { color: 'blue' })).toBe('<p style="COLOR:blue;Font-Size:12PX">x</p>');
  });
  it('handles quoted semicolons in single-quoted attribute', () => {
    expect(st("<p style='font-family: \"Fira Code\", monospace; content: \"a;b\"'>x</p>", { color: 'red' })).toBe(
      "<p style='font-family: \"Fira Code\", monospace; content: \"a;b\"; color: red'>x</p>"
    );
  });
  it('writes into an empty style attribute', () => {
    expect(st('<p style="">x</p>', { color: 'red' })).toBe('<p style="color: red;">x</p>');
  });
  it('works for unquoted style attributes', () => {
    expect(st('<p style=color:purple>x</p>', { color: 'red' })).toBe('<p style="color:red">x</p>');
  });
  it('multiple props at once', () => {
    expect(st('<div style="left: 1px; top: 2px;">x</div>', { left: '10px', top: '20px', width: '5px' }, 'div')).toBe(
      '<div style="left: 10px; top: 20px; width: 5px;">x</div>'
    );
  });
  it('custom properties keep case', () => {
    expect(st('<p style="--Accent: #f00">x</p>', { '--Accent': '#0f0' })).toBe('<p style="--Accent: #0f0">x</p>');
  });
});

describe('text edits', () => {
  const edit = (html: string, id: string, fn: (t: ReturnType<typeof toksOf>) => ReturnType<typeof toksOf>) => {
    const d = mk(html);
    const e = byAttr(d, id);
    const next = fn(toksOf(d, e));
    d.apply(opSetText(d.map, d.ctx, e.id, next));
    return d.text;
  };
  it('accepts a typed trailing space, which the browser makes a nbsp, and writes a plain space', () => {
    expect(edit('<p id="a">Wert:</p>', 'a', () => plain('Wert: ok '))).toBe('<p id="a">Wert: ok </p>');
  });
  it('changes only the typed characters', () => {
    const out = edit('<p id="a">Hello  <b>big</b>   world &amp; more</p>', 'a', (t) => {
      const o = t.find((x) => x.k === 'o') as { id: number };
      return [...plain('Hello  '), { k: 'o', id: o.id, tag: 'b' }, ...plain('BIG'), { k: 'x', id: o.id, tag: 'b' }, ...plain('   world & more')];
    });
    expect(out).toBe('<p id="a">Hello  <b>BIG</b>   world &amp; more</p>');
  });
  it('preserves entities outside the edit', () => {
    const out = edit('<p id="a">&copy; 2020 &mdash; text &nbsp;end</p>', 'a', () => plain('© 2021 — text  end'));
    expect(out).toBe('<p id="a">&copy; 2021 &mdash; text &nbsp;end</p>');
  });
  it('escapes new special characters', () => {
    const out = edit('<p id="a">x</p>', 'a', () => plain('a < b & c > d  '));
    expect(out).toBe('<p id="a">a &lt; b &amp; c > d &nbsp;</p>');
  });
  it('inserts a new <b> element around text', () => {
    const out = edit('<p id="a">one two three</p>', 'a', () => [
      ...plain('one '), { k: 'o', id: null, tag: 'b' }, ...plain('two'), { k: 'x', id: null, tag: 'b' }, ...plain(' three'),
    ]);
    expect(out).toBe('<p id="a">one <b>two</b> three</p>');
  });
  it('removes formatting (unwraps <b>) without touching the rest', () => {
    const out = edit('<p id="a">one <b>two</b> three</p>', 'a', () => plain('one two three'));
    expect(out).toBe('<p id="a">one two three</p>');
  });
  it('inserts <br> in the file style and keeps existing ones', () => {
    const out = edit('<p id="a">one<br/>two</p>', 'a', (t) => [...t.slice(0, 3), { k: 'a', id: 5, tag: 'br' } as never].slice(0, 3).concat(plain('!'), t.slice(3)));
    expect(out).toBe('<p id="a">one!<br/>two</p>');
    const out2 = edit('<p id="a">one<br/>two</p>', 'a', () => [...plain('one'), { k: 'a', id: null, tag: 'br' }, { k: 'a', id: null, tag: 'br' }, ...plain('two')]);
    expect(out2).toBe('<p id="a">one<br/><br/>two</p>');
  });
  it('keeps comments inside text', () => {
    const out = edit('<p id="a">Text <!-- c --> more</p>', 'a', (t) => {
      const i = t.findIndex((x) => x.k === 'm');
      return [...t.slice(0, i), ...plain('XY'), ...t.slice(i)];
    });
    expect(out).toBe('<p id="a">Text XY<!-- c --> more</p>');
  });
  it('uses CRLF for new newlines in CRLF documents', () => {
    const d = mk('<pre id="a">x</pre>');
    d.eol = '\r\n';
    const e = byAttr(d, 'a');
    d.apply(opSetText(d.map, d.ctx, e.id, plain('x\ny')));
    expect(d.text).toBe('<pre id="a">x\r\ny</pre>');
  });
  it('writes a leading newline in <pre> safely', () => {
    const out = edit('<pre id="a">x</pre>', 'a', () => plain('\nx'));
    expect(out).toBe('<pre id="a">\n\nx</pre>');
  });
  it('refuses elements whose mapping is unsafe', () => {
    const d = mk('<b><p id="p">x</b>y</p>');
    const e = byAttr(d, 'p');
    expect(() => opSetText(d.map, d.ctx, e.id, plain('z'))).toThrow(EditError);
  });
  it('refuses to create arbitrary tags', () => {
    const d = mk('<p id="a">x</p>');
    expect(() => opSetText(d.map, d.ctx, byAttr(d, 'a').id, [{ k: 'o', id: null, tag: 'script' }, { k: 'x', id: null, tag: 'script' }])).toThrow(EditError);
  });
  it('keeps surrounding atoms (img, svg) byte-identical', () => {
    const out = edit('<p id="a">a<img src=x.png>b<svg><circle r=1 /></svg>c</p>', 'a', (t) => {
      const i = t.findIndex((x) => x.k === 'c' && x.ch === 'b');
      return [...t.slice(0, i), ...plain('B'), ...t.slice(i + 1)];
    });
    expect(out).toBe('<p id="a">a<img src=x.png>B<svg><circle r=1 /></svg>c</p>');
  });
});

describe('structure', () => {
  it('deletes a whole-line element together with its line', () => {
    const d = mk('<div>\n  <p id="a">x</p>\n  <p id="b">y</p>\n</div>');
    d.apply(opDelete(d.map, d.ctx, byAttr(d, 'a').id));
    expect(d.text).toBe('<div>\n  <p id="b">y</p>\n</div>');
  });
  it('deletes an inline element only', () => {
    const d = mk('<p>a <b id="b">x</b> c</p>');
    d.apply(opDelete(d.map, d.ctx, byAttr(d, 'b').id));
    expect(d.text).toBe('<p>a  c</p>');
  });
  it('deletes an element with implicit end tag', () => {
    const d = mk('<ul><li id="a">one<li id="b">two</ul>');
    d.apply(opDelete(d.map, d.ctx, byAttr(d, 'a').id));
    expect(d.text).toBe('<ul><li id="b">two</ul>');
  });
  it('refuses to delete body', () => {
    const d = mk('<html><body><p>x</p></body></html>');
    expect(() => opDelete(d.map, d.ctx, byTag(d, 'body').id)).toThrow(EditError);
  });
  it('duplicates with indentation and renames ids', () => {
    const d = mk('<div>\n  <p id="a" class="c">x <b id="in">y</b></p>\n</div>');
    d.apply(opDuplicate(d.map, d.ctx, byAttr(d, 'a').id));
    expect(d.text).toBe('<div>\n  <p id="a" class="c">x <b id="in">y</b></p>\n  <p id="a-copy" class="c">x <b id="in-copy">y</b></p>\n</div>');
  });
  it('duplicates elements with implicit end tags', () => {
    const d = mk('<ul>\n<li>one\n<li>two\n</ul>');
    d.apply(opDuplicate(d.map, d.ctx, byTag(d, 'li', 0).id));
    expect(d.text).toBe('<ul>\n<li>one\n<li>one\n<li>two\n</ul>');
  });
  it('moves an element before a sibling', () => {
    const d = mk('<div>\n  <p id="a">A</p>\n  <p id="b">B</p>\n  <p id="c">C</p>\n</div>');
    d.apply(opMove(d.map, d.ctx, byAttr(d, 'c').id, byTag(d, 'div').id, byAttr(d, 'a').id));
    expect(d.text).toBe('<div>\n  <p id="c">C</p>\n  <p id="a">A</p>\n  <p id="b">B</p>\n</div>');
  });
  it('moves an element to the end', () => {
    const d = mk('<div>\n  <p id="a">A</p>\n  <p id="b">B</p>\n</div>');
    d.apply(opMove(d.map, d.ctx, byAttr(d, 'a').id, byTag(d, 'div').id, null));
    expect(d.text).toBe('<div>\n  <p id="b">B</p>\n  <p id="a">A</p>\n</div>');
  });
  it('reorders up and down', () => {
    const d = mk('<div>\n  <p id="a">A</p>\n  <p id="b">B</p>\n  <p id="c">C</p>\n</div>');
    d.apply(opReorder(d.map, d.ctx, byAttr(d, 'b').id, 1));
    expect(d.text).toBe('<div>\n  <p id="a">A</p>\n  <p id="c">C</p>\n  <p id="b">B</p>\n</div>');
    d.apply(opReorder(d.map, d.ctx, byAttr(d, 'b').id, -1));
    expect(d.text).toBe('<div>\n  <p id="a">A</p>\n  <p id="b">B</p>\n  <p id="c">C</p>\n</div>');
  });
  it('moving into own descendant is refused', () => {
    const d = mk('<div id="a"><p id="b">x</p></div>');
    expect(() => opMove(d.map, d.ctx, byAttr(d, 'a').id, byAttr(d, 'b').id, null)).toThrow(EditError);
  });
  it('inserts html at the end of a parent with matching indentation', () => {
    const d = mk('<div>\n  <p id="a">A</p>\n</div>');
    d.apply(opInsertHtml(d.map, d.ctx, byTag(d, 'div').id, null, '<p>new</p>'));
    expect(d.text).toBe('<div>\n  <p id="a">A</p>\n  <p>new</p>\n</div>');
  });
  it('inserts into an empty parent', () => {
    const d = mk('<div></div>');
    d.apply(opInsertHtml(d.map, d.ctx, byTag(d, 'div').id, null, '<p>new</p>'));
    expect(d.text).toBe('<div><p>new</p></div>');
  });
  it('inserts before a sibling', () => {
    const d = mk('<div>\n  <p id="a">A</p>\n</div>');
    d.apply(opInsertHtml(d.map, d.ctx, byTag(d, 'div').id, byAttr(d, 'a').id, '<h1>T</h1>'));
    expect(d.text).toBe('<div>\n  <h1>T</h1>\n  <p id="a">A</p>\n</div>');
  });
  it('uses CRLF for inserted lines in CRLF documents', () => {
    const d = mk('<div>\r\n  <p id="a">A</p>\r\n</div>');
    d.eol = '\r\n';
    d.apply(opInsertHtml(d.map, d.ctx, byTag(d, 'div').id, null, '<p>n</p>'));
    expect(d.text).toBe('<div>\r\n  <p id="a">A</p>\r\n  <p>n</p>\r\n</div>');
  });
});

describe('undo / redo', () => {
  it('undo restores exact bytes and redo re-applies', () => {
    const d = mk('<div>\n  <p id="a" style="color:red">x &amp; y</p>\n</div>\n');
    const orig = d.text;
    const e = byAttr(d, 'a');
    d.apply(opSetStyle(d.map, d.ctx, e.id, { color: 'blue', top: '1px' }));
    const s1 = d.text;
    d.apply(opSetText(d.map, d.ctx, byAttr(d, 'a').id, plain('changed')));
    const s2 = d.text;
    d.apply(opDuplicate(d.map, d.ctx, byAttr(d, 'a').id));
    d.undo(); expect(d.text).toBe(s2);
    d.undo(); expect(d.text).toBe(s1);
    d.undo(); expect(d.text).toBe(orig);
    expect(d.canUndo).toBe(false);
    d.redo(); expect(d.text).toBe(s1);
    d.redo(); d.redo();
    expect(d.text).toContain('a-copy');
  });
  it('a failed verification leaves the document untouched', () => {
    const d = mk('<p id="a">x</p>');
    const before = d.text;
    const r = opSetText(d.map, d.ctx, byAttr(d, 'a').id, plain('y'));
    r.verify = () => 'forced';
    expect(() => d.apply(r)).toThrow(EditError);
    expect(d.text).toBe(before);
    expect(d.canUndo).toBe(false);
  });
});
