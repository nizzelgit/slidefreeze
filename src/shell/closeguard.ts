import { h } from './dom';
import type { Editor } from './editor';

export type CloseAnswer = 'close' | 'cancel';

/**
 * Asked by the desktop shell when the window's X is pressed. With unsaved changes it offers
 * overwrite / save as new / discard / cancel and resolves 'close' once the window may go.
 */
export class CloseGuard {
  private pending: Promise<CloseAnswer> | null = null;

  constructor(private ed: Editor) {}

  request(): Promise<CloseAnswer> {
    if (!this.ed.doc?.dirty) return Promise.resolve('close');
    this.pending ??= this.ask().finally(() => { this.pending = null; });
    return this.pending;
  }

  private ask(): Promise<CloseAnswer> {
    const ed = this.ed;
    return new Promise((resolve) => {
      const done = (a: CloseAnswer) => { root.remove(); document.removeEventListener('keydown', onKey, true); resolve(a); };
      const saveThen = async (forcePicker: boolean) => {
        for (const b of buttons) b.disabled = true;
        const ok = await ed.save(forcePicker);
        // a cancelled picker or a refused save leaves the file dirty: stay open
        if (ok && !ed.doc?.dirty) return done('close');
        for (const b of buttons) b.disabled = false;
      };
      const overwrite = h('button', { class: 'btn primary', 'data-testid': 'close-save', text: ed.handle ? `Save to ${ed.fileName}` : 'Save…', onclick: () => void saveThen(false) });
      const saveAs = h('button', { class: 'btn', 'data-testid': 'close-saveas', text: 'Save as new file…', onclick: () => void saveThen(true) });
      const discard = h('button', { class: 'btn danger', 'data-testid': 'close-discard', text: "Don't save", onclick: () => done('close') });
      const cancel = h('button', { class: 'btn', 'data-testid': 'close-cancel', text: 'Cancel', onclick: () => done('cancel') });
      const buttons = [overwrite, saveAs, discard, cancel];
      const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); done('cancel'); } };
      document.addEventListener('keydown', onKey, true);
      const root = h('div', { class: 'sv-backdrop', 'data-testid': 'close-dialog' },
        h('div', { class: 'sv-box close-box', role: 'alertdialog', 'aria-label': 'Unsaved changes' },
          h('h3', { text: 'Save changes before closing?' }),
          h('p', { class: 'hint', text: `${ed.fileName} has unsaved changes. They are lost if you close without saving.` }),
          h('div', { class: 'sv-actions' }, discard, cancel, saveAs, overwrite)));
      document.body.append(root);
      overwrite.focus();
    });
  }
}
