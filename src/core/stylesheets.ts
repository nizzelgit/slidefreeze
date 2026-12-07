/**
 * The document's own stylesheets: every inline <style> element, scanned into rules with exact source ranges,
 * plus the operations that edit one declaration of one rule as a minimal patch.
 *
 * Rules are addressed in two ways:
 *  - RuleRef (shell -> op): the <style> element's start offset, the rule's start offset and its exact source
 *    text. An op refuses when the rule at that place no longer has that text.
 *  - LiveRuleId (canvas <-> shell): what the page's CSSOM can see of a rule without trusting indexes:
 *    the <style> element's data-wysiwyg-id, the keys of the grouping rules around it, a fingerprint of the
 *    browser's serialisation of the rule (cssText) and which of the rules with that same path and fingerprint
 *    it is (k of n). The shell computes the same for the source rules by letting the browser parse each rule's
 *    source text on its own (`RuleNormalizer`), so a rule the browser dropped or a script changed never matches.
 */
import { canEncode, type FileEncoding } from './codec';
import { checkCssValue, flattenRules, scanCss, type CssDecl, type CssRule } from './cssscan';
import { EditError } from './errors';
import type { EditCtx, OpResult } from './ops';
import { fingerprint, type Patch } from './patch';
import type { ElInfo, SourceMap } from './sourcemap';

export interface DocSheet {
  el: ElInfo;
  /** range of the CSS text (the element's content) */
  start: number;
  end: number;
  rules: CssRule[];
  /** all rules, depth first */
  flat: CssRule[];
  /** why nothing in this sheet may be edited */
  readOnly: string | null;
  /** the element's media attribute ('' when absent) */
  media: string;
}

const cache = new WeakMap<SourceMap, DocSheet[]>();

function isCssStyle(e: ElInfo): boolean {
  if (e.implicit || e.tagLower !== 'style') return false;
  const type = e.attrs.get('type');
  if (type && type.hasValue && type.value.trim() !== '' && type.value.trim().toLowerCase() !== 'text/css') return false;
  return true;
}

/** Every inline stylesheet of the document, in document order. */
export function docSheets(map: SourceMap): DocSheet[] {
  const hit = cache.get(map);
  if (hit) return hit;
  const out: DocSheet[] = [];
  for (const e of map.els) {
    if (!isCssStyle(e)) continue;
    let readOnly: string | null = null;
    if (e.foreign) readOnly = 'an SVG <style> element (its text is XML, not raw CSS)';
    else if (e.readOnly) readOnly = e.readOnly;
    else if (!e.endTag) readOnly = 'the <style> element has no end tag';
    const start = e.inner.start;
    const end = e.inner.end;
    const rules = e.foreign ? [] : scanCss(map.text, start, end);
    out.push({ el: e, start, end, rules, flat: flattenRules(rules), readOnly, media: e.attrs.get('media')?.value.trim() ?? '' });
  }
  cache.set(map, out);
  return out;
}

export function sheetOf(map: SourceMap, styleStart: number): DocSheet | null {
  return docSheets(map).find((s) => s.el.start === styleStart) ?? null;
}

/** Why a rule cannot be edited, or null. */
export function ruleBlocker(sheet: DocSheet, r: CssRule): string | null {
  if (sheet.readOnly) return `This rule is in ${sheet.readOnly}.`;
  if (r.kind !== 'style') return 'Only style rules (selector { ... }) are edited here.';
  if (r.readOnly) return `This rule ${r.readOnly}.`;
  for (let p = r.parent; p; p = p.parent) {
    if (p.readOnly) return `This rule is ${p.readOnly}.`;
    if (p.kind !== 'group') return 'This rule is not inside a plain grouping rule.';
  }
  return null;
}

// ---------------------------------------------------------------- RuleRef

export interface RuleRef {
  /** start offset of the <style> element */
  styleStart: number;
  /** start offset of the rule (its selector) */
  ruleStart: number;
  /** exact source text of the rule when it was picked */
  ruleText: string;
}

export function ruleRefOf(map: SourceMap, sheet: DocSheet, r: CssRule): RuleRef {
  return { styleStart: sheet.el.start, ruleStart: r.start, ruleText: map.text.slice(r.start, r.end) };
}

