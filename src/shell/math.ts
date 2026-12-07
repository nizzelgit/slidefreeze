import { h } from './dom';
import type { Editor, MathRequest } from './editor';
import type { MathfieldElement } from 'mathlive';
import { texSpliceCandidates } from '../core/math';

// Toolbar of the formula editor. `insert` is what MathLive puts in: #@ keeps the current selection, #? is an empty slot to fill in.
// Nothing here is shown as code; the buttons show the symbol or the shape.
interface Key { label: string; title: string; insert: string }
const STRUCTURE: Key[] = [
  { label: '▫⁄▫', title: 'Fraction', insert: '\\frac{#@}{#?}' },
  { label: '√', title: 'Square root', insert: '\\sqrt{#@}' },
  { label: 'xⁿ', title: 'Power (superscript)', insert: '#@^{#?}' },
  { label: 'xₙ', title: 'Index (subscript)', insert: '#@_{#?}' },
  { label: '( )', title: 'Brackets', insert: '\\left(#@\\right)' },
  { label: '∑', title: 'Sum', insert: '\\sum_{#?}^{#?}' },
  { label: '∫', title: 'Integral', insert: '\\int_{#?}^{#?}' },
  { label: 'x̄', title: 'Overline', insert: '\\overline{#@}' },
];
const SYMBOLS: Key[] = [
  ['∞', '\\infty', 'Infinity'], ['±', '\\pm', 'Plus-minus'], ['×', '\\times', 'Times'], ['·', '\\cdot', 'Dot'], ['÷', '\\div', 'Divided by'],
  ['≤', '\\leq', 'Less or equal'], ['≥', '\\geq', 'Greater or equal'], ['≠', '\\neq', 'Not equal'], ['≈', '\\approx', 'Approximately'],
  ['→', '\\rightarrow', 'Arrow'], ['⇒', '\\Rightarrow', 'Implies'], ['∈', '\\in', 'Element of'], ['∂', '\\partial', 'Partial'], ['∇', '\\nabla', 'Nabla'],
  ['α', '\\alpha', 'alpha'], ['β', '\\beta', 'beta'], ['γ', '\\gamma', 'gamma'], ['δ', '\\delta', 'delta'], ['ε', '\\varepsilon', 'epsilon'],
  ['θ', '\\theta', 'theta'], ['λ', '\\lambda', 'lambda'], ['μ', '\\mu', 'mu'], ['π', '\\pi', 'pi'], ['σ', '\\sigma', 'sigma'], ['φ', '\\varphi', 'phi'],
  ['ω', '\\omega', 'omega'], ['Δ', '\\Delta', 'Delta'], ['Σ', '\\Sigma', 'Sigma'], ['Ω', '\\Omega', 'Omega'],
].map(([label, insert, title]) => ({ label, insert, title }));

let loaded: Promise<typeof import('mathlive')> | null = null;
function loadMathLive() {
  loaded ??= Promise.all([import('mathlive'), import('mathlive/fonts.css')]).then(([m]) => {
    m.MathfieldElement.fontsDirectory = null; // the fonts come bundled with the CSS above
    m.MathfieldElement.soundsDirectory = null;
    return m;
  });
  return loaded;
}

/**
 * Formula editor (double-click a KaTeX formula). The formula is edited on screen like in LyX: click into it, change a
 * number, add a fraction. The TeX that goes into the file is produced behind the scenes.
 */
export class MathDialog {
  private root: HTMLElement | null = null;

  constructor(private ed: Editor) {
    ed.on('math', (r) => void this.open(r as MathRequest));
  }

