/**
 * Tolerant scanner for the text of <style> elements. It yields rules, at-rules and declarations with exact
 * source ranges and never throws. Where it matters for structure it mirrors the CSS Syntax tokenizer as
 * browsers implement it: comments, strings (a raw newline ends a string), url() tokens (`;`, `{`, `}` are
 * plain content there), escapes, and a bracket stack in which only the matching closer ends a block
 * (`}` inside `( )` does not close the rule). Offsets are absolute offsets into the scanned string.
 *
 * What is not understood is never guessed: a style rule whose block holds nested rules (CSS nesting) or
 * at-rules is marked read-only, rules inside `@scope`/`@starting-style`/`@document` are read-only, keyframe
 * selectors (`from`, `50%`) are 'keyframe' rules, not style rules.
 */

export interface CssDecl {
  /** property name, CSS escapes resolved; lower-case unless it is a custom property */
  prop: string;
  /** first character of the property name */
  start: number;
  nameEnd: number;
  colon: number;
  /** first significant character of the value (comments and whitespace after ':' are skipped) */
  valueStart: number;
  /** end of the value, without trailing whitespace, comments and `!important` */
  valueEnd: number;
  important: boolean;
  /** end of the declaration (after `!important` if present), before trailing whitespace/comments and ';' */
  end: number;
  /** index of the terminating ';', or -1 */
  semi: number;
}

export type CssRuleKind =
  /** qualified rule with a selector and declarations */
  | 'style'
  /** @media, @supports, @layer {}, @container, @scope ... holding rules */
  | 'group'
  /** @font-face, @page, @property ...: declarations, no selector */
  | 'decls'
  | 'keyframes'
  /** `from { }`, `50% { }` inside @keyframes */
  | 'keyframe'
  /** @import, @charset, @namespace, @layer a, b; */
  | 'statement'
  /** unknown at-rule with a block, contents not interpreted */
  | 'opaque';

export interface CssRule {
  kind: CssRuleKind;
  /** at-rule name, lower-case, without '@' ('' for style and keyframe rules) */
  atName: string;
  /** first character of the rule (selector or '@') */
  start: number;
  /** end of the prelude (selector / at-rule prelude) without trailing whitespace and comments */
  preludeEnd: number;
  /** index of '{' or -1 */
  blockStart: number;
  /** index of the matching '}' (== end of input when unterminated) or -1 */
  blockEnd: number;
  /** after '}' / ';' (end of input when unterminated) */
  end: number;
  closed: boolean;
  decls: CssDecl[];
  children: CssRule[];
  parent: CssRule | null;
  /** set when no edit may be derived from this rule */
  readOnly: string | null;
}

type TokKind = 'ws' | 'comment' | 'string' | 'url' | 'ident' | 'fn' | 'char';
interface Tok {
  kind: TokKind;
  start: number;
  end: number;
  /** string/comment/url without its terminator (end of input) */
  open?: boolean;
  /** bad-string (ended by a newline) or bad-url: makes a declaration invalid in browsers */
  bad?: boolean;
}

const isNl = (c: number) => c === 10 || c === 13 || c === 12;
const isWs = (c: number) => c === 32 || c === 9 || isNl(c);
const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isNameStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const isName = (c: number) => isNameStart(c) || (c >= 48 && c <= 57) || c === 45;

/** Length of the newline at i (CRLF counts as one newline) or 0. */
function nlLen(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c === 13) return s.charCodeAt(i + 1) === 10 ? 2 : 1;
  return c === 10 || c === 12 ? 1 : 0;
}

/** End of an escape starting at the backslash i (assumes it is a valid escape). */
function escapeEnd(s: string, i: number, to: number): number {
  let j = i + 1;
  if (j >= to) return to;
  if (isHex(s.charCodeAt(j))) {
    let k = 0;
    while (j < to && k < 6 && isHex(s.charCodeAt(j))) { j++; k++; }
    if (j < to && isWs(s.charCodeAt(j))) j += Math.max(1, nlLen(s, j));
    return Math.min(j, to);
  }
  // a surrogate pair is one code point
  const c = s.charCodeAt(j);
  return Math.min(to, j + (c >= 0xd800 && c <= 0xdbff ? 2 : 1));
}