export function findRule(map: SourceMap, ref: RuleRef): { sheet: DocSheet; rule: CssRule } {
  const sheet = sheetOf(map, ref.styleStart);
  if (!sheet) throw new EditError('not-found', 'The <style> element of this rule is no longer in the document.');
  const rule = sheet.flat.find((r) => r.start === ref.ruleStart);
  if (!rule || map.text.slice(rule.start, rule.end) !== ref.ruleText) {
    throw new EditError('not-found', 'This rule changed in the meantime; select the element again.');
  }
  return { sheet, rule };
}

export const selectorText = (map: SourceMap, r: CssRule) => map.text.slice(r.start, r.preludeEnd).replace(/\s+/g, ' ');

/** Label of a rule with the at-rules around it, e.g. `@media (max-width: 600px) › .a`. */
export function ruleLabel(map: SourceMap, r: CssRule): string {
  const parts: string[] = [];
  for (let p: CssRule | null = r; p; p = p.parent) parts.unshift(selectorText(map, p));
  return parts.join(' › ');
}

/** The declaration of `prop` that is in effect inside one rule: the last !important one, else the last one. */
export function effectiveDecl(r: CssRule, prop: string): CssDecl | null {
  const ds = r.decls.filter((d) => d.prop === prop);
  if (!ds.length) return null;
  const imp = ds.filter((d) => d.important);
  return (imp.length ? imp : ds)[(imp.length ? imp : ds).length - 1];
}

// ------------------------------------------------------------- formatting

function lineStart(s: string, pos: number): number {
  return Math.max(s.lastIndexOf('\n', pos - 1), s.lastIndexOf('\r', pos - 1)) + 1;
}

function indentOf(s: string, pos: number): string {
  return /^[ \t]*/.exec(s.slice(lineStart(s, pos), pos))![0];
}

/** Only spaces/tabs between the line start and pos. */
const ownLine = (s: string, pos: number) => /^[ \t]*$/.test(s.slice(lineStart(s, pos), pos));

/** Newline sequence that ends the line before the one containing pos (falls back to `eol`). */
function eolBefore(s: string, pos: number, eol: string): string {
  const ls = lineStart(s, pos);
  if (ls >= 2 && s[ls - 1] === '\n' && s[ls - 2] === '\r') return '\r\n';
  if (ls >= 1 && s[ls - 1] === '\n') return '\n';
  if (ls >= 1 && s[ls - 1] === '\r') return '\r';
  return eol;
}

/** Indentation step used in this sheet (declaration indent minus rule indent), '  ' when unknown. */
function indentUnit(s: string, sheet: DocSheet): string {
  for (const r of sheet.flat) {
    const d = r.decls[0];
    if (!d || !ownLine(s, d.start) || !ownLine(s, r.start)) continue;
    const ri = indentOf(s, r.start);
    const di = indentOf(s, d.start);
    if (di.length > ri.length && di.startsWith(ri)) return di.slice(ri.length);
  }
  return '  ';
}

/** `: ` or `:` as written in the sheet (most common), and whether a rule's last declaration ends with ';'. */
function sheetStyle(s: string, sheet: DocSheet): { sep: string; lastSemi: boolean } {
  let spaced = 0, tight = 0, semi = 0, bare = 0;
  for (const r of sheet.flat) {
    for (const d of r.decls) {
      const between = s.slice(d.colon + 1, d.valueStart);
      if (between === '') tight++;
      else if (between === ' ') spaced++;
    }
    const last = r.decls[r.decls.length - 1];
    if (last) { if (last.semi >= 0) semi++; else bare++; }
  }
  return { sep: tight > spaced ? ':' : ': ', lastSemi: semi >= bare };
}

/** Characters the file's encoding cannot hold become CSS escapes (raw text: entities are not decoded there). */
export function cssEscapeUnencodable(v: string, enc: FileEncoding): string {
  if (canEncode(v, enc)) return v;
  let out = '';
  for (const ch of v) out += canEncode(ch, enc) ? ch : `\\${ch.codePointAt(0)!.toString(16)} `;
  return out;
}

