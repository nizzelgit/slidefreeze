import { Annotation, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { html } from '@codemirror/lang-html';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, defaultHighlightStyle, foldGutter, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { applyPatches, type Patch } from '../core/patch';
import { escapeUnencodable } from '../core/codec';
import type { Editor } from './editor';
import { debounce } from './dom';

const External = Annotation.define<boolean>();
const setRange = StateEffect.define<{ from: number; to: number; tagTo: number } | null>();

const rangeField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setRange)) {
        if (!e.value) return Decoration.none;
        const { from, to, tagTo } = e.value;
        const marks = [];
        if (to > from) marks.push(Decoration.mark({ class: 'cm-el-range' }).range(from, to));
        if (tagTo > from) marks.push(Decoration.mark({ class: 'cm-el-start' }).range(from, tagTo));
        return Decoration.set(marks, true);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Source text <-> CodeMirror text (CodeMirror normalises CRLF/CR to one char "\n"). */
class LineMap {
  private crlf: number[] = []; // source offsets of the CR in every CRLF pair
  constructor(public src: string) {
    for (let i = src.indexOf('\r'); i >= 0; i = src.indexOf('\r', i + 1)) if (src.charCodeAt(i + 1) === 10) this.crlf.push(i);
  }
  display(): string {
    return this.crlf.length || this.src.includes('\r') ? this.src.replace(/\r\n|\r/g, '\n') : this.src;
  }
  toDisplay(s: number): number {
    let lo = 0, hi = this.crlf.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.crlf[m] < s) lo = m + 1; else hi = m; }
    return s - lo;
  }
  toSource(d: number): number {
    // number of CRs whose display position (cr_k - k) < d
    let lo = 0, hi = this.crlf.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.crlf[m] - m < d) lo = m + 1; else hi = m; }
    return d + lo;
  }
}

export class CodeView {
  view: EditorView;
  private map: LineMap;
  private syncing = false;

  constructor(private ed: Editor, private parent: HTMLElement) {
    this.map = new LineMap('');
    const ext: Extension[] = [
      lineNumbers(), highlightActiveLineGutter(), foldGutter(), drawSelection(), indentOnInput(), bracketMatching(),
      highlightActiveLine(), highlightSelectionMatches(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      html({ matchClosingTags: true, autoCloseTags: true }),
      rangeField,
      EditorView.lineWrapping,
      Prec.highest(keymap.of([
        { key: 'Mod-z', run: () => { void ed.undo(); return true; } },
        { key: 'Mod-y', run: () => { void ed.redo(); return true; } },
        { key: 'Mod-Shift-z', run: () => { void ed.redo(); return true; } },
        { key: 'Mod-s', run: () => { void ed.save(); return true; } },
      ])),
      keymap.of([...defaultKeymap, ...searchKeymap, indentWithTab]),
      EditorView.updateListener.of((u) => this.onUpdate(u)),
      EditorView.contentAttributes.of({ 'data-testid': 'code-content', spellcheck: 'false' }),
    ];
    this.view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions: ext }) });
    const onSel = debounce(() => {
      if (!this.view.hasFocus || this.syncing) return;
      const head = this.view.state.selection.main.head;
      ed.selectByOffset(this.map.toSource(head), 'code');
    }, 120);
    this.onSelDebounced = onSel;
    ed.on('doc', () => this.reset());
    ed.on('change', (d) => this.onEditorChange(d as { patches: Patch[]; origin: string }));
    ed.on('selection', (d) => {
      if ((d as { origin?: string })?.origin !== 'code') this.highlight(true);
      else this.highlight(false);
    });
  }
  private onSelDebounced: () => void;

  private reset() {
    const text = this.ed.doc?.text ?? '';
    this.map = new LineMap(text);
    this.syncing = true;
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: this.map.display() }, annotations: External.of(true), effects: setRange.of(null) });
    this.syncing = false;
    this.highlight(false);
  }

  private onEditorChange(d: { patches: Patch[]; origin: string }) {
    if (d.origin === 'code') {
      if (this.map.src !== this.ed.doc!.text) this.reset();
      return;
    }
    // apply the same patches to the code view as minimal CodeMirror changes
    const old = this.map;
    const changes = d.patches.map((p) => ({ from: old.toDisplay(p.start), to: old.toDisplay(p.end), insert: p.text.replace(/\r\n|\r/g, '\n') }));
    const nextSrc = applyPatches(old.src, d.patches);
    this.syncing = true;
    try {
      this.view.dispatch({ changes, annotations: External.of(true) });
    } catch {
      this.map = new LineMap(nextSrc);
      this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: this.map.display() }, annotations: External.of(true) });
    }
    this.syncing = false;
    this.map = new LineMap(nextSrc);
    if (nextSrc !== this.ed.doc?.text) this.reset();
    this.highlight(false);
  }

  private onUpdate(u: import('@codemirror/view').ViewUpdate) {
    if (u.docChanged && !u.transactions.some((t) => t.annotation(External))) {
      const doc = this.ed.doc;
      if (!doc) return;
      const old = this.map;
      const patches: Patch[] = [];
      u.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        const text = escapeUnencodable(inserted.toString().replace(/\n/g, doc.eol), doc.enc);
        patches.push({ start: old.toSource(fromA), end: old.toSource(toA), text });
      });
      // CodeMirror forbids dispatching from inside an update: defer the editor notification.
      this.map = new LineMap(applyPatches(old.src, patches));
      queueMicrotask(() => this.ed.codeEdit(patches));
    } else if (u.selectionSet && !u.docChanged) this.onSelDebounced();
  }

  /** Highlight the selected element's source range. */
  highlight(scroll: boolean) {
    const e = this.ed.selectedEl;
    if (!e) {
      this.view.dispatch({ effects: setRange.of(null), annotations: External.of(true) });
      return;
    }
    const m = this.map;
    const from = m.toDisplay(e.start);
    const to = m.toDisplay(e.end);
    const tagTo = m.toDisplay(e.startTag.end);
    this.syncing = true;
    this.view.dispatch({
      effects: [setRange.of({ from, to, tagTo }), ...(scroll ? [EditorView.scrollIntoView(from, { y: 'center' })] : [])],
      selection: scroll ? { anchor: from } : undefined,
      annotations: External.of(true),
    });
    this.syncing = false;
  }

  measure() {
    this.view.requestMeasure();
  }
}