const validEscape = (s: string, i: number, to: number) => s.charCodeAt(i) === 92 && i + 1 < to && !isNl(s.charCodeAt(i + 1));

export class CssTokenizer {
  constructor(readonly s: string, readonly to: number) {}

  next(i: number): Tok {
    const s = this.s;
    const to = this.to;
    const c = s.charCodeAt(i);
    if (c === 47 /* / */ && s.charCodeAt(i + 1) === 42 /* * */ && i + 1 < to) {
      const e = s.indexOf('*/', i + 2);
      if (e < 0 || e + 2 > to) return { kind: 'comment', start: i, end: to, open: true };
      return { kind: 'comment', start: i, end: e + 2 };
    }
    if (isWs(c)) {
      let j = i + 1;
      while (j < to && isWs(s.charCodeAt(j))) j++;
      return { kind: 'ws', start: i, end: j };
    }
    if (c === 34 || c === 39) {
      let j = i + 1;
      while (j < to) {
        const d = s.charCodeAt(j);
        if (d === c) return { kind: 'string', start: i, end: j + 1 };
        if (isNl(d)) return { kind: 'string', start: i, end: j, open: true, bad: true }; // bad string: the newline is not part of it
        if (d === 92) {
          if (j + 1 >= to) { j++; break; }
          const n = nlLen(s, j + 1);
          j = n ? j + 1 + n : escapeEnd(s, j, to);
          continue;
        }
        j++;
      }
      return { kind: 'string', start: i, end: to, open: true };
    }
    if (isName(c) || validEscape(s, i, to)) {
      let j = i;
      let plain = true;
      while (j < to) {
        const d = s.charCodeAt(j);
        if (isName(d)) { j++; continue; }
        if (validEscape(s, j, to)) { j = escapeEnd(s, j, to); plain = false; continue; }
        break;
      }
      if (j < to && s.charCodeAt(j) === 40 /* ( */) {
        if (plain && j - i === 3 && s.slice(i, j).toLowerCase() === 'url') {
          let k = j + 1;
          while (k < to && isWs(s.charCodeAt(k))) k++;
          const q = s.charCodeAt(k);
          if (q !== 34 && q !== 39) {
            // unquoted url(...): runs to the first unescaped ')' (a bad url swallows its remnants the same way)
            let bad = false;
            while (k < to) {
              const d = s.charCodeAt(k);
              if (d === 41) return { kind: 'url', start: i, end: k + 1, bad };
              if (validEscape(s, k, to)) { k = escapeEnd(s, k, to); continue; }
              if (d === 92 || d === 34 || d === 39 || d === 40 || d <= 8 || d === 11 || (d >= 14 && d <= 31) || d === 127) bad = true;
              else if (isWs(d)) {
                let w = k;
                while (w < to && isWs(s.charCodeAt(w))) w++;
                if (w < to && s.charCodeAt(w) !== 41) bad = true;
                k = w;
                continue;
              }
              k++;
            }
            return { kind: 'url', start: i, end: to, open: true, bad };
          }
        }
        return { kind: 'fn', start: i, end: j + 1 };
      }
      return { kind: 'ident', start: i, end: j };
    }
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < to) return { kind: 'char', start: i, end: i + 2 };
    return { kind: 'char', start: i, end: i + 1 };
  }
}

const OPEN: Record<string, string> = { '{': '}', '(': ')', '[': ']' };

/** Unescape an identifier and normalise it as a property / at-rule name. */
export function cssUnescape(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\' || i + 1 >= raw.length) { out += raw[i]; continue; }
    let j = i + 1;
    let hex = '';
    while (j < raw.length && hex.length < 6 && /[0-9a-fA-F]/.test(raw[j])) hex += raw[j++];
    if (hex) {
      const cp = parseInt(hex, 16);
      out += cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '�' : String.fromCodePoint(cp);
      if (j < raw.length && /[ \t\n\r\f]/.test(raw[j])) j += raw[j] === '\r' && raw[j + 1] === '\n' ? 2 : 1;
      i = j - 1;
    } else {
      out += raw[j];
      i = j;
    }
  }
  return out;
}