/** Clean a value typed by the user for a stylesheet; throws EditError when it cannot be written safely. */
export function prepareCssValue(raw: string, enc: FileEncoding): { value: string; important: boolean } {
  let v = raw.replace(/[\r\n\f]+/g, ' ').trim();
  let important = false;
  const m = /\s*!\s*important\s*$/i.exec(v);
  if (m) { important = true; v = v.slice(0, m.index).trim(); }
  const chk = checkCssValue(v);
  if (!chk.ok) throw new EditError('invalid', `This value cannot be written into the stylesheet: ${chk.reason}.`);
  return { value: cssEscapeUnencodable(v, enc), important };
}

const PROP_OK = /^(--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/;

// --------------------------------------------------------------------- ops

/** Structural signature of a sheet: every rule's prelude and declarations (with values). */
function signature(s: string, sheet: DocSheet): string[] {
  return sheet.flat.map((r) => `${r.kind}|${s.slice(r.start, r.preludeEnd)}|${r.readOnly ?? ''}|${r.decls.map((d) => `${d.prop}:${s.slice(d.valueStart, d.valueEnd)}${d.important ? '!' : ''}`).join(';')}`);
}

function declSig(s: string, d: CssDecl) {
  return `${d.prop}:${s.slice(d.valueStart, d.valueEnd)}${d.important ? '!' : ''}`;
}

/**
 * Set (value) or remove (null) property `prop` in one style rule.
 * - an existing declaration (the one in effect inside the rule) gets its value replaced, `!important` kept;
 * - otherwise a declaration is appended in the rule's own layout (multi-line, single-line or minified);
 * - removal deletes every declaration of `prop` in the rule (with its own line when it sits alone on one).
 */
export function opSetRuleProp(map: SourceMap, ctx: EditCtx, ref: RuleRef, prop: string, raw: string | null): OpResult {
  const { sheet, rule } = findRule(map, ref);
  const why = ruleBlocker(sheet, rule);
  if (why) throw new EditError('read-only', why);
  if (!PROP_OK.test(prop)) throw new EditError('invalid', `invalid CSS property "${prop}"`);
  if (!prop.startsWith('--')) prop = prop.toLowerCase();
  const s = map.text;
  const label = `Rule ${selectorText(map, rule).slice(0, 40)}: ${prop}`;
  const patches: Patch[] = [];
  const ds = rule.decls.filter((d) => d.prop === prop);
  let expectValue: string | null = null;
  let expectImportant = false;

  if (raw === null) {
    if (!ds.length) return { patches: [], label };
    for (const d of ds) patches.push(removalPatch(s, rule, d));
  } else {
    const { value, important } = prepareCssValue(raw, ctx.enc);
    if (value === '' && !prop.startsWith('--')) throw new EditError('invalid', `An empty value is not valid for ${prop}; clear the field to remove the declaration.`);
    const cur = effectiveDecl(rule, prop);
    expectValue = value;
    if (cur) {
      expectImportant = cur.important || important;
      if (s.slice(cur.valueStart, cur.valueEnd) === value && cur.important === expectImportant) return { patches: [], label };
      const text = value + (important && !cur.important ? ' !important' : '');
      if (cur.valueStart === cur.valueEnd && s.slice(cur.colon + 1, cur.valueStart) === '' && sheetStyle(s, sheet).sep === ': ') {
        patches.push({ start: cur.valueStart, end: cur.valueEnd, text: ' ' + text });
      } else patches.push({ start: cur.valueStart, end: cur.valueEnd, text });
    } else {
      expectImportant = important;
      patches.push(insertionPatch(s, ctx, sheet, rule, `${prop}`, value + (important ? ' !important' : '')));
    }
  }
  merge(patches);

  // verification on the re-parsed document: same sheet, same rules, only this rule's `prop` changed
  const before = signature(s, sheet);
  const idx = sheet.flat.indexOf(rule);
  const others = rule.decls.filter((d) => d.prop !== prop).map((d) => declSig(s, d));
  const styleStart = sheet.el.start;
  const ruleStart = rule.start;
  return {
    patches,
    label,
    verify: (nm) => {
      const ns = docSheets(nm).find((x) => x.el.start === styleStart);
      if (!ns) return 'the <style> element was not found after the edit';
      if (ns.flat.length !== sheet.flat.length) return `the stylesheet now has ${ns.flat.length} rules instead of ${sheet.flat.length}`;
      const after = signature(nm.text, ns);
      for (let i = 0; i < after.length; i++) if (i !== idx && after[i] !== before[i]) return `another rule changed (#${i})`;
      const nr = ns.flat[idx];
      if (nr.start !== ruleStart || nr.kind !== 'style' || nr.readOnly) return 'the edited rule could not be read back';
      if (nm.text.slice(nr.start, nr.preludeEnd) !== s.slice(rule.start, rule.preludeEnd)) return 'the selector changed';
      const nOthers = nr.decls.filter((d) => d.prop !== prop).map((d) => declSig(nm.text, d));
      if (nOthers.join(';') !== others.join(';')) return 'other declarations of the rule changed';
      const eff = effectiveDecl(nr, prop);
      if (expectValue === null) return eff ? `${prop} is still declared` : null;
      if (!eff) return `${prop} is not declared after the edit`;
      if (nm.text.slice(eff.valueStart, eff.valueEnd) !== expectValue) return `${prop} reads back as "${nm.text.slice(eff.valueStart, eff.valueEnd)}"`;
      if (eff.important !== expectImportant) return '!important changed';
      return null;
    },
  };
}

function merge(ps: Patch[]) {
  ps.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ps.length; i++) {
    if (ps[i].start < ps[i - 1].end) {
      ps[i - 1].end = Math.max(ps[i - 1].end, ps[i].end);
      ps[i - 1].text += ps[i].text;
      ps.splice(i--, 1);
    }
  }
}

