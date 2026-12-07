import type { Editor } from './editor';
import { clear, debounce, h, rgbToHex } from './dom';
import { parseDecls } from '../core/css';
import type { ElInfo } from '../core/sourcemap';
import { mapOffset, type Patch } from '../core/patch';
import { repeatInfo } from '../core/scripted';
import type { Cascade, CascadeProp } from '../core/protocol';
import { docVariables, effectiveDecl, findRule, ruleRefOf, sheetOf, variableUses, cssomText, type RuleRef, type ResolveResult } from '../core/stylesheets';
import { RuleEdits } from './rules';
import { colorInfo, pickedColor } from './cssom';

/** Where an edit of the panel goes: the element's style attribute or one stylesheet rule. */
type Target = { kind: 'inline' } | { kind: 'rule'; ref: RuleRef; label: string };
interface StyleCtx {
  cascade: Cascade | null;
  target: Target;
  /** resolved rules of the cascade (same indexes) */
  resolved: ResolveResult[];
}
const refKey = (r: RuleRef) => `${r.styleStart}:${r.ruleStart}`;

type FieldType = 'color' | 'text' | 'length' | 'select';
interface Field {
  label: string;
  prop: string;
  type: FieldType;
  options?: string[];
  wide?: boolean;
}
interface Section {
  title: string;
  fields: Field[];
}

const FONT_FAMILIES = ['inherit', 'system-ui, sans-serif', 'Arial, Helvetica, sans-serif', '"Helvetica Neue", Arial, sans-serif', 'Georgia, serif', '"Times New Roman", Times, serif', '"Courier New", monospace', 'ui-monospace, Menlo, monospace', 'Verdana, sans-serif', '"Trebuchet MS", sans-serif'];