export function normPropName(raw: string): string {
  const u = cssUnescape(raw);
  return u.startsWith('--') ? u : u.toLowerCase();
}

const GROUP = new Set(['media', 'supports', 'layer', 'container']);
const RO_GROUP = new Set(['scope', 'starting-style', 'document', '-moz-document']);
const DECL_AT = new Set(['font-face', 'page', 'property', 'counter-style', 'font-palette-values', 'view-transition', 'position-try']);
const KEYFRAMES = /^(-webkit-|-moz-|-o-)?keyframes$/;

export class CssScanner {
  private t: CssTokenizer;
  constructor(readonly s: string, readonly from: number, readonly to: number) {
    this.t = new CssTokenizer(s, to);
  }

  /** index of the '}' matching a '{' whose content starts at i (end of input when unterminated) */
  blockEnd(i: number): number {
    const s = this.s;
    const stack: string[] = [];
    while (i < this.to) {
      const k = this.t.next(i);
      if (k.kind === 'fn') stack.push(')');
      else if (k.kind === 'char') {
        const ch = s[i];
        if (OPEN[ch]) stack.push(OPEN[ch]);
        else if (ch === '}' || ch === ')' || ch === ']') {
          if (!stack.length) { if (ch === '}') return i; }
          else if (stack[stack.length - 1] === ch) stack.pop();
        }
      }
      i = k.end;
    }
    return this.to;
  }

  private skipWsComments(i: number, end: number, top: boolean): number {
    const s = this.s;
    while (i < end) {
      const c = s.charCodeAt(i);
      if (isWs(c)) { i++; continue; }
      if (c === 47 && s.charCodeAt(i + 1) === 42) { i = this.t.next(i).end; continue; }
      if (top && s.startsWith('<!--', i)) { i += 4; continue; }
      if (top && s.startsWith('-->', i)) { i += 3; continue; }
      break;
    }
    return i;
  }

  /** end of the last significant token in [a, b) (whitespace and comments excluded), or a */
  private trimEnd(a: number, b: number): number {
    let last = a;
    let i = a;
    while (i < b) {
      const k = this.t.next(i);
      if (k.kind !== 'ws' && k.kind !== 'comment') last = Math.min(k.end, b);
      i = k.end;
    }
    return last;
  }

  private identStartAt(i: number): boolean {
    const s = this.s;
    if (i >= this.to) return false;
    const c = s.charCodeAt(i);
    if (isNameStart(c) || validEscape(s, i, this.to)) return true;
    if (c === 45) {
      const d = s.charCodeAt(i + 1);
      return i + 1 < this.to && (isNameStart(d) || d === 45 || validEscape(s, i + 1, this.to));
    }
    return false;
  }

  scan(): CssRule[] {
    return this.list(this.from, this.to, null, 'top');
  }

  private list(from: number, end: number, parent: CssRule | null, mode: 'top' | 'group' | 'keyframes'): CssRule[] {
    const out: CssRule[] = [];
    let i = from;
    for (;;) {
      i = this.skipWsComments(i, end, mode === 'top');
      if (i >= end) break;
      const r = this.s[i] === '@' && this.identStartAt(i + 1) ? this.atRule(i, end, parent) : this.qualified(i, end, parent, mode === 'keyframes' ? 'keyframe' : 'style');
      if (!r) break;
      out.push(r);
      i = r.end;
    }
    return out;
  }

  private qualified(i: number, end: number, parent: CssRule | null, kind: 'style' | 'keyframe'): CssRule | null {
    const s = this.s;
    const start = i;
    const stack: string[] = [];
    while (i < end) {
      const k = this.t.next(i);
      if (k.kind === 'fn') stack.push(')');
      else if (k.kind === 'char') {
        const ch = s[i];
        if (ch === '{' && !stack.length) break;
        if (OPEN[ch]) stack.push(OPEN[ch]);
        else if ((ch === ')' || ch === ']' || ch === '}') && stack.length && stack[stack.length - 1] === ch) stack.pop();
      }
      i = k.end;
    }
    if (i >= end) return null; // prelude without a block: dropped by the browser too
    const blockStart = i;
    const blockEnd = Math.min(this.blockEnd(i + 1), end);
    const closed = blockEnd < end;
    const r: CssRule = {
      kind, atName: '', start, preludeEnd: this.trimEnd(start, blockStart), blockStart, blockEnd,
      end: closed ? blockEnd + 1 : end, closed, decls: [], children: [], parent, readOnly: null,
    };
    const d = this.decls(blockStart + 1, blockEnd);
    if (d.nested) r.readOnly = 'uses CSS nesting (nested rules or at-rules inside a rule are not edited)';
    else r.decls = d.decls;
    return r;
  }

