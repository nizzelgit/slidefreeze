import { EditorDocument } from '../src/core/document';
import type { Tok } from '../src/core/tokens';
import { sourceTokens, charTokens } from '../src/core/tokens';
import type { ElInfo } from '../src/core/sourcemap';

export const enc = new TextEncoder();

export function docOf(html: string, eol: '\n' | '\r\n' = '\n'): EditorDocument {
  return EditorDocument.fromBytes(enc.encode(html), 't.html') && Object.assign(EditorDocument.fromBytes(enc.encode(html), 't.html'), { eol });
}

export function byTag(doc: EditorDocument, tag: string, n = 0): ElInfo {
  const l = doc.map.els.filter((e) => !e.implicit && e.tagLower === tag);
  if (!l[n]) throw new Error(`no <${tag}> #${n}`);
  return l[n];
}

export function byAttr(doc: EditorDocument, id: string): ElInfo {
  const e = doc.map.els.find((x) => x.attrs.get('id')?.value === id);
  if (!e) throw new Error('no #' + id);
  return e;
}

/** source tokens with ids kept, plus helpers to build edited sequences */
export function toksOf(doc: EditorDocument, e: ElInfo): Tok[] {
  return sourceTokens(doc.map, doc.map.els[e.id]).toks.map((t) => {
    const { s, e: en, cont, ...rest } = t as Tok & { s?: number; e?: number; cont?: boolean };
    void s; void en; void cont;
    return rest as Tok;
  });
}

export function plain(s: string): Tok[] {
  return charTokens(s);
}

export function charsIndex(toks: Tok[], n: number): number {
  let seen = 0;
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].k === 'c') {
      if (seen === n) return i;
      seen++;
    }
  }
  return toks.length;
}
