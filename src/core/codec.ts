/**
 * Byte <-> text codec. The editor works on a JS string; this module guarantees
 * encode(decode(bytes)) === bytes or falls back to a lossless Latin-1 view.
 */
export type Eol = '\n' | '\r\n' | '\r';

export interface FileEncoding {
  /** canonical name: utf-8, utf-16le, utf-16be, latin1, or a WHATWG label (windows-1252, shift_jis ...) */
  name: string;
  bom: boolean;
}

export interface DecodedFile {
  text: string;
  enc: FileEncoding;
  /** dominant line ending, used for inserted newlines */
  eol: Eol;
  mixedEol: boolean;
  warnings: string[];
}

export class EncodeError extends Error {
  constructor(public codePoint: number, public index: number, public encoding: string) {
    super(`Character U+${codePoint.toString(16).toUpperCase()} at ${index} cannot be encoded as ${encoding}`);
  }
}

export function detectEol(text: string): { eol: Eol; mixed: boolean } {
  let crlf = 0, lf = 0, cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) { crlf++; i++; } else cr++;
    } else if (c === 10) lf++;
  }
  const kinds = (crlf ? 1 : 0) + (lf ? 1 : 0) + (cr ? 1 : 0);
  let eol: Eol = '\n';
  if (crlf >= lf && crlf >= cr && crlf > 0) eol = '\r\n';
  else if (cr > lf && cr > crlf) eol = '\r';
  return { eol, mixed: kinds > 1 };
}

const reverseCache = new Map<string, Map<number, number[]>>();

function normalizeLabel(label: string): string | null {
  try {
    const n = new TextDecoder(label.trim().toLowerCase()).encoding;
    return n;
  } catch {
    return null;
  }
}

function getReverse(name: string): Map<number, number[]> {
  let m = reverseCache.get(name);
  if (m) return m;
  m = new Map();
  const dec = new TextDecoder(name, { fatal: true });
  const tryAdd = (bytes: number[]) => {
    let s: string;
    try {
      s = dec.decode(new Uint8Array(bytes));
    } catch {
      return;
    }
    const cps = [...s];
    if (cps.length !== 1) return;
    const cp = cps[0].codePointAt(0)!;
    if (!m!.has(cp)) m!.set(cp, bytes);
  };
  for (let b = 0; b < 256; b++) tryAdd([b]);
  if (!/^(windows-125\d|iso-8859-\d+|koi8|ibm866|macintosh|x-mac)/.test(name)) {
    for (let a = 0x81; a <= 0xfe; a++) for (let b = 0x40; b <= 0xfe; b++) tryAdd([a, b]);
  }
  reverseCache.set(name, m);
  return m;
}

export function encodeText(text: string, enc: FileEncoding): Uint8Array {
  let bytes: Uint8Array;
  switch (enc.name) {
    case 'utf-8': {
      const body = new TextEncoder().encode(text);
      if (!enc.bom) return body;
      bytes = new Uint8Array(body.length + 3);
      bytes.set([0xef, 0xbb, 0xbf], 0);
      bytes.set(body, 3);
      return bytes;
    }
    case 'utf-16le':
    case 'utf-16be': {
      const le = enc.name === 'utf-16le';
      const off = enc.bom ? 2 : 0;
      bytes = new Uint8Array(off + text.length * 2);
      if (enc.bom) bytes.set(le ? [0xff, 0xfe] : [0xfe, 0xff], 0);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        bytes[off + i * 2] = le ? c & 255 : c >> 8;
        bytes[off + i * 2 + 1] = le ? c >> 8 : c & 255;
      }
      return bytes;
    }
    case 'latin1': {
      bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c > 255) throw new EncodeError(c, i, 'latin1');
        bytes[i] = c;
      }
      return bytes;
    }
    default: {
      const rev = getReverse(enc.name);
      const out: number[] = [];
      for (let i = 0; i < text.length; ) {
        const cp = text.codePointAt(i)!;
        const b = cp < 0x80 ? [cp] : rev.get(cp); // all supported legacy encodings are ASCII-compatible
        if (!b) throw new EncodeError(cp, i, enc.name);
        for (const x of b) out.push(x);
        i += cp > 0xffff ? 2 : 1;
      }
      return Uint8Array.from(out);
    }
  }
}