function removalPatch(s: string, rule: CssRule, d: CssDecl): Patch {
  const decls = rule.decls;
  const i = decls.indexOf(d);
  const after = d.semi >= 0 ? d.semi + 1 : d.end;
  // alone on its line: remove the whole line
  if (ownLine(s, d.start)) {
    let e = after;
    while (e < rule.blockEnd && (s[e] === ' ' || s[e] === '\t')) e++;
    const nl = s[e] === '\r' ? (s[e + 1] === '\n' ? 2 : 1) : s[e] === '\n' ? 1 : 0;
    if (nl) return { start: lineStart(s, d.start), end: e + nl, text: '' };
  }
  if (d.semi >= 0) {
    let e = after;
    while (e < rule.blockEnd && (s[e] === ' ' || s[e] === '\t')) e++;
    return { start: d.start, end: e, text: '' };
  }
  // last declaration without ';': also drop the gap after the previous declaration's ';'
  const prev = decls[i - 1];
  if (prev && prev.semi >= 0 && /^[ \t]*$/.test(s.slice(prev.semi + 1, d.start))) return { start: prev.semi + 1, end: d.end, text: '' };
  return { start: d.start, end: d.end, text: '' };
}

function insertionPatch(s: string, ctx: EditCtx, sheet: DocSheet, rule: CssRule, prop: string, value: string): Patch {
  const decls = rule.decls;
  const { sep } = sheetStyle(s, sheet);
  if (decls.length) {
    const last = decls[decls.length - 1];
    const lastSep = s.slice(last.colon + 1, last.valueStart);
    const beforeColon = s.slice(last.nameEnd, last.colon);
    const colon = /^[ \t]*$/.test(beforeColon) && /^[ \t]*$/.test(lastSep) ? `${beforeColon}:${lastSep}` : `:${sep.slice(1)}`;
    const decl = `${prop}${colon}${value}`;
    if (ownLine(s, last.start) && /[\r\n]/.test(s.slice(rule.blockStart, last.start))) {
      const nl = eolBefore(s, last.start, ctx.eol);
      const indent = indentOf(s, last.start);
      if (last.semi >= 0) {
        // after trailing comments on the same line, unless the rule closes there
        let p = last.semi + 1;
        let q = p;
        for (;;) {
          while (q < rule.blockEnd && (s[q] === ' ' || s[q] === '\t')) q++;
          if (s.startsWith('/*', q)) {
            const e = s.indexOf('*/', q + 2);
            if (e < 0 || e + 2 > rule.blockEnd) break;
            q = e + 2;
            p = q;
            continue;
          }
          break;
        }
        if (!(s[q] === '\r' || s[q] === '\n' || q >= rule.blockEnd)) p = last.semi + 1;
        return { start: p, end: p, text: `${nl}${indent}${decl};` };
      }
      return { start: last.end, end: last.end, text: `;${nl}${indent}${decl}` };
    }
    // single line / minified: same gap as between the existing declarations
    let joiner = ' ';
    const prev = decls[decls.length - 2];
    if (prev && prev.semi >= 0 && /^[ \t]*$/.test(s.slice(prev.semi + 1, last.start))) joiner = s.slice(prev.semi + 1, last.start);
    else if (!prev) joiner = /^[ \t]/.test(s.slice(rule.blockStart + 1, last.start)) ? ' ' : '';
    if (last.semi >= 0) return { start: last.semi + 1, end: last.semi + 1, text: `${joiner}${decl};` };
    return { start: last.end, end: last.end, text: `;${joiner}${decl}` };
  }
  const inner = s.slice(rule.blockStart + 1, rule.blockEnd);
  const decl = `${prop}${sep}${value}${sheetStyle(s, sheet).lastSemi || /[\r\n]/.test(inner) ? ';' : ''}`;
  if (/[\r\n]/.test(inner)) {
    const nlm = /\r\n|\n|\r/.exec(inner)!;
    const indent = indentOf(s, rule.start) + indentUnit(s, sheet);
    return { start: rule.blockStart + 1, end: rule.blockStart + 1, text: `${nlm[0]}${indent}${decl}` };
  }
  if (inner.length && /^\s*$/.test(inner)) return { start: rule.blockStart + 1, end: rule.blockStart + 1, text: ` ${decl}` };
  return { start: rule.blockStart + 1, end: rule.blockStart + 1, text: decl };
}

