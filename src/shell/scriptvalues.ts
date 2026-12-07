import { findScriptNumbers, numberReadings, ownAttrPlaces, type ScriptNumber } from '../core/scriptvalues';
import { findScriptStrings, pickBest, textChangeProblem, type ScriptString } from '../core/scriptstrings';
import { clear, h } from './dom';
import type { Editor } from './editor';

export interface ScriptValueRequest {
  /** numbers shown on the page (number mode) */
  numbers?: number[];
  /** text shown on the page (text mode) */
  text?: string;
  /** element of the file around the clicked script-made element (its own text is searched too) */
  hostId?: number | null;
  /** other texts shown next to the clicked one; they tell equal places apart */
  around?: string[];
  /** element of the file that was clicked (or shows the value): of equal places, its own are ticked */
  elId?: number | null;
  /** said above the list (why the number searched for is not the one on the page) */
  note?: string;
}

interface Row {
  line: number;
  what: string;
  context: string;
  at: number;
  len: number;
  checked: boolean;
}

const TEXT_KIND: Record<ScriptString['kind'], string> = {
  string: 'script text',
  jsx: 'script text',
  attr: 'attribute',
  page: 'page text',
  part: 'part of a text',
  markup: 'formatted text',
};
const MAX_ROWS = 40;

/** Dialog to change a number or text a script writes into the page (counter, gauge, chart label, typed prompt) at its source. */
export class ScriptValueDialog {
  private root: HTMLElement | null = null;

  constructor(private ed: Editor) {
    ed.on('script-values', (d) => this.open(d as ScriptValueRequest));
  }

