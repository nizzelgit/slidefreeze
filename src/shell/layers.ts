import type { Editor } from './editor';
import type { ElInfo, NodeRef } from '../core/sourcemap';
import { classList } from '../core/sourcemap';
import { mapOffset, type Patch } from '../core/patch';
import { clear, debounce, h } from './dom';

const CHILD_CAP = 400;

export class LayerTree {
  private expanded = new Set<number>(); // by start offset
  private rowsById = new Map<number, HTMLElement>();
  private showAll = new Set<number>();
  private filter = '';
  private root: HTMLElement;
  private list: HTMLElement;

  constructor(private ed: Editor, container: HTMLElement) {
    this.root = container;
    const search = h('input', { type: 'search', placeholder: 'Find (tag, #id, .class, text)…', 'data-testid': 'layer-search', class: 'layer-search' }) as HTMLInputElement;
    search.addEventListener('input', debounce(() => { this.filter = search.value.trim().toLowerCase(); this.render(); }, 150));
    this.list = h('div', { class: 'layer-list', role: 'tree', 'data-testid': 'layers' });
    container.append(search, this.list);
    const rerender = debounce(() => this.render(), 120);
    ed.on('doc', () => { this.expanded.clear(); this.showAll.clear(); this.expandDefault(); this.render(); });
    ed.on('change', (d) => {
      const { patches } = d as { patches: Patch[] };
      const next = new Set<number>();
      for (const s of this.expanded) next.add(mapOffset(s, patches, 1));
      this.expanded = next;
      rerender();
    });
    ed.on('selection', (d) => {
      const origin = (d as { origin?: string })?.origin;
      if (origin !== 'tree') this.revealSelection();
      this.markSelection();
    });
    ed.on('hover', () => this.markHover());
  }

  private expandDefault() {
    const map = this.ed.map;
    if (!map) return;
    for (const e of map.els) if (!e.implicit && e.parent < 0) this.expanded.add(e.start);
    if (map.rootId >= 0) for (const n of map.els[map.rootId].nodes) if (n.kind === 'el') this.expandImplicitOrExplicit(map.els[n.id], 1);
  }
  private expandImplicitOrExplicit(e: ElInfo, depth: number) {
    if (!e.implicit) this.expanded.add(e.start);
    if (depth < 2) for (const n of e.nodes) if (n.kind === 'el') this.expandImplicitOrExplicit(this.ed.map!.els[n.id], depth + 1);
  }

  private revealSelection() {
    const e = this.ed.selectedEl;
    if (!e || !this.ed.map) return;
    let changed = false;
    for (let p = e.parent; p >= 0; p = this.ed.map.els[p].parent) {
      const pe = this.ed.map.els[p];
      if (!pe.implicit && !this.expanded.has(pe.start)) { this.expanded.add(pe.start); changed = true; }
    }
    // make sure the row is within the capped child range
    if (changed) this.render();
    else if (!this.rowsById.has(e.id)) this.render();
  }

  private label(e: ElInfo): HTMLElement {
    const cls = classList(e);
    const id = e.attrs.get('id')?.value;
    let snippet = '';
    for (const n of e.nodes) if (n.kind === 'text' && !e.rawText) { const t = n.value.trim(); if (t) { snippet = t.replace(/\s+/g, ' ').slice(0, 28); break; } }
    return h('span', { class: 'lbl' },
      h('b', { class: 'tag' }, e.tag),
      id ? h('span', { class: 'idc' }, '#' + id) : null,
      cls.length ? h('span', { class: 'cls' }, '.' + cls.slice(0, 2).join('.') + (cls.length > 2 ? '…' : '')) : null,
      snippet ? h('span', { class: 'snip' }, ' ' + snippet) : null);
  }

  private matches(e: ElInfo): boolean {
    if (!this.filter) return true;
    const f = this.filter;
    if (f.startsWith('#')) return (e.attrs.get('id')?.value ?? '').toLowerCase().includes(f.slice(1));
    if (f.startsWith('.')) return classList(e).some((c) => c.toLowerCase().includes(f.slice(1)));
    if (e.tagLower.includes(f)) return true;
    for (const n of e.nodes) if (n.kind === 'text' && !e.rawText && n.value.toLowerCase().includes(f)) return true;
    return false;
  }

