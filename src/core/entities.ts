import { DecodingMode, EntityDecoder, htmlDecodeTree } from 'entities/decode';
import type { FileEncoding } from './codec';
import { escapeUnencodable } from './codec';

/** One decoded unit of source text: a char, an entity, or a CRLF/CR newline. */
export interface Unit {
  /** absolute raw range in the source string */
  start: number;
  end: number;
  /** decoded value (one code point; "\n" for CRLF/CR; may be '' for dropped NUL) */
  ch: string;
  /** true if this unit came from a character reference */
  ref: boolean;
}

export type ScanMode = 'text' | 'attr' | 'raw';

/**
 * Split src[start,end) into decoded units, exactly mirroring what the HTML
 * tokenizer would produce for text (mode 'text'), attribute values ('attr')
 * or raw text such as <script> ('raw': no references).
 */
export function scanUnits(src: string, start: number, end: number, mode: ScanMode): Unit[] {
  const units: Unit[] = [];
  let decoder: EntityDecoder | null = null;
  let emitted = 0;
  let emittedStr = '';
  const emit = (cp: number, consumed: number) => {
    emittedStr += String.fromCodePoint(cp);
    emitted = consumed;
  };
  const sliceForDecoder = (i: number) => src.slice(i, Math.min(end, i + 40));
  for (let i = start; i < end; ) {
    const c = src.charCodeAt(i);
    if (c === 13) {
      const n = src.charCodeAt(i + 1) === 10 && i + 1 < end ? 2 : 1;
      units.push({ start: i, end: i + n, ch: '\n', ref: false });
      i += n;
      continue;
    }
    if (c === 38 /* & */ && mode !== 'raw') {
      if (!decoder) decoder = new EntityDecoder(htmlDecodeTree, emit);
      const chunk = sliceForDecoder(i);
      emitted = 0;
      emittedStr = '';
      decoder.startEntity(mode === 'attr' ? DecodingMode.Attribute : DecodingMode.Legacy);
      // the decoder expects the text AFTER the '&' as written; offset 1 skips the '&'
      let r = decoder.write(chunk, 1);
      if (r < 0) r = decoder.end();
      if (r > 0 && emitted > 0) {
        units.push({ start: i, end: i + r, ch: emittedStr, ref: true });
        i += r;
        continue;
      }
      units.push({ start: i, end: i + 1, ch: '&', ref: false });
      i += 1;
      continue;
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) {
      const d = src.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        units.push({ start: i, end: i + 2, ch: src.slice(i, i + 2), ref: false });
        i += 2;
        continue;
      }
    }
    units.push({ start: i, end: i + 1, ch: src[i], ref: false });
    i += 1;
  }
  return units;
}

export function unitsToString(units: Unit[]): string {
  let s = '';
  for (const u of units) s += u.ch;
  return s;
}

export interface EscapeOptions {
  eol: string;
  enc: FileEncoding;
  /** 'text' | 'attr-dq' | 'attr-sq' | 'attr-unq' */
  ctx: 'text' | 'attr-dq' | 'attr-sq';
  /** preserve newlines literally ('\n' stays '\n') */
  rawNewlines?: boolean;
}

/** Escape a decoded string for insertion into source. */
export function escapeFor(s: string, o: EscapeOptions): string {
  let out = '';
  for (const ch of s) {
    switch (ch) {
      case '&': out += '&amp;'; break;
      case '<': out += o.ctx === 'text' ? '&lt;' : '<'; break;
      case '"': out += o.ctx === 'attr-dq' ? '&quot;' : '"'; break;
      case "'": out += o.ctx === 'attr-sq' ? '&#39;' : "'"; break;
      case ' ': out += '&nbsp;'; break;
      case '\n': out += o.eol; break;
      case '\r': break;
      default: out += ch;
    }
  }
  return escapeUnencodable(out, o.enc);
}