  private atRule(i: number, end: number, parent: CssRule | null): CssRule {
    const s = this.s;
    const start = i;
    const nameTok = this.t.next(i + 1);
    const atName = normPropName(s.slice(nameTok.start, nameTok.end)).toLowerCase();
    let j = nameTok.kind === 'fn' ? nameTok.end - 1 : nameTok.end;
    const stack: string[] = [];
    let block = -1;
    while (j < end) {
      const k = this.t.next(j);
      if (k.kind === 'fn') stack.push(')');
      else if (k.kind === 'char') {
        const ch = s[j];
        if (!stack.length && ch === ';') {
          return { kind: 'statement', atName, start, preludeEnd: this.trimEnd(start, j), blockStart: -1, blockEnd: -1, end: j + 1, closed: true, decls: [], children: [], parent, readOnly: null };
        }
        if (!stack.length && ch === '{') { block = j; break; }
        if (OPEN[ch]) stack.push(OPEN[ch]);
        else if ((ch === ')' || ch === ']' || ch === '}') && stack.length && stack[stack.length - 1] === ch) stack.pop();
      }
      j = k.end;
    }
    if (block < 0) {
      return { kind: 'statement', atName, start, preludeEnd: this.trimEnd(start, end), blockStart: -1, blockEnd: -1, end, closed: false, decls: [], children: [], parent, readOnly: null };
    }
    const blockEnd = Math.min(this.blockEnd(block + 1), end);
    const closed = blockEnd < end;
    const r: CssRule = {
      kind: 'opaque', atName, start, preludeEnd: this.trimEnd(start, block), blockStart: block, blockEnd,
      end: closed ? blockEnd + 1 : end, closed, decls: [], children: [], parent, readOnly: null,
    };
    if (GROUP.has(atName) || RO_GROUP.has(atName)) {
      r.kind = 'group';
      r.children = this.list(block + 1, blockEnd, r, 'group');
      if (RO_GROUP.has(atName)) markReadOnly(r.children, `inside @${atName} (not edited)`);
    } else if (KEYFRAMES.test(atName)) {
      r.kind = 'keyframes';
      r.children = this.list(block + 1, blockEnd, r, 'keyframes');
    } else if (DECL_AT.has(atName)) {
      r.kind = 'decls';
      const d = this.decls(block + 1, blockEnd);
      if (d.nested) r.readOnly = `@${atName} with nested rules`;
      else r.decls = d.decls;
    }
    return r;
  }