  open(req: ScriptValueRequest = {}) {
    if (!this.ed.doc || this.root) return;
    const ed = this.ed;
    let textMode = req.text !== undefined;
    const search = h('input', { class: 'inp', type: 'text', 'data-testid': 'sv-search', value: textMode ? req.text! : req.numbers?.length ? String(req.numbers[0]) : '' });
    const first = search.value;
    const next = h('input', { class: 'inp', type: 'text', 'data-testid': 'sv-new', value: textMode ? req.text! : '', title: 'What it should show instead' });
    const list = h('div', { class: 'sv-list', 'data-testid': 'sv-list' });
    const hint = h('p', { class: 'hint', 'data-testid': 'sv-hint' });
    const note = h('p', { class: 'hint sv-note', 'data-testid': 'sv-note' });
    const ok = h('button', { class: 'btn primary', text: 'Apply', 'data-testid': 'sv-apply' });
    const bNum = h('button', { class: 'btn', type: 'button', text: 'Number', 'data-testid': 'sv-mode-number', title: 'Look for a number (counter, chart value, percentage)' });
    const bText = h('button', { class: 'btn', type: 'button', text: 'Text', 'data-testid': 'sv-mode-text', title: 'Look for a text (chart label, headline, list entry)' });
    let rows: Row[] = [];
    let numHits: ScriptNumber[] = [];
    let textHits: ScriptString[] = [];
    const checks: HTMLInputElement[] = [];

    const find = () => {
      const map = ed.doc!.map;
      if (textMode) {
        const host = typeof req.hostId === 'number' ? map.els[req.hostId] : undefined;
        textHits = findScriptStrings(map, search.value, { host, parts: true }).slice(0, MAX_ROWS);
        let pre = new Set(pickBest(map, textHits, req.around));
        // several equal places: the clicked element's own attribute(s) rather than none
        if (textHits.length > 1 && typeof req.elId === 'number') {
          const own = ownAttrPlaces(map, textHits.map((s) => (s.kind === 'attr' ? s.start : -1)), req.elId);
          if (own.length) pre = new Set(own);
        }
        rows = textHits.map((s, i) => ({ line: s.line, what: TEXT_KIND[s.kind], context: s.context, at: s.at, len: s.len, checked: pre.has(i) }));
        return;
      }
      // "4,2" / "1.240": take the reading that the file knows
      const all = numberReadings(search.value).map((v) => findScriptNumbers(map, v));
      const f = all.find((x) => x.some((o) => o.role === 'value')) ?? all.find((x) => x.length) ?? [];
      // content first; what looks like a setting of the script (radix, index, duration) is listed but never ticked
      numHits = [...f.filter((o) => o.role === 'value'), ...f.filter((o) => o.role === 'code')].slice(0, MAX_ROWS);
      const values = numHits.filter((o) => o.role === 'value').length;
      // equal numbers in several places: the clicked element's own attribute(s) only, not the same value elsewhere
      const own = values > 1 && typeof req.elId === 'number' ? new Set(ownAttrPlaces(map, numHits.map((o) => (o.where === 'attr' && o.role === 'value' ? o.start : -1)), req.elId)) : new Set<number>();
      rows = numHits.map((o, i) => ({
        line: o.line,
        what: o.role === 'code' ? 'setting, not content?' : o.where === 'attr' ? 'attribute' : o.kind === 'fraction' ? 'share (÷ 100)' : 'script',
        context: o.context, at: o.at, len: o.end - o.start,
        checked: own.size ? own.has(i) : o.role === 'value' && values <= 3,
      }));
    };

    const refresh = () => {
      bNum.classList.toggle('on', !textMode);
      bText.classList.toggle('on', textMode);
      search.inputMode = next.inputMode = textMode ? 'text' : 'decimal';
      search.title = textMode ? 'The text as it appears on the page' : 'The number as it appears on the page';
      search.placeholder = textMode ? 'Text as shown, e.g. a chart label' : 'Number as shown, e.g. 57 or 4,2';
      clear(list);
      checks.length = 0;
      find();
      for (const r of rows) {
        const cb = h('input', { type: 'checkbox', checked: r.checked }) as HTMLInputElement;
        checks.push(cb);
        const ctx = h('code', null, r.context.slice(0, r.at), h('mark', { text: r.context.slice(r.at, r.at + r.len) }), r.context.slice(r.at + r.len));
        list.append(h('label', { class: 'sv-row' }, cb, h('span', { class: 'sv-meta', text: `line ${r.line} · ${r.what}` }), ctx));
      }
      const what = textMode ? 'text' : 'number';
      if (!search.value.trim()) hint.textContent = `Type the ${what} exactly as the page shows it.`;
      else if (!rows.length) hint.textContent = textMode
        ? 'This text was not found in the scripts of this file. Try a single word or a shorter part of it.'
        : 'This number is not written in the file. It is probably calculated from other numbers: search for one of those.';
      else if (!textMode && numHits.every((o) => o.role === 'code')) hint.textContent = 'These places look like settings of the script, not content. The number on the page is probably calculated.';
      else if (!rows.some((r) => r.checked)) hint.textContent = `Found in ${rows.length} places. Tick the ones you want to change.`;
      else if (rows.length > 1) hint.textContent = 'Only the ticked places are changed.';
      else hint.textContent = '';
      if (req.note && rows.length && search.value === first) hint.textContent = `${req.note} ${hint.textContent}`.trim();
      sync();
    };
    const chosen = () => rows.map((_, i) => i).filter((i) => checks[i]?.checked);
    const sync = () => {
      const idx = chosen();
      let valid: boolean;
      note.textContent = '';
      if (textMode) {
        const problem = next.value.trim() ? idx.map((i) => textChangeProblem(textHits[i], next.value)).find(Boolean) ?? '' : '';
        note.textContent = problem;
        valid = next.value.trim().length > 0 && !problem;
      } else {
        const nv = numberReadings(next.value)[0];
        valid = nv !== undefined && isFinite(nv) && nv >= 0;
        // "1.250" could be meant either way: say what will be written
        if (valid && String(nv) !== next.value.trim()) note.textContent = `Will be written as ${nv}.`;
      }
      ok.disabled = !valid || !idx.length;
    };
    const setMode = (t: boolean) => { if (textMode !== t) { textMode = t; refresh(); search.focus(); } };
    bNum.addEventListener('click', () => setMode(false));
    bText.addEventListener('click', () => setMode(true));
    search.addEventListener('input', refresh);
    next.addEventListener('input', sync);
    list.addEventListener('change', sync);

    const close = () => { this.root?.remove(); this.root = null; document.removeEventListener('keydown', onKey, true); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } else if (e.key === 'Enter' && !ok.disabled) { e.preventDefault(); ok.click(); } };
    ok.addEventListener('click', () => {
      const idx = chosen();
      const done = textMode
        ? ed.applyScriptText(idx.map((i) => textHits[i]), next.value)
        : ed.applyScriptValue(idx.map((i) => numHits[i]), numberReadings(next.value)[0]);
      if (done) ed.toast(`Changed ${idx.length} place${idx.length === 1 ? '' : 's'} in the file.`, 'ok');
      close();
    });
    document.addEventListener('keydown', onKey, true);

    this.root = h('div', { class: 'sv-backdrop', 'data-testid': 'sv-dialog' },
      h('div', { class: 'sv-box', role: 'dialog', 'aria-label': 'Script value' },
        h('h3', { text: 'Change what a script shows' }),
        h('p', { class: 'hint', text: 'A script puts this on the page, so it cannot be typed over. Pick where it comes from and give the new value; the file is changed at exactly those places.' }),
        h('div', { class: 'seg sv-mode' }, bNum, bText),
        h('div', { class: 'sv-fields' }, h('label', null, 'Shown on the page', search), h('label', null, 'New value', next)),
        note,
        list,
        hint,
        h('div', { class: 'sv-actions' }, h('button', { class: 'btn', text: 'Cancel', onclick: close }), ok)));
    document.body.append(this.root);
    refresh();
    ((req.numbers?.length || req.text !== undefined) ? next : search).focus();
  }
}