  render() {
    const map = this.ed.map;
    clear(this.list);
    this.rowsById.clear();
    if (!map) return;
    let matchSet: Set<number> | null = null;
    if (this.filter) {
      matchSet = new Set();
      let count = 0;
      for (const e of map.els) {
        if (e.implicit || !this.matches(e)) continue;
        if (++count > 300) break;
        for (let p = e.id; p >= 0; p = map.els[p].parent) matchSet.add(p);
      }
    }
    const frag = document.createDocumentFragment();
    const visit = (refs: NodeRef[], depth: number) => {
      let shown = 0;
      const els = refs.filter((r): r is Extract<NodeRef, { kind: 'el' }> => r.kind === 'el');
      for (const r of els) {
        const e = map.els[r.id];
        if (matchSet && !matchSet.has(e.id)) continue;
        if (!matchSet && !e.implicit && shown >= CHILD_CAP && !this.showAll.has(e.parent)) {
          const more = h('div', { class: 'layer-row more', style: `padding-left:${depth * 14 + 8}px`, text: `… ${els.length - shown} more (click to show)` });
          more.addEventListener('click', () => { this.showAll.add(e.parent); this.render(); });
          frag.append(more);
          return;
        }
        shown++;
        if (e.implicit) { visit(e.nodes, depth); continue; }
        const hasKids = e.nodes.some((n) => n.kind === 'el');
        const open = matchSet ? true : this.expanded.has(e.start);
        const caret = h('span', { class: 'caret' + (hasKids ? '' : ' none'), text: hasKids ? (open ? '▾' : '▸') : '' });
        const row = h('div', {
          class: 'layer-row' + (e.readOnly ? ' ro' : '') + (e.inTemplate ? ' tpl' : ''),
          style: `padding-left:${depth * 14 + 6}px`,
          role: 'treeitem',
          draggable: !e.readOnly,
          dataset: { id: String(e.id) },
          title: e.readOnly ? `Read-only: ${e.readOnly}` : e.inTemplate ? 'Inside <template> (not rendered)' : '',
        }, caret, this.label(e), e.readOnly ? h('span', { class: 'lock', text: '🔒' }) : null);
        caret.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (!hasKids) return;
          if (this.expanded.has(e.start)) this.expanded.delete(e.start); else this.expanded.add(e.start);
          this.render();
        });
        row.addEventListener('click', () => this.ed.selectById(e.id, 'tree'));
        row.addEventListener('dblclick', () => this.ed.startTextEdit());
        row.addEventListener('mouseenter', () => this.ed.host.post({ type: 'hover', id: e.id }));
        row.addEventListener('mouseleave', () => this.ed.host.post({ type: 'hover', id: null }));
        this.wireDnd(row, e);
        this.rowsById.set(e.id, row);
        frag.append(row);
        if (hasKids && open) visit(e.nodes, depth + 1);
      }
    };
    const rootRefs = map.top;
    visit(rootRefs, 0);
    this.list.append(frag);
    this.markSelection();
  }

  private wireDnd(row: HTMLElement, e: ElInfo) {
    row.addEventListener('dragstart', (ev) => {
      ev.dataTransfer?.setData('text/x-wysiwyg-id', String(e.id));
      ev.dataTransfer!.effectAllowed = 'move';
    });
    const zone = (ev: DragEvent): 'before' | 'after' | 'inside' => {
      const r = row.getBoundingClientRect();
      const y = (ev.clientY - r.top) / r.height;
      if (y < 0.28) return 'before';
      if (y > 0.72) return 'after';
      return 'inside';
    };
    row.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer?.types.includes('text/x-wysiwyg-id')) return;
      ev.preventDefault();
      row.dataset.drop = zone(ev);
    });
    row.addEventListener('dragleave', () => delete row.dataset.drop);
    row.addEventListener('drop', (ev) => {
      ev.preventDefault();
      delete row.dataset.drop;
      const src = Number(ev.dataTransfer?.getData('text/x-wysiwyg-id'));
      const map = this.ed.map;
      if (!map || !Number.isInteger(src) || src === e.id) return;
      const z = zone(ev);
      if (z === 'inside') return void this.ed.moveElement(src, e.id, null);
      const parent = map.els[e.parent];
      if (!parent) return;
      if (z === 'before') return void this.ed.moveElement(src, parent.id, e.id);
      // after: find next explicit sibling
      const sibs: ElInfo[] = [];
      const collect = (refs: NodeRef[]) => refs.forEach((n) => { if (n.kind === 'el') { const c = map.els[n.id]; if (c.implicit) collect(c.nodes); else sibs.push(c); } });
      collect(parent.nodes);
      const idx = sibs.findIndex((x) => x.id === e.id);
      const next = sibs[idx + 1];
      this.ed.moveElement(src, parent.id, next && next.id !== src ? next.id : next ? (sibs[idx + 2]?.id ?? null) : null);
    });
    row.addEventListener('dragend', () => this.list.querySelectorAll('[data-drop]').forEach((r) => r.removeAttribute('data-drop')));
  }

  private markSelection() {
    this.list.querySelectorAll('.layer-row.sel').forEach((r) => r.classList.remove('sel'));
    const e = this.ed.selectedEl;
    if (!e) return;
    const row = this.rowsById.get(e.id);
    if (row) {
      row.classList.add('sel');
      row.scrollIntoView({ block: 'nearest' });
    }
  }
  private markHover() {
    this.list.querySelectorAll('.layer-row.hov').forEach((r) => r.classList.remove('hov'));
    if (this.ed.hoverId !== null) this.rowsById.get(this.ed.hoverId)?.classList.add('hov');
  }
}