const SECTIONS: Section[] = [
  { title: 'Position & size', fields: [
    { label: 'Left', prop: 'left', type: 'length' }, { label: 'Top', prop: 'top', type: 'length' },
    { label: 'Width', prop: 'width', type: 'length' }, { label: 'Height', prop: 'height', type: 'length' },
    { label: 'Position', prop: 'position', type: 'select', options: ['static', 'relative', 'absolute', 'fixed', 'sticky'] },
    { label: 'Z-index', prop: 'z-index', type: 'text' },
  ] },
  { title: 'Text', fields: [
    { label: 'Font', prop: 'font-family', type: 'select', options: FONT_FAMILIES, wide: true },
    { label: 'Size', prop: 'font-size', type: 'length' },
    { label: 'Weight', prop: 'font-weight', type: 'select', options: ['100', '200', '300', '400', '500', '600', '700', '800', '900'] },
    { label: 'Style', prop: 'font-style', type: 'select', options: ['normal', 'italic', 'oblique'] },
    { label: 'Decoration', prop: 'text-decoration-line', type: 'select', options: ['none', 'underline', 'line-through', 'overline'] },
    { label: 'Align', prop: 'text-align', type: 'select', options: ['left', 'center', 'right', 'justify', 'start', 'end'] },
    { label: 'Line height', prop: 'line-height', type: 'text' },
    { label: 'Letter sp.', prop: 'letter-spacing', type: 'length' },
    { label: 'Color', prop: 'color', type: 'color', wide: true },
  ] },
  { title: 'Fill & border', fields: [
    { label: 'Background', prop: 'background-color', type: 'color', wide: true },
    { label: 'Background image', prop: 'background-image', type: 'text', wide: true },
    { label: 'Opacity', prop: 'opacity', type: 'text' },
    { label: 'Radius', prop: 'border-radius', type: 'length' },
    { label: 'Border width', prop: 'border-top-width', type: 'length' },
    { label: 'Border style', prop: 'border-top-style', type: 'select', options: ['none', 'solid', 'dashed', 'dotted', 'double'] },
    { label: 'Border color', prop: 'border-top-color', type: 'color', wide: true },
    { label: 'Shadow', prop: 'box-shadow', type: 'text', wide: true },
  ] },
  { title: 'Spacing', fields: [
    { label: 'Margin ↑', prop: 'margin-top', type: 'length' }, { label: 'Margin →', prop: 'margin-right', type: 'length' },
    { label: 'Margin ↓', prop: 'margin-bottom', type: 'length' }, { label: 'Margin ←', prop: 'margin-left', type: 'length' },
    { label: 'Padding ↑', prop: 'padding-top', type: 'length' }, { label: 'Padding →', prop: 'padding-right', type: 'length' },
    { label: 'Padding ↓', prop: 'padding-bottom', type: 'length' }, { label: 'Padding ←', prop: 'padding-left', type: 'length' },
  ] },
  { title: 'Layout', fields: [
    { label: 'Display', prop: 'display', type: 'select', options: ['block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'none', 'contents'] },
    { label: 'Overflow', prop: 'overflow', type: 'select', options: ['visible', 'hidden', 'auto', 'scroll', 'clip'] },
    { label: 'Flex grow', prop: 'flex-grow', type: 'text' }, { label: 'Flex basis', prop: 'flex-basis', type: 'length' },
  ] },
];

const ALL_PROPS = SECTIONS.flatMap((s) => s.fields.map((f) => f.prop));
// longhands the panel reads but writes as the shorthand-free longhand itself
const WRITE_AS: Record<string, string> = { 'text-decoration-line': 'text-decoration', 'border-top-width': 'border-width', 'border-top-style': 'border-style', 'border-top-color': 'border-color' };

export class PropertiesPanel {
  private body: HTMLElement;
  private seq = 0;
  private rules: RuleEdits;
  /** chosen edit target per selected element (source start offset); inline unless the user picks a rule */
  private targetFor: { selStart: number; key: string } | null = null;
  /**
   * Rule references the inputs of the current form write to. The form is not rebuilt while one of its inputs has
   * the focus, so after an edit these are brought up to date in place (new offsets, new rule text); otherwise the
   * next edit of the same rule would be refused as "changed in the meantime".
   */
  private tracked: RuleRef[] = [];
  /** source start of the element the current form was built for (moved along with edits); null: no element form */
  private formFor: number | null = null;
  constructor(private ed: Editor, container: HTMLElement) {
    this.rules = new RuleEdits(ed);
    this.body = h('div', { class: 'props-body', 'data-testid': 'props' });
    container.append(this.body);
    const refresh = debounce(() => this.refresh(), 80);
    // never rebuild the form under the user's cursor (it would close native colour pickers etc.)
    const busy = () => this.body.contains(document.activeElement) && document.activeElement !== this.body && !!document.activeElement?.matches('input,select,textarea');
    this.body.addEventListener('focusout', () => setTimeout(() => { if (!busy()) refresh(); }, 50));
    ed.on('selection', (d) => { if ((d as { origin?: string })?.origin === 'api' && busy()) return; refresh(); });
    ed.on('change', (d) => { this.remap((d as { patches?: Patch[] })?.patches); if (!busy()) refresh(); });
    ed.on('doc', refresh);
    ed.on('canvas', (d) => { if ((d as { ready?: boolean })?.ready) refresh(); });
  }

  private inlineStyle(e: ElInfo): Map<string, string> {
    const m = new Map<string, string>();
    const a = e.attrs.get('style');
    if (!a || !a.hasValue) return m;
    for (const d of parseDecls(a.value)) m.set(d.prop, a.value.slice(d.valueStart, d.valueEnd));
    return m;
  }

  /**
   * A field of the form commits: is the element it was built for still the selected one? For a moment after a new
   * selection the old form is still there (it is rebuilt asynchronously); its fields must not write to the new element.
   */
  private current(form: number): boolean {
    // (`form`: the build of the panel the field belongs to; a field of an earlier build is no longer on screen)
    if (form !== this.seq) return false;
    if (this.formFor !== null && this.ed.selStart === this.formFor) return true;
    void this.refresh();
    return false;
  }

  private track(ref: RuleRef): RuleRef {
    this.tracked.push(ref);
    return ref;
  }

  /** The document changed by `patches`: move the remembered rule positions along and re-read the rules' text. */
  private remap(patches: Patch[] | undefined) {
    if (!patches || !patches.length) return;
    // a rule (or element) keeps its start when text is inserted right at it only if the insertion belongs to what precedes it
    const at = (o: number) => mapOffset(o, patches, 1);
    if (this.targetFor) {
      const [s, r] = this.targetFor.key === 'inline' ? [NaN, NaN] : this.targetFor.key.split(':').map(Number);
      this.targetFor = { selStart: at(this.targetFor.selStart), key: this.targetFor.key === 'inline' ? 'inline' : `${at(s)}:${at(r)}` };
    }
    if (this.formFor !== null) this.formFor = at(this.formFor);
    for (const ref of this.tracked) {
      const cur = this.currentRef(at(ref.styleStart), at(ref.ruleStart));
      if (cur) Object.assign(ref, cur);
    }
  }

  async refresh() {
    const my = ++this.seq;
    const ed = this.ed;
    this.tracked = [];
    this.formFor = null;
    clear(this.body);
    if (!ed.doc) return void this.body.append(h('p', { class: 'hint', text: 'Open a file to begin.' }));
    const info = ed.selInfo;
    const e = ed.selectedEl;
    if (info?.runtime) {
      return void this.body.append(
        h('div', { class: 'callout warn', 'data-testid': 'runtime-note' },
          h('b', { text: 'Generated by a script' }),
          h('p', { text: `This <${info.tag}> does not exist in the file; it was created while the page ran (e.g. by JavaScript or an animation library). There is no markup to change, so styling is not possible. Double-click changes its text where the script has it as a plain string; drawing parts (text, circles, rectangles) can be dragged when the script draws them from a list of positions. Select its nearest ancestor with Esc, or edit the script in the code view.` })));
    }
    if (!e) {
      this.body.append(h('p', { class: 'hint', text: 'Click an element on the canvas or in the layer tree.' }));
      return void this.body.append(this.varsSection());
    }
    if (e.readOnly) {
      return void this.body.append(h('div', { class: 'callout warn' }, h('b', { text: 'Read-only' }), h('p', { text: e.readOnly + '. The editor will not guess how to patch this part of the file.' })));
    }
    const inline = this.inlineStyle(e);
    this.formFor = e.start;
    // header
    this.body.append(h('div', { class: 'sel-head' }, h('b', { text: `<${e.tag}>` }), h('span', { class: 'dim', text: ` ${e.attrs.get('id') ? '#' + e.attrs.get('id')!.value : ''}` })));
    const rep = repeatInfo(ed.doc.map, e);
    const copies = info && info.id === e.id ? info.copies : 1;
    if (rep || copies > 1) {
      this.body.append(h('p', { class: 'hint', 'data-testid': 'repeat-note', text: `${rep ? `Repeated by the page (${rep.directive})` : 'Shown several times by a script'}${copies > 1 ? `: ${copies} copies on the canvas` : ''}. They are one element in the file, so an edit here changes every copy.` }));
    }
    if (e.inTemplate) this.body.append(h('p', { class: 'hint', text: 'Inside <template>: shown on the canvas only if the page clones it into the document (as slide decks often do).' }));
    // attributes
    this.body.append(this.attrSection(e));
    // image
    if (e.tagLower === 'img') {
      this.body.append(h('div', { class: 'psec' }, h('h4', { text: 'Image' }),
        h('button', { class: 'btn', 'data-testid': 'replace-image', text: 'Replace image…', onclick: () => void ed.replaceImage(e.id) })));
    }
    // style sections (computed values)
    let computed: Record<string, string> | null = null;
    if (ed.mode === 'edit' && ed.canvasReady) computed = await ed.getComputed(ALL_PROPS);
    if (my !== this.seq) return;
    const cascade = computed ? await this.rules.cascade(e.id, ALL_PROPS) : null;
    if (my !== this.seq) return;
    if (!computed) this.body.append(h('p', { class: 'hint', text: ed.mode === 'preview' ? 'Switch to Edit mode to edit styles.' : 'Waiting for the canvas…' }));
    const sctx = this.styleCtx(e, cascade);
    if (cascade) this.body.append(this.targetRow(e, sctx));
    for (const sec of SECTIONS) {
      const grid = h('div', { class: 'pgrid' });
      for (const f of sec.fields) grid.append(this.field(f, computed?.[f.prop] ?? '', inline, e, sctx));
      this.body.append(h('div', { class: 'psec' }, h('h4', { text: sec.title }), grid));
    }
    this.body.append(this.varsSection());
  }

  // ------------------------------------------------------------ edit target

  private styleCtx(e: ElInfo, cascade: Cascade | null): StyleCtx {
    const resolved = cascade ? cascade.rules.map((r) => this.rules.resolve(r)) : [];
    let target: Target = { kind: 'inline' };
    const want = this.targetFor && this.targetFor.selStart === e.start ? this.targetFor.key : null;
    if (want && want !== 'inline' && this.ed.map) {
      const [s, r] = want.split(':').map(Number);
      const hit = resolved.find((x) => x.ok && refKey(x.ref) === want) as Extract<ResolveResult, { ok: true }> | undefined;
      if (hit) target = { kind: 'rule', ref: this.track({ ...hit.ref }), label: this.rules.label(hit.ref) };
      else if (!cascade) {
        // no canvas answer (yet): keep the user's rule, now with its current text (our own edits change it)
        const cur = this.currentRef(s, r);
        if (cur) target = { kind: 'rule', ref: this.track(cur), label: this.rules.label(cur) };
      }
    }
    return { cascade, target, resolved };
  }

  /** RuleRef for the style rule now at (styleStart, ruleStart), or null. */
  private currentRef(styleStart: number, ruleStart: number): RuleRef | null {
    const map = this.ed.map;
    const sh = map ? sheetOf(map, styleStart) : null;
    const rule = sh?.flat.find((x) => x.start === ruleStart && x.kind === 'style');
    return map && sh && rule ? ruleRefOf(map, sh, rule) : null;
  }

  private setTarget(e: ElInfo, key: string) {
    this.targetFor = { selStart: e.start, key };
    void this.refresh();
  }

  private targetRow(e: ElInfo, sctx: StyleCtx): HTMLElement {
    const sel = h('select', { class: 'inp', 'data-testid': 'style-target', title: 'Where style edits in this panel are written' }) as HTMLSelectElement;
    sel.append(h('option', { value: 'inline', text: 'This element only (style attribute)' }));
    const c = sctx.cascade!;
    c.rules.forEach((r, i) => {
      if (!r.m) return;
      const res = sctx.resolved[i];
      const n = `${r.count} element${r.count === 1 ? '' : 's'}`;
      if (res.ok) sel.append(h('option', { value: refKey(res.ref), text: `Rule ${this.rules.label(res.ref)} (${n})`, title: `Edit the rule in the file: changes every element it matches (${n})` }));
      else sel.append(h('option', { value: '', disabled: true, text: `Rule ${short(r.sel, 50)} (read-only)`, title: res.reason }));
    });
    sel.value = sctx.target.kind === 'inline' ? 'inline' : refKey(sctx.target.ref);
    if (sel.value === '' ) sel.value = 'inline';
    sel.addEventListener('change', () => this.setTarget(e, sel.value || 'inline'));
    const note = sctx.target.kind === 'rule'
      ? h('p', { class: 'hint', 'data-testid': 'target-note', text: `Edits change the rule ${sctx.target.label} in the file, for every element it matches.` })
      : null;
    return h('div', { class: 'psec target' }, h('h4', { text: 'Apply style edits to' }), sel, note);
  }

  // ------------------------------------------------------------- provenance

  /** "where the effective value comes from" for one property */
  private source(f: Field, sctx: StyleCtx, e: ElInfo): HTMLElement | null {
    const c = sctx.cascade;
    if (!c) return null;
    const info: CascadeProp | undefined = c.props.get(f.prop);
    if (!info) return null;
    const w = info.decls[0];
    const attrs = (text: string, title: string, cls = '') => ({ class: 'psrc' + cls, 'data-src': f.prop, text, title });
    if (!w) {
      const ext = c.unreadable ? ` (or one of ${c.unreadable} external stylesheet${c.unreadable === 1 ? '' : 's'} the page cannot read)` : '';
      return h('span', attrs('inherited / default', `Not set for this element by the file's rules${ext}: inherited from a parent or the browser default.`));
    }
    if (w.r === -1) return h('span', attrs(`inline${w.imp ? ' !important' : ''}`, "From this element's style attribute."));
    const r = c.rules[w.r];
    const res = sctx.resolved[w.r];
    const via = w.via ? ` (via ${w.via})` : '';
    if (res.ok) {
      const label = this.rules.label(res.ref);
      const own = label.split(' › ').pop()!;
      const btn = h('button', { ...attrs(`${short(own, 28)}${w.imp ? ' !important' : ''}`, `From rule ${label}${via} in the file (${r.count || '?'} element(s)). Click to edit that rule.`, ' link'), type: 'button' });
      btn.addEventListener('click', () => this.setTarget(e, refKey(res.ref)));
      return btn;
    }
    const where = r.src === 'style' ? short(r.sel, 24) : r.src === 'link' || r.src === 'import' ? 'external sheet' : r.src === 'constructed' ? 'script sheet' : 'script <style>';
    const ro = h('button', { ...attrs(`${where}${w.imp ? ' !important' : ''} (read-only)`, `${r.sel}${via}: ${res.reason}`, ' link'), type: 'button' });
    ro.addEventListener('click', () => this.ed.toast(`${r.sel}: ${res.reason}`, 'warn'));
    return ro;
  }

  /** Warning when an inline value cannot win because a rule sets the property with !important. */
  private importantBlock(f: Field, sctx: StyleCtx): string | null {
    const info = sctx.cascade?.props.get(f.prop);
    const w = info?.decls[0];
    if (!w || w.r < 0 || !w.imp || sctx.target.kind !== 'inline') return null;
    const res = sctx.resolved[w.r];
    const name = res.ok ? this.rules.label(res.ref) : sctx.cascade!.rules[w.r].sel;
    return `Rule ${name} sets ${f.prop} with !important: a value in this element's style attribute has no effect. ${res.ok ? 'Pick that rule as the target to change it there.' : res.reason}`;
  }

  /** "change --x (used in n places)" when the value in effect comes from a custom property. */
  private varButton(f: Field, sctx: StyleCtx): HTMLElement | null {
    const c = sctx.cascade;
    const w = c?.props.get(f.prop)?.decls[0];
    if (!c || !w) return null;
    const m = /var\(\s*(--[A-Za-z0-9_-]+)/.exec(w.v);
    if (!m) return null;
    const v = c.vars.get(m[1]);
    if (!v || v.r < 0) return null;
    const res = this.rules.resolve(c.rules[v.r]);
    if (!res.ok) return h('span', { class: 'psrc', title: res.reason, text: `${m[1]} (read-only)` });
    const map = this.ed.map!;
    const uses = variableUses(map, m[1]);
    const key = `${refKey(res.ref)}:${m[1]}`;
    return h('button', {
      class: 'linkbtn', type: 'button', 'data-testid': `var-btn-${f.prop}`,
      text: `change ${m[1]} (used in ${uses} place${uses === 1 ? '' : 's'})`,
      title: `${m[1]} is set in ${this.rules.label(res.ref)}; changing it affects everything that uses it.`,
      onclick: () => this.focusVar(key),
    });
  }

  private focusVar(key: string) {
    const row = this.body.querySelector<HTMLElement>(`[data-var-key="${CSS.escape(key)}"]`);
    if (!row) return this.ed.toast('That variable is not listed (its rule is read-only).', 'info');
    row.scrollIntoView({ block: 'center' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1200);
    row.querySelector<HTMLInputElement>('input.inp')?.focus();
  }

  // -------------------------------------------------------------- variables

  private varsSection(): HTMLElement {
    const ed = this.ed;
    const map = ed.map;
    const wrap = h('div', { class: 'psec vars', 'data-testid': 'css-vars' }, h('h4', { text: 'CSS variables' }));
    if (!map) return wrap;
    const norm = this.rules.norm;
    const all = docVariables(map).filter((v) => !v.editable && (!norm || norm.rule(cssomText(map.text.slice(v.rule.start, v.rule.end))) !== null));
    if (!all.length) {
      wrap.append(h('p', { class: 'hint', text: "The file's <style> rules declare no custom properties (--name: value)." }));
      return wrap;
    }
    const uses = new Map<string, number>();
    for (const v of all) {
      if (!uses.has(v.name)) uses.set(v.name, variableUses(map, v.name));
      const ref = this.track(ruleRefOf(map, v.sheet, v.rule));
      const key = `${refKey(ref)}:${v.name}`;
      const set = (val: string, coalesce?: string) => this.rules.setProp(ref, v.name, val, coalesce);
      const text = h('input', { class: 'inp', value: v.value, spellcheck: false, 'data-var-input': v.name, 'aria-label': v.name }) as HTMLInputElement;
      text.addEventListener('change', () => set(text.value));
      const col = colorInfo(v.value);
      let swatch: HTMLInputElement | null = null;
      if (col) {
        swatch = h('input', { type: 'color', class: 'swatch', value: col.hex, 'data-var-color': v.name, 'aria-label': `${v.name} colour` }) as HTMLInputElement;
        const sw = swatch;
        sw.addEventListener('input', () => { const nv = pickedColor(sw.value, v.value); text.value = nv; set(nv, `var:${key}`); });
      }
      wrap.append(h('div', { class: 'vrow', 'data-var': v.name, 'data-var-key': key },
        h('div', { class: 'vhead' }, h('b', { text: v.name }), h('span', { class: 'dim', text: ` ${short(v.context, 60)}${v.important ? ' !important' : ''}`, title: v.context }),
          h('span', { class: 'dim', text: ` · ${uses.get(v.name)} use${uses.get(v.name) === 1 ? '' : 's'}` })),
        h('div', { class: 'colorrow' }, swatch, text)));
    }
    return wrap;
  }

  private attrSection(e: ElInfo): HTMLElement {
    const ed = this.ed;
    const rows = h('div', { class: 'attrs' });
    const form = this.seq;
    for (const a of e.attrList) {
      if (e.attrs.get(a.name) !== a) continue; // ignore shadowed duplicates
      const inp = h('input', { class: 'inp', value: a.value, spellcheck: false, 'data-attr': a.name, 'aria-label': a.name }) as HTMLInputElement;
      inp.addEventListener('change', () => { if (this.current(form)) ed.setAttr(a.name, inp.value); });
      rows.append(h('div', { class: 'arow' }, h('label', { text: a.name }), inp,
        h('button', { class: 'icon-btn', title: `Remove ${a.name}`, text: '×', onclick: () => { if (this.current(form)) ed.setAttr(a.name, null); } })));
    }
    const nn = h('input', { class: 'inp', placeholder: 'new attribute', 'data-testid': 'new-attr-name' }) as HTMLInputElement;
    const nv = h('input', { class: 'inp', placeholder: 'value', 'data-testid': 'new-attr-value' }) as HTMLInputElement;
    const add = () => { if (nn.value.trim() && this.current(form)) { ed.setAttr(nn.value.trim(), nv.value); nn.value = ''; nv.value = ''; } };
    nv.addEventListener('change', add);
    rows.append(h('div', { class: 'arow add' }, nn, nv, h('button', { class: 'icon-btn', title: 'Add attribute', text: '+', onclick: add })));
    return h('div', { class: 'psec' }, h('h4', { text: 'Attributes' }), rows);
  }

  /** Value of `prop` as declared in a rule of the file (the declaration in effect inside the rule), or null. */
  private ruleValue(ref: RuleRef, prop: string): string | null {
    const map = this.ed.map;
    if (!map) return null;
    try {
      const d = effectiveDecl(findRule(map, ref).rule, prop);
      return d ? map.text.slice(d.valueStart, d.valueEnd) : null;
    } catch {
      return null;
    }
  }

  private field(f: Field, computedValue: string, inline: Map<string, string>, e: ElInfo, sctx?: StyleCtx): HTMLElement {
    const ed = this.ed;
    const writeProp = f.prop;
    const target: Target = sctx?.target ?? { kind: 'inline' };
    let declared: boolean;
    let declaredValue: string | undefined;
    if (target.kind === 'rule') {
      const rv = this.ruleValue(target.ref, f.prop) ?? (WRITE_AS[f.prop] ? this.ruleValue(target.ref, WRITE_AS[f.prop]) : null);
      declared = rv !== null;
      declaredValue = rv ?? undefined;
    } else {
      declared = inline.has(f.prop) || inline.has(WRITE_AS[f.prop] ?? '#');
      declaredValue = inline.get(f.prop) ?? inline.get(WRITE_AS[f.prop] ?? '');
    }
    const blocked = sctx ? this.importantBlock(f, sctx) : null;
    const form = this.seq;
    const set = (v: string | null, coalesce?: string) => {
      if (!this.current(form)) return;
      let prop = WRITE_AS[f.prop] && v !== null ? WRITE_AS[f.prop] : writeProp;
      // a colour that is declared as `background: <colour>`: change it there instead of adding background-color next to it
      if (f.prop === 'background-color' && v !== null) {
        const own = target.kind === 'rule' ? this.ruleValue(target.ref, 'background-color') : inline.get('background-color') ?? null;
        const sh = target.kind === 'rule' ? this.ruleValue(target.ref, 'background') : inline.get('background') ?? null;
        if (own === null && sh !== null && colorInfo(sh)) prop = 'background';
      }
      if (target.kind === 'rule') {
        if (v === null && WRITE_AS[f.prop] && this.ruleValue(target.ref, f.prop) === null) prop = WRITE_AS[f.prop];
        this.rules.setProp(target.ref, prop, v, coalesce);
        return;
      }
      ed.setStyle({ [prop]: v }, coalesce);
      if (blocked && v !== null && !coalesce) ed.toast(blocked, 'warn');
    };
    const where = target.kind === 'rule' ? `Declared in rule ${target.label}` : 'Declared in the inline style attribute';
    const wrap = h('div', { class: 'pfield' + (f.wide ? ' wide' : '') + (declared ? ' declared' : '') + (blocked ? ' blocked' : ''), title: declared ? where : 'Computed value (from stylesheets)' });
    const label = h('label', { text: f.label });
    let input: HTMLInputElement | HTMLSelectElement;
    const val = (declared ? declaredValue : '') || computedValue;
    const extras = (): (HTMLElement | null)[] => sctx ? [
      this.source(f, sctx, e),
      blocked ? h('div', { class: 'pnote warn', 'data-testid': `imp-warning-${f.prop}`, text: blocked }) : null,
      this.varButton(f, sctx),
    ] : [];
    if (f.type === 'select') {
      const sel = h('select', { class: 'inp', 'data-prop': f.prop }) as HTMLSelectElement;
      const opts = [...(f.options ?? [])];
      if (val && !opts.includes(val)) opts.unshift(val);
      for (const o of opts) sel.append(h('option', { value: o, text: o.length > 22 ? o.slice(0, 22) + '…' : o }));
      sel.value = val;
      sel.addEventListener('change', () => set(sel.value));
      input = sel;
    } else if (f.type === 'color') {
      const hex = rgbToHex(val);
      const color = h('input', { type: 'color', class: 'swatch', 'data-prop': f.prop + '-picker', value: hex?.hex ?? '#000000' }) as HTMLInputElement;
      const text = h('input', { class: 'inp', value: declared ? (declaredValue ?? val) : val, spellcheck: false, 'data-prop': f.prop }) as HTMLInputElement;
      color.addEventListener('input', () => { text.value = color.value; set(color.value, `color:${f.prop}:${e.id}:${target.kind === 'rule' ? refKey(target.ref) : 'inline'}`); });
      text.addEventListener('change', () => set(text.value.trim() === '' ? null : text.value.trim()));
      wrap.append(label, h('div', { class: 'colorrow' }, color, text));
      if (declared) wrap.append(this.resetBtn(() => set(null), target));
      wrap.append(...extras().filter((x): x is HTMLElement => !!x));
      return wrap;
    } else {
      const t = h('input', { class: 'inp', value: val, spellcheck: false, 'data-prop': f.prop }) as HTMLInputElement;
      t.addEventListener('change', () => {
        let v = t.value.trim();
        if (v === '') return set(null);
        if (f.type === 'length' && /^-?\d+(\.\d+)?$/.test(v) && v !== '0') v += 'px';
        set(v);
      });
      input = t;
    }
    wrap.append(label, input);
    if (declared) wrap.append(this.resetBtn(() => set(null), target));
    wrap.append(...extras().filter((x): x is HTMLElement => !!x));
    return wrap;
  }

  private resetBtn(fn: () => void, target: Target = { kind: 'inline' }) {
    return h('button', { class: 'icon-btn reset', title: target.kind === 'rule' ? `Remove this declaration from the rule ${target.label}` : 'Remove this declaration from the inline style', text: '↺', onclick: fn });
  }
}

function short(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