  async open(req: MathRequest) {
    if (!this.ed.doc || this.root) return;
    const { MathfieldElement } = await loadMathLive();
    if (this.root) return;
    const ed = this.ed;

    const field = new MathfieldElement();
    field.className = 'math-field';
    field.setAttribute('data-testid', 'math-field');
    field.mathVirtualKeyboardPolicy = 'manual';
    field.value = req.tex.trim();
    if (req.display) field.style.fontSize = '1.9rem';

    const ownLine = h('input', { type: 'checkbox', 'data-testid': 'math-display' }) as HTMLInputElement;
    const ok = h('button', { class: 'btn primary', text: 'Apply', 'data-testid': 'math-apply', disabled: true }) as HTMLButtonElement;
    // MathLive may spell the same formula slightly differently; only a real edit enables Apply
    let baseline = '';
    const sync = () => { ok.disabled = !field.getValue('latex').trim() || field.getValue('latex') === baseline; };
    field.addEventListener('input', sync);

    const palette = h('div', { class: 'math-palette' });
    const addKeys = (keys: Key[], cls: string) => {
      const row = h('div', { class: `math-row ${cls}` });
      for (const k of keys) {
        const b = h('button', { class: 'btn', type: 'button', text: k.label, title: k.title });
        b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the caret in the formula
        b.addEventListener('click', () => { field.focus();
          // without a selection nothing is wrapped: the slot stays empty to type into
          const picked = field.selection.ranges.some(([from, to]) => from !== to);
          field.insert(picked ? k.insert : k.insert.split('#@').join('#?'), { format: 'latex', selectionMode: 'placeholder' });
          sync(); });
        row.append(b);
      }
      palette.append(row);
    };
    addKeys(STRUCTURE, 'structure');
    addKeys(SYMBOLS, 'symbols');

    const close = () => { this.root?.remove(); this.root = null; document.removeEventListener('keydown', onKey, true); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !ok.disabled) { e.preventDefault(); ok.click(); }
    };
    ok.addEventListener('click', async () => {
      const tex = field.getValue('latex');
      let html = '';
      if (req.id !== null) {
        // the file holds finished KaTeX markup: render the new formula into it
        const katex = (await import('katex')).default;
        try { html = katex.renderToString(tex, { displayMode: req.display, throwOnError: true }); } catch (e) {
          ed.toast(`This formula cannot be written to the file: ${e instanceof Error ? e.message : String(e)}`, 'warn');
          return;
        }
      }
      // a formula written out in the file keeps its own spelling: only the stretch that was edited is written.
      // MathLive's 'latex-expanded' is its canonical spelling of whatever it holds (plain 'latex' hands an untouched
      // value back verbatim); a spelling of the file counts only if MathLive reads it as exactly the formula on screen.
      let write = tex;
      if (req.id === null && !req.insert) {
        const canon = (t: string) => { field.value = t; return field.getValue('latex-expanded'); };
        const want = field.getValue('latex-expanded');
        const orig = req.tex.trim();
        try {
          for (const cand of texSpliceCandidates(orig, canon(orig), want).slice(0, 12)) {
            if (canon(cand) === want) { write = cand; break; }
          }
        } catch { write = tex; }
        field.value = tex;
      }
      if (ed.applyMath(req, write, html, req.insert ? ownLine.checked : req.display)) close();
    });
    document.addEventListener('keydown', onKey, true);

    this.root = h('div', { class: 'sv-backdrop', 'data-testid': 'math-dialog' },
      h('div', { class: 'sv-box math-box', role: 'dialog', 'aria-label': 'Formula' },
        h('h3', { text: req.insert ? 'Insert formula' : 'Edit formula' }),
        h('p', { class: 'hint', text: req.insert ? 'Build the formula here; it is placed in the text where the cursor was. The buttons add fractions, roots, powers and symbols.' : 'Click into the formula and change it like text. The buttons add fractions, roots, powers and symbols.' }),
        palette,
        field,
        req.insert ? h('label', { class: 'hint math-own' }, ownLine, ' On its own line (centered)') : null,
        h('div', { class: 'sv-actions' }, h('span', { class: 'hint', text: 'Ctrl+Enter applies' }), h('button', { class: 'btn', text: 'Cancel', onclick: close }), ok)));
    document.body.append(this.root);
    await new Promise((r) => requestAnimationFrame(r));
    baseline = field.getValue('latex');
    field.focus();
    sync();
  }
}
