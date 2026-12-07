import type { Editor } from './editor';
import { slideTitle } from '../core/deck';
import { clear, debounce, h } from './dom';

export class SlidesPanel {
  private list: HTMLElement;
  constructor(private ed: Editor, private root: HTMLElement) {
    const bar = h('div', { class: 'slide-actions' },
      h('button', { class: 'icon-btn', title: 'Duplicate slide', 'data-testid': 'slide-dup', text: '⧉', onclick: () => ed.duplicateSlide() }),
      h('button', { class: 'icon-btn', title: 'Delete slide', 'data-testid': 'slide-del', text: '🗑', onclick: () => ed.deleteSlide() }),
      h('button', { class: 'icon-btn', title: 'Move slide up', text: '↑', onclick: () => ed.moveSlide(ed.slideIdx, -1) }),
      h('button', { class: 'icon-btn', title: 'Move slide down', text: '↓', onclick: () => ed.moveSlide(ed.slideIdx, 1) }),
      (() => {
        const sel = h('select', { class: 'inp mini', title: 'How slides are shown on the canvas', 'data-testid': 'deck-mode' }) as HTMLSelectElement;
        for (const [v, t] of [['auto', 'Auto'], ['single', 'One slide'], ['all', 'All slides']]) sel.append(h('option', { value: v, text: t }));
        sel.addEventListener('change', () => ed.setDeckMode(sel.value as 'auto' | 'single' | 'all'));
        return sel;
      })());
    this.list = h('div', { class: 'slide-list', 'data-testid': 'slides' });
    root.append(bar, this.list);
    const render = debounce(() => this.render(), 60);
    ed.on('deck', render);
    ed.on('doc', render);
    ed.on('change', render);
  }

  render() {
    const ed = this.ed;
    clear(this.list);
    const deck = ed.deck;
    const panel = this.root.closest('section');
    if (!deck || !ed.map) {
      panel?.classList.add('empty');
      return;
    }
    panel?.classList.remove('empty');
    deck.slides.forEach((id, i) => {
      const row = h('div', { class: 'slide-row' + (i === ed.slideIdx ? ' cur' : ''), role: 'button', tabIndex: 0, dataset: { index: String(i) } },
        h('span', { class: 'num', text: String(i + 1) }),
        h('span', { class: 'title', text: slideTitle(ed.map!, id) }));
      row.addEventListener('click', () => { ed.gotoSlide(i); ed.selectById(id, 'tree'); });
      this.list.append(row);
    });
    const kind = h('div', { class: 'dim small', text: `${deck.slides.length} slides · detected via ${deck.kind}` });
    this.list.append(kind);
  }
}
