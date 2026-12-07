// A small tokenizer for inline scripts. It does not build a syntax tree: it only has to know, byte-exactly,
// where string literals, template literal pieces, numeric literals and (in Babel/JSX scripts) the text
// between JSX tags are, and it must not be derailed by comments, regular expressions or apostrophes in JSX text.

export interface JsString {
  k: 'str';
  /** inner range, without the quotes */
  start: number;
  end: number;
  quote: string;
  /** a JSX attribute value (`title="..."`): no backslash escapes, character references instead */
  jsxAttr: boolean;
}
export interface JsTemplate {
  k: 'tpl';
  /** inner range, without the backticks */
  start: number;
  end: number;
  /** the literal pieces between the `${...}` parts */
  quasis: { start: number; end: number }[];
}
export interface JsNumber {
  k: 'num';
  start: number;
  end: number;
  /** inside a `${...}` of a template literal */
  inTpl: boolean;
  /** `code`: by its position this is a setting of the program (radix, index, duration, comparison), not content */
  role: 'value' | 'code';
}
export interface JsxText {
  k: 'jsx';
  /** raw text between two JSX tags / expressions; contains at least one non-space character */
  start: number;
  end: number;
}
export type JsTok = JsString | JsTemplate | JsNumber | JsxText;

interface Frame {
  kind: 'call' | 'group' | 'index' | 'array' | 'brace';
  callee: string;
  arg: number;
}