  /** Declarations of a block's content [from, to). `nested` when the block holds rules or at-rules. */
  decls(from: number, to: number): { decls: CssDecl[]; nested: boolean } {
    const s = this.s;
    const out: CssDecl[] = [];
    let nested = false;
    let i = from;
    while (i < to) {
      const sig: Tok[] = [];
      const stack: string[] = [];
      let semi = -1;
      let bad = false;
      while (i < to) {
        const k = this.t.next(i);
        if (k.end > to) k.end = to;
        if (k.bad) bad = true;
        if (k.kind === 'fn') stack.push(')');
        else if (k.kind === 'char') {
          const ch = s[i];
          if (!stack.length && ch === ';') { semi = i; i++; break; }
          if (ch === '{') { if (!stack.length) nested = true; stack.push('}'); }
          else if (OPEN[ch]) stack.push(OPEN[ch]);
          else if ((ch === ')' || ch === ']' || ch === '}') && stack.length && stack[stack.length - 1] === ch) stack.pop();
        }
        if (k.kind !== 'ws' && k.kind !== 'comment') sig.push(k);
        i = k.end;
      }
      if (!sig.length) continue;
      const first = sig[0];
      if (s[first.start] === '@') { nested = true; continue; }
      const second = sig[1];
      if (first.kind !== 'ident' || !second || second.kind !== 'char' || s[second.start] !== ':') continue; // junk, skipped by browsers too
      if (bad) continue; // a bad string / bad url makes the declaration invalid
      const rest = sig.slice(2);
      let n = rest.length;
      let important = false;
      if (n >= 2 && rest[n - 1].kind === 'ident' && /^important$/i.test(s.slice(rest[n - 1].start, rest[n - 1].end)) && s.slice(rest[n - 2].start, rest[n - 2].end) === '!') {
        important = true;
        n -= 2;
      }
      const valueStart = n > 0 ? rest[0].start : second.end;
      const valueEnd = n > 0 ? rest[n - 1].end : valueStart;
      out.push({
        prop: normPropName(s.slice(first.start, first.end)),
        start: first.start,
        nameEnd: first.end,
        colon: second.start,
        valueStart,
        valueEnd,
        important,
        end: rest.length ? rest[rest.length - 1].end : second.end,
        semi,
      });
    }
    return { decls: out, nested };
  }
}

function markReadOnly(rules: CssRule[], why: string) {
  for (const r of rules) {
    r.readOnly ||= why;
    markReadOnly(r.children, why);
  }
}

/** Scan css text in [from, to) of `s` (offsets stay absolute). */
export function scanCss(s: string, from = 0, to = s.length): CssRule[] {
  return new CssScanner(s, from, to).scan();
}

/** All rules in document order (depth first). */
export function flattenRules(rules: CssRule[]): CssRule[] {
  const out: CssRule[] = [];
  const walk = (l: CssRule[]) => {
    for (const r of l) {
      out.push(r);
      walk(r.children);
    }
  };
  walk(rules);
  return out;
}

/** Declarations of a style="" attribute value or any declaration list, with the same rules as in a block. */
export function scanDeclList(s: string, from = 0, to = s.length): { decls: CssDecl[]; nested: boolean } {
  return new CssScanner(s, from, to).decls(from, to);
}

export interface ValueProblem {
  ok: boolean;
  reason?: string;
}

/**
 * Can `v` be written as a declaration value without changing the structure around it?
 * Unterminated strings/comments/url(), unbalanced brackets, a top-level ';', braces, a trailing backslash
 * or `</style` are refused.
 */
export function checkCssValue(v: string): ValueProblem {
  if (/<\/style/i.test(v)) return { ok: false, reason: 'the value contains "</style", which would end the <style> element' };
  if (/[\r\n\f]/.test(v)) return { ok: false, reason: 'line breaks are not allowed in a value' };
  if (/\\$/.test(v.replace(/\\\\/g, ''))) return { ok: false, reason: 'the value ends with a backslash' };
  const t = new CssTokenizer(v, v.length);
  const stack: string[] = [];
  let i = 0;
  while (i < v.length) {
    const k = t.next(i);
    if (k.open) return { ok: false, reason: `unterminated ${k.kind === 'url' ? 'url()' : k.kind}` };
    if (k.bad) return { ok: false, reason: `invalid ${k.kind === 'url' ? 'url() (quote it if it contains spaces or quotes)' : k.kind}` };
    if (k.kind === 'fn') stack.push(')');
    else if (k.kind === 'char') {
      const ch = v[i];
      if (ch === ';') return { ok: false, reason: 'a ";" would end the declaration' };
      if (ch === '{' || ch === '}') return { ok: false, reason: 'braces are not allowed in a value' };
      if (ch === '(' || ch === '[') stack.push(OPEN[ch]);
      else if (ch === ')' || ch === ']') {
        if (stack[stack.length - 1] !== ch) return { ok: false, reason: 'unbalanced brackets' };
        stack.pop();
      } else if (ch === '!') return { ok: false, reason: '"!" is only allowed as a trailing !important' };
    }
    i = k.end;
  }
  if (stack.length) return { ok: false, reason: 'unbalanced brackets' };
  return { ok: true };
}