// ------------------------------------------------------------ live identity

/** Browser-side normalisation, injected (the shell uses the CSSOM; tests use a stand-in). */
export interface RuleNormalizer {
  /** fingerprint of the browser's serialisation of this one style rule, or null when the browser drops it */
  rule(text: string): string | null;
  /** key of a grouping at-rule from its prelude text (e.g. `@media screen`), or null when dropped */
  group(prelude: string): string | null;
}

export interface LiveRuleId {
  /** data-wysiwyg-id of the <style> element */
  styleId: number;
  /** keys of the grouping rules around the rule, outermost first */
  path: string[];
  /** fingerprint of the rule's cssText */
  fp: string;
  /** which of the n rules with this path and fingerprint in that sheet */
  k: number;
  n: number;
}

/** What the browser sees of CSS text that came from the HTML source (input stream preprocessing). */
export const cssomText = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\0/g, '�');

const idCache = new WeakMap<RuleNormalizer, WeakMap<DocSheet, Map<CssRule, LiveRuleId | null>>>();

/** LiveRuleId of every editable style rule of a sheet (null for rules the browser drops or that are not editable). */
export function sheetIdentities(map: SourceMap, sheet: DocSheet, norm: RuleNormalizer): Map<CssRule, LiveRuleId | null> {
  let perNorm = idCache.get(norm);
  if (!perNorm) idCache.set(norm, (perNorm = new WeakMap()));
  const hit = perNorm.get(sheet);
  if (hit) return hit;
  const out = new Map<CssRule, LiveRuleId | null>();
  const groupKeys = new Map<CssRule, string | null>();
  const keyOf = (g: CssRule) => {
    if (!groupKeys.has(g)) groupKeys.set(g, norm.group(cssomText(map.text.slice(g.start, g.preludeEnd))));
    return groupKeys.get(g)!;
  };
  const byKey = new Map<string, CssRule[]>();
  for (const r of sheet.flat) {
    if (r.kind !== 'style') continue;
    if (ruleBlocker(sheet, r)) { out.set(r, null); continue; }
    const path: string[] = [];
    let ok = true;
    for (let p = r.parent; p; p = p.parent) {
      const k = p.kind === 'group' ? keyOf(p) : null;
      if (k === null) { ok = false; break; }
      path.unshift(k);
    }
    const fp = ok ? norm.rule(cssomText(map.text.slice(r.start, r.end))) : null;
    if (fp === null) { out.set(r, null); continue; }
    const key = JSON.stringify([path, fp]);
    const l = byKey.get(key) ?? [];
    l.push(r);
    byKey.set(key, l);
    out.set(r, { styleId: sheet.el.id, path, fp, k: 0, n: 0 });
  }
  for (const l of byKey.values()) l.forEach((r, k) => Object.assign(out.get(r)!, { k, n: l.length }));
  perNorm.set(sheet, out);
  return out;
}

