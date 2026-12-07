// Generates the deterministic parts of the corpus (binary/huge/odd-encoding files).
// Hand-written text files live in corpus/*.html directly; this script writes the rest.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'corpus');
mkdirSync(join(root, 'user'), { recursive: true });
const w = (name, data) => writeFileSync(join(root, name), data);

// CRLF
w('07-crlf.html', [
  '<!DOCTYPE html>', '<html lang="en">', '<head>', '  <meta charset="utf-8">', '  <title>CRLF deck</title>',
  '  <style>', '    .slide { padding: 40px; }', '  </style>', '</head>', '<body>',
  '  <section class="slide">', '    <h1>Line endings</h1>', '    <p>First line', '       continues here &amp; there.</p>', '  </section>',
  '  <section class="slide" style="background: #eef">', '    <h2>Second</h2>', '    <ul>', '      <li>One</li>', '      <li>Two</li>', '    </ul>', '  </section>',
  '</body>', '</html>', ''].join('\r\n'));

// mixed EOL (LF, CRLF, lone CR)
w('28-mixed-eol.html', '<!doctype html>\n<html>\r\n<body>\r<div class="slide">\n<p>mixed\r\nendings\rhere</p>\r\n</div>\n<p id="tail">x</p>\r\n</body>\n</html>');

// UTF-8 BOM
w('19-bom-utf8.html', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>BOM</title></head>\n<body><h1>Grüße — BOM file</h1><p style="color:red">Täst €</p></body></html>\n', 'utf8')]));

// windows-1252 declared via meta; bytes: e9 = é, 80 = €, 92 = ’
w('20-latin1-windows1252.html', Buffer.concat([
  Buffer.from('<!DOCTYPE html>\n<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><title>cp1252</title></head>\n<body>\n<h1>Caf'),
  Buffer.from([0xe9]), Buffer.from(' prices</h1>\n<p>Only 5'), Buffer.from([0x80]), Buffer.from(' – it'), Buffer.from([0x92]), Buffer.from('s fine &amp; cheap</p>\n</body></html>\n'),
]));

// UTF-16LE with BOM
{
  const s = '<!DOCTYPE html>\n<html><head><meta charset="utf-16"><title>U16</title></head>\n<body><h1>Unicode ü 中文 😀</h1><p>text</p></body></html>\n';
  const b = Buffer.alloc(2 + s.length * 2);
  b[0] = 0xff; b[1] = 0xfe;
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), 2 + i * 2);
  w('21-utf16le-bom.html', b);
}

// Shift_JIS (こんにちは = 82B1 82F1 82C9 82BF 82CD)
w('31-shift-jis.html', Buffer.concat([
  Buffer.from('<!DOCTYPE html>\n<html><head><meta charset="Shift_JIS"><title>sjis</title></head>\n<body><h1>'),
  Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]),
  Buffer.from('</h1><p>ascii</p></body></html>\n'),
]));

// invalid UTF-8
w('32-invalid-utf8.html', Buffer.concat([Buffer.from('<!DOCTYPE html><html><body><p>bad bytes: '), Buffer.from([0xff, 0xfe, 0xc3, 0x28]), Buffer.from(' end</p></body></html>\n')]));

// empty + whitespace only
w('26-empty.html', '');

// minified single line
w('09-minified.html', '<!DOCTYPE html><html lang=en><head><meta charset=utf-8><title>min</title><style>body{margin:0}.s{width:100vw;height:100vh;display:flex;align-items:center;justify-content:center}</style></head><body><section class=s data-slide=1><h1 style="color:#123">Minified</h1></section><section class=s data-slide=2><p>Two <b>bold</b>, <i>it</i>&amp;<a href=#x>link</a><br>after</p></section><script>document.title+="!"</script></body></html>');

// huge: ~25k elements
{
  let s = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Huge</title>\n<style>\n.slide{padding:8px;border:1px solid #ccc}\n</style>\n</head>\n<body>\n';
  for (let i = 0; i < 4000; i++) {
    s += `<section class="slide" data-slide="${i}">\n  <h2 style="color: #${(i * 2654435).toString(16).padStart(6, '0').slice(-6)}">Slide ${i} &mdash; title</h2>\n  <p>Paragraph <b>${i}</b> with <a href="#s${i}">link</a> &amp; text.<br>Second line.</p>\n  <ul><li>a${i}</li><li>b${i}</li></ul>\n</section>\n`;
  }
  s += '</body>\n</html>\n';
  w('10-huge.html', s);
}

// deep nesting
w('30-deep-nesting.html', '<!DOCTYPE html><html><body>' + '<div>'.repeat(450) + '<span id="deep">deep text</span>' + '</div>'.repeat(450) + '</body></html>\n');

// emoji / unicode
w('29-emoji-cjk.html', '<!DOCTYPE html>\n<html lang="ja"><head><meta charset="utf-8"><title>ユニコード</title></head>\n<body>\n<h1>🚀 Launch 🇩🇪 日本語のテキスト</h1>\n<p dir="rtl">مرحبا بالعالم</p>\n<p>é combining, zero​width, &#x1F600; ref, 👨‍👩‍👧 family</p>\n</body></html>\n');
console.log('corpus generated in', root);