/** Can every char of `s` be written in this encoding? */
export function canEncode(s: string, enc: FileEncoding): boolean {
  if (enc.name === 'utf-8' || enc.name.startsWith('utf-16')) return !/[\ud800-\udfff]/.test(s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''));
  try {
    encodeText(s, enc);
    return true;
  } catch {
    return false;
  }
}

/** Replace characters the file encoding cannot represent by numeric character references. */
export function escapeUnencodable(s: string, enc: FileEncoding): string {
  if (enc.name === 'utf-8' || enc.name.startsWith('utf-16')) return s;
  let out = '';
  for (const ch of s) out += canEncode(ch, enc) ? ch : `&#x${ch.codePointAt(0)!.toString(16).toUpperCase()};`;
  return out;
}

function sniffMeta(bytes: Uint8Array): string | null {
  const n = Math.min(bytes.length, 4096);
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]);
  const m =
    /<meta[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(s) ||
    /<meta[^>]*http-equiv\s*=\s*["']?content-type[^>]*content\s*=\s*["'][^"']*charset=([A-Za-z0-9_.:-]+)/i.exec(s);
  return m ? m[1] : null;
}

function isAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] > 127) return false;
  return true;
}

function latin1Decode(bytes: Uint8Array): string {
  let out = '';
  const CH = 8192;
  for (let i = 0; i < bytes.length; i += CH) out += String.fromCharCode(...bytes.subarray(i, i + CH));
  return out;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function decodeBytes(bytes: Uint8Array): DecodedFile {
  const warnings: string[] = [];
  let text: string;
  let enc: FileEncoding;

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes.subarray(3));
    enc = { name: 'utf-8', bom: true };
    if (text.includes('�')) warnings.push('Invalid UTF-8 sequences were found after the BOM.');
  } else if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    const le = bytes[0] === 0xff;
    enc = { name: le ? 'utf-16le' : 'utf-16be', bom: true };
    text = new TextDecoder(enc.name, { ignoreBOM: true }).decode(bytes.subarray(2));
    // odd length or lone surrogates decode to U+FFFD and would not round-trip
    if (!same(encodeText(text, enc), bytes)) {
      text = latin1Decode(bytes);
      enc = { name: 'latin1', bom: false };
      warnings.push('UTF-16 data is malformed (odd length or unpaired surrogates); it is shown as Latin-1 so all bytes are preserved.');
    }
  } else {
    const declared = sniffMeta(bytes);
    const declName = declared ? normalizeLabel(declared) : null;
    if (isAscii(bytes)) {
      // ascii is identical in every ASCII-compatible encoding; remember the declared one for later inserts
      const name = declName && !declName.startsWith('utf-16') && declName !== 'replacement' ? mapName(declName) : 'utf-8';
      enc = { name, bom: false };
      text = latin1Decode(bytes);
    } else {
      let done = false;
      text = '';
      enc = { name: 'utf-8', bom: false };
      if (declName && declName !== 'utf-8' && !declName.startsWith('utf-16') && declName !== 'replacement') {
        try {
          const t = new TextDecoder(declName, { fatal: true }).decode(bytes);
          const e: FileEncoding = { name: mapName(declName), bom: false };
          if (same(encodeText(t, e), bytes)) {
            text = t; enc = e; done = true;
          } else warnings.push(`Declared charset ${declName} is not losslessly round-trippable here.`);
        } catch { /* fall through */ }
      }
      if (!done) {
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          enc = { name: 'utf-8', bom: false };
          done = true;
        } catch { /* invalid utf-8 */ }
      }
      if (!done) {
        text = latin1Decode(bytes);
        enc = { name: 'latin1', bom: false };
        warnings.push('File is not valid UTF-8 and its charset could not be handled; it is shown as Latin-1 so all bytes are preserved.');
      }
    }
  }
  const { eol, mixed } = detectEol(text);
  if (mixed) warnings.push('Mixed line endings: existing line endings are preserved; new lines use the dominant style.');
  return { text, enc, eol, mixedEol: mixed, warnings };
}

function mapName(n: string): string {
  return n === 'utf-8' ? 'utf-8' : n;
}