export type ResolveResult = { ok: true; sheet: DocSheet; rule: CssRule; ref: RuleRef } | { ok: false; reason: string };

/** Find the source rule the canvas reported. Refuses unless exactly one source rule corresponds. */
export function resolveLiveRule(map: SourceMap, id: LiveRuleId, norm: RuleNormalizer): ResolveResult {
  const el = map.els[id.styleId];
  if (!el || el.implicit || el.tagLower !== 'style') return { ok: false, reason: 'The rule is in a stylesheet that is not part of the file (added by a script).' };
  const sheet = docSheets(map).find((x) => x.el === el);
  if (!sheet) return { ok: false, reason: 'The <style> element is not a CSS stylesheet.' };
  if (sheet.readOnly) return { ok: false, reason: `The rule is in ${sheet.readOnly}.` };
  const ids = sheetIdentities(map, sheet, norm);
  const same: CssRule[] = [];
  for (const [r, li] of ids) if (li && li.fp === id.fp && li.path.length === id.path.length && li.path.every((p, i) => p === id.path[i])) same.push(r);
  if (!same.length) return { ok: false, reason: 'This rule does not match the file: a script changed or added it while the page ran.' };
  if (same.length !== id.n || id.k >= same.length) return { ok: false, reason: `This rule is ambiguous: the file has ${same.length} identical rule(s), the page ${id.n}.` };
  const rule = same.sort((a, b) => a.start - b.start)[id.k];
  const why = ruleBlocker(sheet, rule);
  if (why) return { ok: false, reason: why };
  return { ok: true, sheet, rule, ref: ruleRefOf(map, sheet, rule) };
}

/** LiveRuleId of a source rule (for soft updates of the canvas), or null. */
export function liveIdOf(map: SourceMap, ref: RuleRef, norm: RuleNormalizer): LiveRuleId | null {
  try {
    const { sheet, rule } = findRule(map, ref);
    return sheetIdentities(map, sheet, norm).get(rule) ?? null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- variables

export interface CssVariable {
  name: string;
  value: string;
  important: boolean;
  sheet: DocSheet;
  rule: CssRule;
  decl: CssDecl;
  /** selector with the at-rules around it */
  context: string;
  editable: string | null;
}

/** Custom properties declared in the document's style rules (one entry per rule and name: the declaration in effect). */
export function docVariables(map: SourceMap): CssVariable[] {
  const out: CssVariable[] = [];
  for (const sheet of docSheets(map)) {
    for (const r of sheet.flat) {
      if (r.kind !== 'style') continue;
      const names = [...new Set(r.decls.filter((d) => d.prop.startsWith('--')).map((d) => d.prop))];
      for (const name of names) {
        const d = effectiveDecl(r, name)!;
        const ctxLabel = (sheet.media ? `<style media="${sheet.media}"> › ` : '') + ruleLabel(map, r);
        out.push({ name, value: map.text.slice(d.valueStart, d.valueEnd), important: d.important, sheet, rule: r, decl: d, context: ctxLabel, editable: ruleBlocker(sheet, r) });
      }
    }
  }
  return out;
}

/** How often `var(--name ...)` is used in the document's stylesheets and style attributes. */
export function variableUses(map: SourceMap, name: string): number {
  const re = new RegExp('var\\(\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[,)]', 'g');
  let n = 0;
  for (const sh of docSheets(map)) n += (map.text.slice(sh.start, sh.end).match(re) ?? []).length;
  for (const e of map.els) {
    const a = e.attrs.get('style');
    if (a && a.hasValue) n += (a.value.match(re) ?? []).length;
    // scripts use variables too (a Tailwind config with `var(--brand)`, styles a script writes)
    if (!e.implicit && e.tagLower === 'script' && !e.attrs.has('src')) n += (map.text.slice(e.inner.start, e.inner.end).match(re) ?? []).length;
  }
  return n;
}

export { fingerprint as cssFingerprint };