const ID_START = /[A-Za-z_$ª-￿]/;
const ID_PART = /[A-Za-z0-9_$ª-￿]/;
const NUM = /^(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?/;
const REGEX_OK_KW = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof', 'yield', 'await']);
const OPS = ['>>>=', '===', '!==', '**=', '<<=', '>>=', '>>>', '...', '&&=', '||=', '??=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '++', '--', '+=', '-=', '*=', '/=', '%=', '**', '<<', '>>', '?.'];

/** functions whose plain number arguments are settings (radix, digits, positions, milliseconds) */
const TECH_CALL = /^(?:toFixed|toPrecision|toString|padStart|padEnd|slice|substring|substr|splice|charAt|charCodeAt|at|repeat|pow|min|max|clamp|floor|ceil|round)$/;
const TECH_CALL_LATER_ARG = /^(?:parseInt|setTimeout|setInterval|debounce|throttle)$/;
const TECH_KEY = /^(?:duration|delay|timeout|interval|stagger|speed|ms|radix|z-?index|tension|border(?:width|radius)|linewidth|strokewidth|font(?:size|weight)|padding|opacity|cutout|barthickness|pointradius|tabsize|threshold)$/i;
const COMPARE = new Set(['<', '>', '<=', '>=', '==', '===', '!=', '!==', '%']);

class Scanner {
  out: JsTok[] = [];
  private pk: '' | 'id' | 'num' | 'str' | 'p' = '';
  private pt = '';
  private p2k: '' | 'id' | 'num' | 'str' | 'p' = '';
  private p2t = '';
  private stack: Frame[] = [];
  private tpl = 0;

  constructor(private src: string, private to: number, private jsx: boolean) {}

  private setPrev(k: 'id' | 'num' | 'str' | 'p', t: string) {
    this.p2k = this.pk; this.p2t = this.pt;
    this.pk = k; this.pt = t;
  }

  /** is the scanner where an expression starts (a `/` is a regex, a `<` is JSX)? */
  private exprPos(): boolean {
    if (this.pk === '') return true;
    if (this.pk === 'p') return this.pt !== ')' && this.pt !== ']' && this.pt !== '}';
    if (this.pk === 'id') return REGEX_OK_KW.has(this.pt);
    return false;
  }

  private peekOp(i: number): string {
    const { src, to } = this;
    while (i < to && /\s/.test(src[i])) i++;
    if (i >= to) return '';
    for (const op of OPS) if (src.startsWith(op, i)) return op;
    return ID_PART.test(src[i]) || src[i] === '"' || src[i] === "'" || src[i] === '`' ? '' : src[i];
  }

  private roleOf(text: string, end: number): 'value' | 'code' {
    const prev = this.pk === 'p' ? this.pt : '';
    const next = this.peekOp(end);
    const top = this.stack[this.stack.length - 1];
    const whole = (prev === '(' || prev === ',') && (next === ')' || next === ',');
    if (top && top.kind === 'call' && whole) {
      if (TECH_CALL.test(top.callee)) return 'code';
      if (top.arg >= 1 && TECH_CALL_LATER_ARG.test(top.callee)) return 'code';
    }
    if (top && top.kind === 'index' && prev === '[' && next === ']') return 'code';
    if (top && (top.kind === 'call' || top.kind === 'group') && top.callee === 'for') return 'code';
    if (COMPARE.has(prev) || COMPARE.has(next)) return 'code';
    if (prev === '+=' || prev === '-=') return 'code';
    if ((prev === '+' || prev === '-') && (text === '1' || text === '2') && (this.p2k === 'id' || this.p2k === 'num' || this.p2t === ')' || this.p2t === ']')) return 'code';
    if ((next === '+' || next === '-') && text === '1' && prev !== ':' && prev !== ',' && prev !== '[') return 'code';
    if (prev === ':' && (this.p2k === 'id' || this.p2k === 'str') && TECH_KEY.test(this.p2t)) return 'code';
    if (prev === '=' && this.p2k === 'id' && TECH_KEY.test(this.p2t)) return 'code';
    return 'value';
  }

  /** Scans code from `i`. With `stop`, returns the position after the `}` that closes the enclosing `${` / `{`. */
  code(i: number, stop: boolean): number {
    const { src, to } = this;
    const base = this.stack.length;
    while (i < to) {
      const c = src[i];
      const n = src[i + 1];
      if (c === ' ' || c === '\n' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '/' && n === '/') { while (i < to && src[i] !== '\n') i++; continue; }
      if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 || e >= to ? to : e + 2; continue; }
      if (c === '"' || c === "'") {
        const s = i + 1;
        i++;
        while (i < to && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') i++; i++; }
        if (i < to && src[i] === c) this.out.push({ k: 'str', start: s, end: i, quote: c, jsxAttr: false });
        this.setPrev('str', src.slice(s, Math.min(i, s + 40)));
        i++;
        continue;
      }
      if (c === '`') { i = this.template(i); continue; }
      if (c === '/' && this.exprPos()) {
        const e = this.regexEnd(i);
        if (e > 0) { i = e; this.setPrev('str', ''); continue; }
      }
      const digit = c >= '0' && c <= '9';
      if (digit || (c === '.' && n !== undefined && n >= '0' && n <= '9' && !(this.pk === 'id' || this.pk === 'num' || this.pk === 'str' || this.pt === ')' || this.pt === ']'))) {
        if (c === '0' && n !== undefined && /[xXbBoO]/.test(n)) {
          i += 2;
          while (i < to && ID_PART.test(src[i])) i++;
          this.setPrev('num', '');
          continue;
        }
        const m = NUM.exec(src.slice(i, Math.min(to, i + 60)));
        const len = m ? m[0].length : 1;
        let end = i + len;
        const after = src[end] ?? '';
        if (m && !ID_PART.test(after) && !m[0].includes('_')) {
          const text = m[0];
          this.out.push({ k: 'num', start: i, end, inTpl: this.tpl > 0, role: this.roleOf(text, end) });
        } else {
          while (end < to && ID_PART.test(src[end])) end++;
        }
        this.setPrev('num', src.slice(i, end));
        i = end;
        continue;
      }
      if (ID_START.test(c)) {
        const s = i;
        while (i < to && ID_PART.test(src[i])) i++;
        this.setPrev('id', src.slice(s, i));
        continue;
      }
      if (c === '<' && this.jsx && this.exprPos() && n !== undefined && /[A-Za-z_$>]/.test(n)) {
        i = this.jsxElement(i);
        this.setPrev('str', '');
        continue;
      }
      let op = c;
      for (const o of OPS) if (src.startsWith(o, i)) { op = o; break; }
      if (op === '(') {
        this.stack.push({ kind: this.pk === 'id' ? 'call' : 'group', callee: this.pk === 'id' ? this.pt : '', arg: 0 });
      } else if (op === '[') {
        this.stack.push({ kind: this.exprPos() ? 'array' : 'index', callee: '', arg: 0 });
      } else if (op === '{') {
        this.stack.push({ kind: 'brace', callee: '', arg: 0 });
      } else if (op === ')' || op === ']') {
        if (this.stack.length > base) this.stack.pop();
      } else if (op === '}') {
        if (this.stack.length > base) this.stack.pop();
        else if (stop) return i + 1;
      } else if (op === ',') {
        const top = this.stack[this.stack.length - 1];
        if (top) top.arg++;
      }
      this.setPrev('p', op);
      i += op.length;
    }
    this.stack.length = Math.min(this.stack.length, base);
    return to;
  }

  /** `/.../flags` starting at i, or -1 when this `/` cannot be a regular expression */
  private regexEnd(i: number): number {
    const { src, to } = this;
    let j = i + 1;
    let cls = false;
    while (j < to) {
      const c = src[j];
      if (c === '\n' || c === '\r') return -1;
      if (c === '\\') { j += 2; continue; }
      if (c === '[') cls = true;
      else if (c === ']') cls = false;
      else if (c === '/' && !cls) {
        j++;
        while (j < to && /[a-z]/.test(src[j])) j++;
        return j;
      }
      j++;
    }
    return -1;
  }

  /** runs `code` for an embedded expression, which starts in expression position and leaves a value behind */
  private embedded(i: number): number {
    const save = [this.pk, this.pt, this.p2k, this.p2t] as const;
    this.pk = ''; this.pt = ''; this.p2k = ''; this.p2t = '';
    const j = this.code(i, true);
    [this.pk, this.pt, this.p2k, this.p2t] = save;
    return j;
  }

  private template(i: number): number {
    const { src, to } = this;
    const start = i + 1;
    const quasis: { start: number; end: number }[] = [];
    let qs = start;
    i = start;
    while (i < to) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') {
        quasis.push({ start: qs, end: i });
        this.out.push({ k: 'tpl', start, end: i, quasis });
        this.setPrev('str', '');
        return i + 1;
      }
      if (c === '$' && src[i + 1] === '{') {
        quasis.push({ start: qs, end: i });
        this.tpl++;
        i = this.embedded(i + 2);
        this.tpl--;
        qs = i;
        continue;
      }
      i++;
    }
    this.setPrev('str', '');
    return to;
  }

  /** `<Tag attr="..." other={expr}>children</Tag>` starting at the `<`; returns the position after the element */
  private jsxElement(i: number): number {
    const { src, to } = this;
    i++;
    while (i < to && /[A-Za-z0-9_$.:-]/.test(src[i])) i++;
    // attributes
    for (;;) {
      while (i < to && /\s/.test(src[i])) i++;
      if (i >= to) return to;
      const c = src[i];
      if (c === '/' && src[i + 1] === '>') return i + 2;
      if (c === '>') { i++; break; }
      if (c === '{') { i = this.embedded(i + 1); continue; }
      const s = i;
      while (i < to && !/[\s=/>{]/.test(src[i])) i++;
      if (i === s) { i++; continue; }
      while (i < to && /\s/.test(src[i])) i++;
      if (src[i] !== '=') continue;
      i++;
      while (i < to && /\s/.test(src[i])) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const e = src.indexOf(q, i + 1);
        if (e < 0 || e >= to) return to;
        this.out.push({ k: 'str', start: i + 1, end: e, quote: q, jsxAttr: true });
        i = e + 1;
      } else if (q === '{') i = this.embedded(i + 1);
      else if (q === '<') i = this.jsxElement(i);
    }
    // children
    for (;;) {
      const s = i;
      while (i < to && src[i] !== '<' && src[i] !== '{') i++;
      if (i > s && /\S/.test(src.slice(s, i))) this.out.push({ k: 'jsx', start: s, end: i });
      if (i >= to) return to;
      if (src[i] === '{') { i = this.embedded(i + 1); continue; }
      if (src[i + 1] === '/') {
        const e = src.indexOf('>', i);
        return e < 0 || e >= to ? to : e + 1;
      }
      i = this.jsxElement(i);
    }
  }
}

/** String, template, number and JSX-text tokens of `src[from,to)`, in source order. */
export function scanJs(src: string, from: number, to: number, opts: { jsx?: boolean } = {}): JsTok[] {
  const s = new Scanner(src, to, opts.jsx === true);
  s.code(from, false);
  return s.out.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** What a `<script type>` holds: plain JavaScript, JavaScript with JSX (Babel), or something that is not script code. */
export function scriptKind(type: string | undefined): 'js' | 'jsx' | null {
  const t = (type ?? '').trim().toLowerCase();
  if (!t || /^(text|application)\/(javascript|ecmascript)$|^module$/.test(t)) return 'js';
  if (/^text\/(babel|jsx)$/.test(t)) return 'jsx';
  return null;
}
