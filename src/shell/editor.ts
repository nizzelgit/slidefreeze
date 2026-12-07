import { EditorDocument } from '../core/document';
import { EditError } from '../core/errors';
import {
  opDelete, opDuplicate, opInsertHtml, opMove, opReorder, opReplaceImage, opSetAttr, opSetPlainText, opSetStyle, opSetText,
  type OpResult,
} from '../core/ops';
import { mapOffset, type Patch } from '../core/patch';
import { detectDeck, slideOfChange, type Deck } from '../core/deck';
import { findScriptStrings, stringPatches, textChangeProblem, type ScriptString } from '../core/scriptstrings';
import { escapeHtmlText, findMathSources, formulaResolver, mathPatches, pageDelimiters, pickMathHits, tokenOffset } from '../core/math';
import { runtimeMovePatches } from '../core/scriptmove';
import { attrEditNeedsReload, repeatInfo } from '../core/scripted';
import { idUsedInScript, numbersIn, pickNumber, valuePatches, type ScriptNumber } from '../core/scriptvalues';
import { resolveBoundImage } from '../core/boundsrc';
import { sourceTokens, tokEq, type Tok } from '../core/tokens';
import { alignLoose, attrShowing, counterAttrOf, rebaseEdit, type CounterAttr } from '../core/textmatch';
import { normalizeEdited, wireToTokens, type FromCanvas, type ReplayStep, type SelectionInfo } from '../core/protocol';
import type { ElInfo, SourceMap } from '../core/sourcemap';
import { CanvasHost } from '../canvas/canvas-host';
import type { SnapConfig } from '../canvas/inject';
import { EncodeError } from '../core/codec';
import type { FileIO, FileSystemFileHandleLike } from '../platform/fileio';
import type { AssetSource } from '../platform/assets';

export type EditorEvent =
  | 'doc' | 'change' | 'selection' | 'toast' | 'status' | 'deck' | 'history' | 'canvas' | 'editing' | 'hover' | 'script-values' | 'math';

export interface Toast {
  level: 'info' | 'warn' | 'error' | 'ok';
  msg: string;
}

/** A formula to edit, or (with `insert`) a new one to put into a text at the caret. */
export type MathRequest = Extract<FromCanvas, { type: 'math-edit' }> & { insert?: { id: number; index: number } };

export type Soft =
  | { type: 'style'; id: number; props: Record<string, string | null> }
  | { type: 'attr'; id: number; name: string; value: string | null }
  /** the live DOM already reflects the change */
  | { type: 'none' };

type Listener = (data?: unknown) => void;

const SNAP_KEY = 'wysiwyg.snap';
function loadSnap(): SnapConfig {
  const d: SnapConfig = { grid: true, size: 8, objects: true };
  try {
    const v = JSON.parse(localStorage.getItem(SNAP_KEY) ?? 'null');
    if (v && typeof v === 'object') {
      if (typeof v.grid === 'boolean') d.grid = v.grid;
      if (typeof v.objects === 'boolean') d.objects = v.objects;
      if (typeof v.size === 'number' && v.size >= 1 && v.size <= 500) d.size = v.size;
    }
  } catch { /* storage unavailable or corrupt */ }
  return d;
}

export class Editor {
  doc: EditorDocument | null = null;
  handle: FileSystemFileHandleLike | null = null;
  fileName = '';
  mode: 'edit' | 'preview' = 'edit';
  neutralize = true;
  /** Play/Pause: the document runs for real; paused = frozen but editable. Any reload ends it. */
  live: 'off' | 'playing' | 'paused' = 'off';
  /** clicks reach the page's own handlers (tabs, accordions); the clicked elements are replayed after a reload */
  interact = false;
  /** grid / alignment snapping for moves; remembered across sessions */
  snap: SnapConfig = loadSnap();
  /** what the user did to the running page (Interact clicks, navigation keys): done again after each reload, never saved */
  private clicks: ReplayStep[] = [];
  private clicksShape = 0;
  /**
   * For the navigation keys in `clicks` (same indexes): the key of what the page looked like after the step, as the canvas
   * reported it (null: not known). `fp0` is the page before the first step. Lets the log shrink when the user comes back to
   * a place: forth and back leaves nothing to replay.
   */
  private stepFps: ({ sid: number; fp: string | null } | null)[] = [];
  private fp0: string | null = null;
  private stepSid = 1;
  /** the page keys told two places apart at least once, so equal keys do mean "same place" for this document */
  private fpTells = false;
  deckMode: 'auto' | 'single' | 'all' = 'auto';
  selStart: number | null = null;
  selInfo: SelectionInfo | null = null;
  hoverId: number | null = null;
  deck: Deck | null = null;
  slideIdx = 0;
  runtimeCount = 0;
  /** element of the file hit by the last double-click on the canvas */
  private lastDbl: { id: number; at: number } | null = null;
  editingText = false;
  canvasReady = false;
  lastRenderToken = 0;
  private listeners = new Map<string, Set<Listener>>();
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRestoreSelect: number | null = null;
  /** slide the next render has to show, whatever the canvas shows now */
  private chosenSlide: number | null = null;
  /** text edit of script-rearranged text in progress: the page's (unwrapped) tokens when it began */
  private looseText: { id: number; before: Tok[] } | null = null;
  /** resolves the document's relative assets for the canvas copy (desktop folder server / connected folder) */
  assetSource: AssetSource | null = null;
  readonly host: CanvasHost;

  constructor(container: HTMLElement, public io: FileIO) {
    this.host = new CanvasHost(container);
    this.host.onMessage = (m) => this.onCanvasMessage(m);
    this.host.onLoaded = () => this.emit('canvas', { loaded: true });
  }

  // ------------------------------------------------------------------ events
  on(ev: EditorEvent, fn: Listener) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
    this.listeners.get(ev)!.add(fn);
    return () => this.listeners.get(ev)!.delete(fn);
  }
  emit(ev: EditorEvent, data?: unknown) {
    this.listeners.get(ev)?.forEach((fn) => {
      try {
        fn(data);
      } catch (e) {
        console.error('listener failed', ev, e);
      }
    });
  }
  toast(msg: string, level: Toast['level'] = 'info') {
    this.emit('toast', { msg, level } satisfies Toast);
  }

  // -------------------------------------------------------------------- docs
  get map(): SourceMap | null {
    return this.doc ? this.doc.map : null;
  }
  get selectedEl(): ElInfo | null {
    if (!this.doc || this.selStart === null) return null;
    return this.doc.map.els.find((e) => !e.implicit && e.start === this.selStart) ?? null;
  }

  openBytes(bytes: Uint8Array, name: string, handle: FileSystemFileHandleLike | null = null) {
    this.doc = EditorDocument.fromBytes(bytes, name);
    this.handle = handle;
    this.fileName = name;
    this.selStart = null;
    this.selInfo = null;
    this.slideIdx = 0;
    this.clicks = [];
    this.stepFps = [];
    this.fp0 = null;
    this.fpTells = false;
    this.deck = detectDeck(this.doc.map);
    for (const w of this.doc.warnings) this.toast(w, 'warn');
    if (this.doc.map.warnings.length) for (const w of this.doc.map.warnings) this.toast(w, 'warn');
    const blocked = this.doc.map.els.filter((e) => e.readOnly && !e.implicit).length;
    if (blocked) this.toast(`${blocked} element(s) have an ambiguous source mapping (malformed markup) and are read-only.`, 'warn');
    this.emit('doc');
    this.emit('history');
    this.emit('status');
    this.renderNow();
  }

  async openViaDialog() {
    const f = await this.io.open();
    if (f) this.openBytes(f.bytes, f.name, f.handle ?? null);
  }

  async save(forcePicker = false): Promise<boolean> {
    if (!this.doc) return false;
    await this.commitPendingText();
    let bytes: Uint8Array;
    try {
      bytes = this.doc.toBytes();
    } catch (e) {
      if (e instanceof EncodeError) {
        this.toast(`Cannot save: ${e.message}. Replace the character with an HTML entity such as &#x${e.codePoint.toString(16)}; in the code view.`, 'error');
        return false;
      }
      throw e;
    }
    const res = await this.io.save(this.fileName || 'document.html', bytes, this.handle, forcePicker);
    if (!res) return false;
    if (res.handle) this.handle = res.handle;
    if (res.name) this.fileName = res.name;
    this.doc.markSaved();
    this.toast(res.method === 'download' ? `Downloaded ${res.name} (${bytes.length} bytes)` : `Saved ${res.name} (${bytes.length} bytes)`, 'ok');
    this.emit('status');
    return true;
  }

  // ---------------------------------------------------------------- rendering
  renderSoon(delay = 250) {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => this.renderNow(), delay);
  }

  async renderNow(keepLive = false) {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = null;
    const doc = this.doc;
    if (!doc) return;
    if (!keepLive && this.live !== 'off') {
      this.live = 'off';
      this.toast('Live view ended: the change needed a reload. Press Play to run the page again.', 'info');
      this.emit('status');
    }
    // element ids shift when the structure changes: recorded clicks would hit other elements, keys still mean the same
    if (doc.map.els.length !== this.clicksShape) {
      this.clicks = this.clicks.filter((c) => typeof c === 'object' && 'key' in c);
      this.clicksShape = doc.map.els.length;
      // the page is a different one now: what its states looked like before says nothing any more
      this.stepFps = this.clicks.map(() => null);
      this.fp0 = null;
    }
    const token = ++this.lastRenderToken;
    let scroll: [number, number] = [0, 0];
    const before = this.slideIdx;
    let moved: number | null = null;
    if (this.host.ready && this.host.mode === 'edit') {
      const st = await this.host.request<Extract<FromCanvas, { type: 'state' }>>({ type: 'get-state' }, 250);
      if (st) { scroll = st.scroll; if (st.slide !== before) moved = st.slide; }
    }
    // the slide an operation chose meanwhile (duplicate/move slide, undo) wins over where the canvas was
    const slide = this.chosenSlide ?? (this.slideIdx !== before || moved === null ? this.slideIdx : moved);
    this.chosenSlide = null;
    let assets = this.assetSource ? this.assetSource.prepare(doc.map, { doc, name: this.fileName, handle: this.handle }) : null;
    if (assets instanceof Promise) {
      this.canvasReady = false;
      assets = await assets.catch(() => null);
    }
    if (token !== this.lastRenderToken) return;
    this.deck = detectDeck(doc.map);
    const slides = this.deck?.slides ?? [];
    this.slideIdx = Math.min(Math.max(slide, 0), Math.max(0, slides.length - 1));
    const sel = this.selectedEl;
    this.canvasReady = false;
    this.host.load(doc.map, {
      mode: this.mode,
      neutralize: this.neutralize,
      live: this.live !== 'off' && this.mode === 'edit',
      slides,
      deckMode: this.deckMode,
      restore: { slide: this.slideIdx, scroll, selectId: sel ? sel.id : null, clicks: this.clicks, interact: this.interact, snap: this.snap },
      assets,
    });
    this.emit('deck');
    this.emit('canvas', { loading: true });
  }

  setMode(mode: 'edit' | 'preview') {
    if (this.mode === mode) return;
    void this.commitPendingText().then(() => {
      this.mode = mode;
      this.selInfo = null;
      this.renderNow();
      this.emit('status');
    });
  }

  /** Play -> Pause -> Play...; Play from the stopped state starts the page from the beginning of the current slide. */
  async toggleLive() {
    if (!this.doc || this.mode !== 'edit') return;
    if (this.live === 'off') {
      await this.commitPendingText();
      this.live = 'playing';
      this.selStart = null;
      this.selInfo = null;
      this.emit('selection', { origin: 'api' });
      await this.renderNow(true);
    } else if (this.live === 'playing') {
      this.live = 'paused';
      this.host.post({ type: 'live', paused: true });
    } else {
      this.live = 'playing';
      this.selStart = null;
      this.selInfo = null;
      this.emit('selection', { origin: 'api' });
      this.host.post({ type: 'live', paused: false });
    }
    this.emit('status');
  }

  stopLive() {
    if (this.live === 'off') return;
    this.live = 'off';
    this.renderNow();
    this.emit('status');
  }

  setInteract(on: boolean) {
    this.interact = on;
    this.host.post({ type: 'interact', on });
    this.emit('status');
  }

  setSnap(patch: Partial<SnapConfig>) {
    const size = patch.size !== undefined && isFinite(patch.size) && patch.size >= 1 && patch.size <= 500 ? patch.size : this.snap.size;
    this.snap = { ...this.snap, ...patch, size };
    this.host.post({ type: 'snap', ...this.snap });
    try { localStorage.setItem(SNAP_KEY, JSON.stringify(this.snap)); } catch { /* storage unavailable */ }
    this.emit('status');
  }

  setNeutralize(v: boolean) {
    this.neutralize = v;
    this.renderNow();
  }

  setDeckMode(m: 'auto' | 'single' | 'all') {
    this.deckMode = m;
    if (this.host.ready && this.mode === 'edit' && m !== 'auto') this.host.post({ type: 'deck-mode', mode: m });
    else this.renderNow();
  }

  // ---------------------------------------------------------------- selection
  selectById(id: number | null, origin: 'canvas' | 'tree' | 'code' | 'api' = 'api') {
    const doc = this.doc;
    if (!doc) return;
    if (id === null) {
      this.selStart = null;
      this.selInfo = null;
      if (origin !== 'canvas' && this.mode === 'edit') this.host.post({ type: 'clear-selection' });
    } else {
      const el = doc.map.els[id];
      if (!el || el.implicit) return;
      this.selStart = el.start;
      if (origin !== 'canvas' && this.mode === 'edit') this.host.post({ type: 'select', id });
    }
    this.emit('selection', { origin });
  }

  /** deepest explicit element at a source offset (code view caret) */
  selectByOffset(offset: number, origin: 'code' = 'code') {
    const doc = this.doc;
    if (!doc) return;
    let best: ElInfo | null = null;
    for (const e of doc.map.els) {
      if (e.implicit) continue;
      if (e.start <= offset && offset < e.end && (!best || e.start >= best.start) ) best = e;
    }
    if (best && (best.start !== this.selStart)) this.selectById(best.id, origin);
  }

  // ----------------------------------------------------------------- applying
  /** Run an operation; returns true when the document changed. */
  run(build: (doc: EditorDocument) => OpResult, opts: { coalesce?: string; soft?: Soft; reload?: boolean } = {}): boolean {
    const doc = this.doc;
    if (!doc) return false;
    try {
      const res = build(doc);
      return this.applyResult(res, opts);
    } catch (e) {
      this.handleError(e);
      return false;
    }
  }

  private handleError(e: unknown) {
    if (e instanceof EditError) this.toast(e.message, e.code === 'verify-failed' ? 'error' : 'warn');
    else {
      console.error(e);
      this.toast('Unexpected error: ' + (e as Error).message, 'error');
    }
  }

  applyResult(res: OpResult, opts: { coalesce?: string; soft?: Soft; reload?: boolean } = {}): boolean {
    const doc = this.doc!;
    const beforeCount = doc.map.els.length;
    const r = doc.apply(res, { coalesceKey: opts.coalesce });
    if (r.noop) return false;
    this.afterPatches([r.patches], res.selectStart);
    this.emit('change', { patches: r.patches, origin: 'op' });
    const sameShape = doc.map.els.length === beforeCount;
    if (opts.soft && sameShape && !opts.reload && this.mode === 'edit' && this.host.ready) {
      const s = opts.soft;
      if (s.type === 'none') { /* live DOM already up to date */ }
      else if (s.type === 'style') this.host.post({ type: 'apply-style', id: s.id, props: s.props });
      else this.host.post({ type: 'apply-attr', id: s.id, name: s.name, value: s.value });
    } else if (opts.soft && sameShape && !opts.reload && this.mode === 'preview') {
      this.renderSoon(120);
    } else this.renderNow();
    this.emit('history');
    this.emit('status');
    this.emit('selection', { origin: 'api' });
    return true;
  }

  private afterPatches(lists: Patch[][], selectStart?: number) {
    let s = this.selStart;
    if (s !== null) for (const p of lists) s = mapOffset(s, p, 1);
    if (selectStart !== undefined) s = selectStart;
    this.selStart = s;
    if (s !== null && !this.doc!.map.els.some((e) => !e.implicit && e.start === s)) {
      this.selStart = null;
      this.selInfo = null;
    }
  }

  /** Code-view edit: raw patches in source coordinates (coalesced into one undo step while typing). */
  codeEdit(patches: Patch[]) {
    const doc = this.doc;
    if (!doc || !patches.length) return;
    const r = doc.applyRaw(patches, 'Edit source', 'code');
    if (r.noop) return;
    this.afterPatches([r.patches]);
    this.emit('change', { patches: r.patches, origin: 'code' });
    this.emit('history');
    this.emit('status');
    this.emit('selection', { origin: 'code' });
    this.renderSoon(400);
  }

  async undo() {
    await this.stepHistory('undo');
  }
  async redo() {
    await this.stepHistory('redo');
  }
  private async stepHistory(dir: 'undo' | 'redo') {
    const doc = this.doc;
    if (!doc) return;
    await this.commitPendingText();
    try {
      const lists = dir === 'undo' ? doc.undo() : doc.redo();
      if (!lists) return;
      this.afterPatches(lists);
      for (const l of lists) this.emit('change', { patches: l, origin: dir });
      // show the slide the step changed (undo of "duplicate slide" returns to the slide that was duplicated)
      const at = slideOfChange(doc.map, detectDeck(doc.map), lists[lists.length - 1], this.slideIdx);
      if (at !== null) this.chosenSlide = at;
      this.renderNow();
      this.emit('history');
      this.emit('status');
      this.emit('selection', { origin: 'api' });
    } catch (e) {
      this.handleError(e);
      this.emit('history');
    }
  }

  async commitPendingText() {
    if (this.editingText && this.host.ready) {
      await this.host.request({ type: 'commit-text' }, 600);
      // allow the text-commit message to be processed
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  // ------------------------------------------------------------ canvas events
  private onCanvasMessage(m: FromCanvas) {
    const doc = this.doc;
    if (!doc) return;
    switch (m.type) {
      case 'ready':
        this.canvasReady = true;
        this.runtimeCount = m.runtimeCount;
        this.emit('status');
        this.emit('canvas', { ready: true });
        break;
      case 'dbl-target':
        this.lastDbl = { id: m.id, at: Date.now() };
        break;
      case 'runtime-count':
        this.runtimeCount = m.count;
        this.emit('status');
        break;
      case 'select': {
        this.selInfo = m.info;
        if (m.info && m.info.id !== null) {
          const el = doc.map.els[m.info.id];
          this.selStart = el && !el.implicit ? el.start : null;
        } else this.selStart = null;
        this.emit('selection', { origin: 'canvas' });
        break;
      }
      case 'hover':
        this.hoverId = m.id;
        this.emit('hover');
        break;
      case 'deck':
        if (m.current >= 0) this.slideIdx = m.current;
        this.emit('deck');
        break;
      case 'editing':
        this.editingText = m.on;
        this.emit('editing');
        break;
      case 'text-begin':
        this.onTextBegin(m);
        break;
      case 'text-commit':
        this.onTextCommit(m);
        break;
      case 'style':
        this.run(
          (d) => opSetStyle(d.map, d.ctx, m.id, m.props),
          { coalesce: m.coalesce || undefined, soft: { type: 'style', id: m.id, props: m.props } }
        );
        break;
      case 'runtime-text':
        this.onRuntimeText(m);
        break;
      case 'math-edit':
        this.emit('math', m satisfies MathRequest);
        break;
      case 'math-insert-at': {
        const el = doc.map.els[m.id];
        if (!el) break;
        if (!pageDelimiters(doc.map)) { this.toast('This page does not turn formulas in its text into math automatically (no KaTeX auto-render), so a new formula cannot be inserted here.', 'warn'); break; }
        let src;
        try { src = sourceTokens(doc.map, el); } catch { break; }
        const index = wireToTokens(m.items, formulaResolver(src.toks, doc.map)).length;
        this.emit('math', { type: 'math-edit', tex: '', display: false, id: null, nth: 0, count: 0, insert: { id: m.id, index } } satisfies MathRequest);
        break;
      }
      case 'runtime-move': {
        const r = runtimeMovePatches(doc.map, m);
        if (Array.isArray(r)) this.run(() => ({ patches: r, label: 'Move drawing part' }));
        else this.toast(r.error, 'warn');
        break;
      }
      case 'svg-text':
        // the canvas already shows the new text; if the source cannot take it, rebuild the canvas so it shows the truth again
        if (!this.run((d) => opSetPlainText(d.map, d.ctx, m.id, m.text), { soft: { type: 'none' } })) this.renderSoon(50);
        break;
      case 'notice':
        this.toast(m.msg, m.level);
        break;
      case 'log':
        console.warn('[canvas]', m.msg);
        break;
      case 'key':
        this.handleKey(m);
        break;
      case 'replace-image':
        void this.replaceImage(m.id);
        break;
      case 'interact-click':
        this.recordStep(m.nth === 0 && m.path.length === 0 ? m.id : { id: m.id, nth: m.nth, path: m.path });
        break;
      case 'interact-key':
        this.recordStep({ key: m.key });
        break;
      case 'page-state':
        this.onPageState(m);
        break;
      default:
        break;
    }
  }

  private recordStep(s: ReplayStep, sid?: number) {
    if (this.clicks.length >= 100) return;
    this.clicks.push(s);
    this.stepFps.push(sid === undefined ? null : { sid, fp: null });
  }

  /**
   * The canvas reports what the page looked like before and after a PageDown/PageUp it passed on (`sid`). When the page is
   * back at a place it was at earlier in the log, the steps since then are dropped; a key that changed nothing is dropped too.
   */
  private onPageState(m: Extract<FromCanvas, { type: 'page-state' }>) {
    const i = this.stepFps.findIndex((x) => x !== null && x.sid === m.sid);
    if (i < 0) return;
    const before = (j: number) => (j === 0 ? this.fp0 : this.stepFps[j - 1]?.fp ?? null);
    // ('' = the canvas could not tell: another key was pressed before the page stood still)
    if (m.before) {
      if (i === 0) this.fp0 ??= m.before;
      else if (this.stepFps[i - 1] && this.stepFps[i - 1]!.fp === null) this.stepFps[i - 1]!.fp = m.before;
    }
    if (!m.after) return;
    this.stepFps[i]!.fp = m.after;
    for (let j = 0; j <= i; j++) { const b = before(j); if (b !== null && b !== m.after) this.fpTells = true; }
    if (i !== this.clicks.length - 1 || !this.fpTells) return; // more was done since: leave the log alone
    for (let j = 0; j <= i; j++) {
      if (before(j) !== m.after) continue;
      this.clicks.length = j;
      this.stepFps.length = j;
      return;
    }
  }

  private firstMismatch(a: Tok[], b: Tok[]): string | null {
    if (a.length !== b.length) return `length ${a.length} (source) vs ${b.length} (page)`;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (x.k !== y.k) return `token ${i}: ${x.k} vs ${y.k}`;
      if (x.k === 'c') { if (x.ch !== (y as typeof x).ch) return `character ${i}`; }
      else if (x.k === 'm') { if (x.data !== (y as typeof x).data) return 'comment'; }
      else if (x.k === 'o' || x.k === 'x' || x.k === 'a') {
        if (!tokEq(x, y)) return `element ${i}`;
      }
    }
    return null;
  }

  private onTextBegin(m: Extract<FromCanvas, { type: 'text-begin' }>) {
    const doc = this.doc!;
    const el = doc.map.els[m.id];
    const nack = (reason: string) => this.host.post({ type: 'text-begin-ack', id: m.id, ok: false, reason });
    if (!el) return nack('Element not found in the source.');
    let src;
    try {
      src = sourceTokens(doc.map, el);
    } catch (e) {
      return nack(e instanceof EditError ? `Text editing refused: ${e.message}` : 'Text editing refused.');
    }
    const live = wireToTokens(m.items, formulaResolver(src.toks, doc.map));
    const mm = this.firstMismatch(src.toks, live);
    this.looseText = null;
    if (mm && this.beginLooseText(m, el, src.toks)) return; // [text] same text, only re-arranged by a script
    if (mm) {
      // ---- script-written text: offer to change it where the script gets it from (script value dialog)
      const offered = this.offerScriptSource(src.toks, live, m.id);
      if (offered !== null) return this.host.post({ type: 'text-begin-ack', id: m.id, ok: false, reason: offered, quiet: offered === '' });
      // ---- end script-written text
      return nack(`Text editing refused: this element's content on the page differs from the file (${mm}); a script probably generated or changed it at runtime, so writing it back could corrupt the source.`);
    }
    // [text] a counter that starts at a placeholder and counts up to a data-* attribute (no id needed)
    const ca = this.counterIn(el, src.toks);
    if (ca && (m.hit === ca.id || !src.toks.some((t, i) => t.k === 'c' && /\S/.test(t.ch) && !this.insideTok(src.toks, i, ca.id)))) {
      this.selectById(ca.id, 'api');
      return nack(`A script counts this number up to the value in "${ca.name}" (now ${ca.value}), so typing over it would change nothing. The number is selected: change ${ca.name} under Attributes on the right.`);
    }
    // a number a script fills in later (id used in a script, file text only a placeholder such as "0"): the file text is not what the page shows
    const filled = !ca && doc.map.els.some((d) => {
      if (d.implicit || d.start < el.start || d.end > el.end) return false;
      const idv = d.attrs.get('id')?.value;
      return !!idv && /^\s*[\d.,]+\s*[%€$]?\s*$/.test(doc.map.text.slice(d.inner.start, d.inner.end)) && idUsedInScript(doc.map, idv);
    });
    if (filled) {
      this.emit('script-values', { shown: '', numbers: [] });
      return nack('A script fills this number in. Enter the value it shows (press Play, pause at the end value, then double-click to have it filled in).');
    }
    // the text around such a counter is edited as usual, the counter itself stays as it is
    this.host.post({ type: 'text-begin-ack', id: m.id, ok: true, lock: ca ? [ca.id] : [] });
  }

  // ---- [text] helpers for text a script re-arranged or fills in (see core/textmatch.ts)
  /** A counter placeholder among the text root and the inline elements edited with it. */
  private counterIn(el: ElInfo, toks: Tok[]): CounterAttr | null {
    const ids = new Set<number>([el.id]);
    for (const t of toks) if (t.k === 'o' && t.id !== null) ids.add(t.id);
    return counterAttrOf(this.doc!.map, el, ids);
  }
  /** Is token `i` inside the inline element `id` (or is `id` the root itself, which has no tokens of its own)? */
  private insideTok(toks: Tok[], i: number, id: number): boolean {
    const o = toks.findIndex((t) => t.k === 'o' && t.id === id);
    if (o < 0) return true;
    const x = toks.findIndex((t) => t.k === 'x' && t.id === id);
    return i > o && (x < 0 || i < x);
  }
  private textInside(toks: Tok[], id: number): string | null {
    const o = toks.findIndex((t) => t.k === 'o' && t.id === id);
    const x = toks.findIndex((t) => t.k === 'x' && t.id === id);
    if (o < 0 || x < o) return null;
    return toks.slice(o + 1, x).map((t) => (t.k === 'c' ? t.ch : '')).join('');
  }
  /** The page differs from the file token by token. True when this was handled here (edit started or refused with a reason). */
  private beginLooseText(m: Extract<FromCanvas, { type: 'text-begin' }>, el: ElInfo, srcToks: Tok[]): boolean {
    const doc = this.doc!;
    const nack = (reason: string, silent = false) => this.host.post({ type: 'text-begin-ack', id: m.id, ok: false, reason, silent });
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    const flat = wireToTokens(m.flat ?? m.items, formulaResolver(srcToks, doc.map));
    if (alignLoose(srcToks, flat)) {
      this.looseText = { id: m.id, before: flat };
      this.host.post({ type: 'text-begin-ack', id: m.id, ok: true, flat: !!m.flat });
      return true;
    }
    const shown = norm((m.flat ?? m.items).map((it) => (it.t === 's' ? it.v : '')).join(''));
    const at = attrShowing(doc.map, el, shown);
    if (at) {
      // the element is selected (its attribute is in the panel on the right); a data-* attribute is also offered in
      // the script value dialog, where the new text is typed right away
      this.selectById(at.id, 'api');
      if (findScriptStrings(doc.map, shown, { parts: true }).some((s) => s.kind === 'attr')) {
        nack('', true);
        void this.host.request<Extract<FromCanvas, { type: 'around' }>>({ type: 'get-around', id: m.id }, 300)
          .then((r) => this.emit('script-values', { text: shown, around: r?.texts ?? [], elId: at.id }));
      } else nack(`A script writes this text from the attribute "${at.name}". The element is selected: change ${at.name} under Attributes on the right.`);
      return true;
    }
    if (m.rt === undefined) return false;
    const srcText = norm(srcToks.map((t) => (t.k === 'c' ? t.ch : ' ')).join(''));
    const rt = norm(m.rt);
    const rtHost = doc.map.els[m.rtHost ?? m.id];
    if (rt && srcText.includes(rt) && findScriptStrings(doc.map, rt, { host: rtHost, parts: true }).length) {
      // a library redrew the element from its own text (a Mermaid diagram): the label is changed in that text
      nack('', true);
      this.onCanvasMessage({ type: 'runtime-text', text: m.rt, host: m.rtHost ?? m.id, around: m.around ?? [] });
    } else if (rt && srcText.includes(rt)) {
      nack('A script rebuilds this text when the page loads, so it cannot be changed right here. Open the code view (</> Code) and change it there; the element is already selected.');
    } else if (rt) {
      nack('', true);
      this.onCanvasMessage({ type: 'runtime-text', text: m.rt, host: m.rtHost ?? m.id, around: m.around ?? [] });
    } else nack('A script created this element when the page loaded; it is not written in the file, so it cannot be changed here.');
    return true;
  }

  private onTextCommit(m: Extract<FromCanvas, { type: 'text-commit' }>) {
    const doc = this.doc!;
    const el = doc.map.els[m.id];
    if (!el) return;
    try {
      const src = sourceTokens(doc.map, el);
      let live = wireToTokens(m.items, formulaResolver(src.toks, doc.map));
      // [text] edit of script-rearranged text: carry the change over to the file's own tokens
      const ls = this.looseText && this.looseText.id === m.id ? this.looseText : null;
      this.looseText = null;
      const loose = !!ls;
      if (ls) {
        const al = alignLoose(src.toks, ls.before);
        if (!al) throw new EditError('unsafe-mapping', 'The file changed while this text was being edited, so nothing was written. Please edit the text again.');
        live = rebaseEdit(src.toks, ls.before, live, al);
      }
      const ca = this.counterIn(el, src.toks);
      if (ca) {
        const was = this.textInside(src.toks, ca.id);
        const now = this.textInside(live, ca.id);
        if (was !== null && now !== null && was !== now) throw new EditError('unsupported', `Not saved: a script counts the number up to the value in "${ca.name}" (now ${ca.value}), so typing over it would change nothing. Select the number and change ${ca.name} under Attributes on the right.`);
      }
      const norm = normalizeEdited(src.toks, live);
      const simple = !loose && !norm.changed && norm.toks.every((t) => (t.k === 'c' ? t.ch !== ' ' : t.k === 'o' || t.k === 'x' || t.k === 'a' ? t.id !== null : t.k === 'm'));
      const res = opSetText(doc.map, doc.ctx, m.id, norm.toks);
      const changed = this.applyResult(res, { soft: simple ? { type: 'none' } : undefined, reload: !simple });
      if (!changed) this.renderNow(); // nothing to write: restore canvas to the file's content
    } catch (e) {
      this.handleError(e);
      this.renderNow(); // revert the live DOM to what the file says
    }
  }

  // ------------------------------------------------------------ script-written text and numbers
  /**
   * Double-click on an element a script created. Its text is looked up in the scripts (whole strings, JSX text,
   * strings with markup, parts of strings), in data-attributes and in the text of the element a library redrew
   * (Mermaid, highlighted code); a short text that is mostly a number is looked up as a number.
   */
  private onRuntimeText(m: Extract<FromCanvas, { type: 'runtime-text' }>) {
    const doc = this.doc!;
    const host = m.host !== null ? doc.map.els[m.host] : undefined;
    if (findScriptStrings(doc.map, m.text, { host, parts: true }).length) {
      this.emit('script-values', { text: m.text.trim(), hostId: m.host, around: m.around, elId: m.host });
      return;
    }
    const nums = m.text.length <= 30 ? numbersIn(m.text) : [];
    if (nums.length) {
      const pick = pickNumber(doc.map, nums);
      if (pick.hits === 'value') { this.emit('script-values', { shown: m.text, numbers: pick.numbers, elId: m.host }); return; }
      this.toast('A script calculates this number, so it is not in the file as shown. Use "# Value" to change a number it is calculated from.', 'info');
      return;
    }
    this.toast('A script puts this text together, so it cannot be changed here. Use "# Value" to search for a word of it, or the code view.', 'info');
  }

  /**
   * The page shows something else than the file (`srcShown` vs `liveShown`): a script filled it in. Opens the script
   * value dialog for the part that differs and returns the message for the canvas ('' = the dialog says it all),
   * or null when nothing in the file can be offered.
   */
  private offerScriptSource(srcToks: Tok[], liveToks: Tok[], id: number): string | null {
    const doc = this.doc!;
    // text of the whole element, or of the part `part` (an element inside it) only
    const textOf = (toks: Tok[], part: number | null): string | null => {
      let out = '', depth = part === null ? 1 : 0, seen = part === null;
      for (const t of toks) {
        if (t.k === 'o') { if (depth > 0) depth++; else if (t.id === part) { depth = 1; seen = true; } }
        else if (t.k === 'x') { if (depth > 0 && --depth === 0 && part !== null) break; }
        else if (t.k === 'c' && depth > 0) out += t.ch;
      }
      return seen ? out : null;
    };
    let srcShown = textOf(srcToks, null)!;
    let liveShown = textOf(liveToks, null)!;
    // a paragraph with several script-filled parts ("<span>Intro</span> · 1 / <span>10</span>"): look up the one that was double-clicked
    const dbl = this.lastDbl && Date.now() - this.lastDbl.at < 2000 && this.lastDbl.id !== id ? this.lastDbl.id : null;
    if (dbl !== null) {
      const a = textOf(srcToks, dbl), b = textOf(liveToks, dbl);
      if (a !== null && b !== null && a !== b) { srcShown = a; liveShown = b; }
    }
    // only the part that differs was written by the script ("... bis <strong x-text>31. Januar 2027</strong> im ...")
    let p = 0;
    while (p < srcShown.length && p < liveShown.length && srcShown[p] === liveShown[p]) p++;
    let e = 0;
    while (e < srcShown.length - p && e < liveShown.length - p && srcShown[srcShown.length - 1 - e] === liveShown[liveShown.length - 1 - e]) e++;
    const mid = liveShown.slice(p, liveShown.length - e);
    // a number that changed only in some digits ("1.240" -> "1.380"): take the whole number
    let a = p, b = liveShown.length - e;
    while (a > 0 && /[\d.,]/.test(liveShown[a - 1])) a--;
    while (b < liveShown.length && /[\d.,]/.test(liveShown[b])) b++;
    const grown = liveShown.slice(a, b).replace(/[.,]+$/, '');
    const tries = [...new Set([mid.trim(), grown.trim(), liveShown.trim()])].filter(Boolean);
    for (const t of tries) {
      if (findScriptStrings(doc.map, t, { parts: true }).length) {
        // the texts shown next to the element tell equal places apart (two slides with the same section label)
        void this.host.request<Extract<FromCanvas, { type: 'around' }>>({ type: 'get-around', id }, 300)
          .then((r) => this.emit('script-values', { text: t, around: r?.texts ?? [], elId: dbl ?? id }));
        return '';
      }
    }
    const part = /\d/.test(grown) ? grown : liveShown;
    const nums = numbersIn(part);
    if (!nums.length) return null;
    const pick = pickNumber(doc.map, nums);
    if (pick.hits !== 'value') {
      // a counter caught while it counts (scroll-linked, mid-animation): what it shows is nowhere in the file, but the
      // value it counts to is written in its own data-* attribute
      const root = doc.map.els[id];
      const hit = dbl !== null ? doc.map.els[dbl] : undefined;
      const ca = (hit && counterAttrOf(doc.map, hit)) || (root ? this.counterIn(root, srcToks) : null);
      const end = ca ? Number(ca.value.trim().replace(',', '.')) : NaN;
      if (ca && isFinite(end) && end >= 0) {
        this.emit('script-values', { shown: part, numbers: [end], elId: ca.id, note: `The page shows ${part.trim()} at this moment; the number counts up to the value written in ${ca.name} (${ca.value.trim()}).` });
        return '';
      }
    }
    this.emit('script-values', { shown: part, numbers: pick.numbers, elId: dbl ?? id });
    return pick.hits === 'value' ? '' : 'This number is not in the file as shown: a script calculates it or is still counting. Search for the value it starts from or ends at.';
  }

  /** Rewrite the chosen script/data literals so the page shows `newValue` (one undo step, canvas reloads). */
  applyScriptValue(chosen: ScriptNumber[], newValue: number): boolean {
    if (!chosen.length || !isFinite(newValue) || newValue < 0) return false;
    const patches = valuePatches(chosen, newValue);
    return this.run(() => ({ patches, label: 'Change script value' }), { reload: true });
  }

  /** Rewrite the chosen places (from `findScriptStrings` on the current source) so they read `newText`. */
  applyScriptText(chosen: ScriptString[], newText: string): boolean {
    const doc = this.doc;
    if (!doc || !newText.trim() || !chosen.length) return false;
    const problem = chosen.map((c) => textChangeProblem(c, newText)).find(Boolean);
    if (problem) { this.toast(problem, 'warn'); return false; }
    const patches = stringPatches(chosen, newText).filter((p) => doc.map.text.slice(p.start, p.end) !== p.text);
    if (!patches.length) return false;
    return this.run(() => ({ patches, label: 'Change script text' }), { reload: true });
  }

  /**
   * Replace a formula. Pre-rendered KaTeX markup in the file is swapped for `html` (the dialog renders it);
   * a formula a script draws gets its TeX rewritten where the file spells it out.
   */
  applyMath(req: MathRequest, newTex: string, html: string, display = req.display): boolean {
    const doc = this.doc;
    if (!doc || !newTex.trim()) return false;
    if (req.insert) return this.insertMath(req.insert, newTex, display);
    if (req.id !== null) {
      const el = doc.map.els[req.id];
      if (!el || el.implicit || el.readOnly) { this.toast('This formula cannot be changed here: its source is ambiguous.', 'warn'); return false; }
      return this.run(() => ({ patches: [{ start: el.start, end: el.end, text: html }], label: 'Edit formula' }), { reload: true });
    }
    const hits = pickMathHits(findMathSources(doc.map, req.tex), req.nth, req.count);
    if (!hits.length) {
      this.toast('The TeX of this formula is not written out in the file (a script assembles it), so it cannot be changed from here. Use the code view.', 'warn');
      return false;
    }
    const patches = mathPatches(doc.map, hits, newTex);
    if (!patches.length) return false;
    const ok = this.run(() => ({ patches, label: 'Edit formula' }), { reload: true });
    if (ok && patches.length > 1) this.toast(`Changed ${patches.length} places in the source.`, 'ok');
    return ok;
  }

  /** "Formula" button while editing text: ask the canvas where the caret is; the formula dialog opens from its answer. */
  beginMathInsert() {
    if (!this.editingText) return this.toast('Click into a text first, then insert the formula at the caret.', 'info');
    this.host.post({ type: 'math-insert-begin' });
  }

  /** Write a new formula into the text at token `index`, in the delimiters the page's auto-render uses. */
  private insertMath(at: { id: number; index: number }, tex: string, display: boolean): boolean {
    const doc = this.doc!;
    const el = doc.map.els[at.id];
    const pd = pageDelimiters(doc.map);
    if (!el || !pd) return false;
    let src;
    try { src = sourceTokens(doc.map, el); } catch (e) { this.handleError(e); return false; }
    const [l, r] = display ? pd.display : pd.inline;
    const pos = tokenOffset(src.toks, src.emptyPos, at.index);
    const text = escapeHtmlText(l + tex.trim() + r);
    return this.run(() => ({ patches: [{ start: pos, end: pos, text }], label: 'Insert formula' }), { reload: true });
  }

  handleKey(m: { key: string; ctrl: boolean; shift: boolean }) {
    const k = m.key.toLowerCase();
    if (m.ctrl && k === 'z') void (m.shift ? this.redo() : this.undo());
    else if (m.ctrl && k === 'y') void this.redo();
    else if (m.ctrl && k === 's') void this.save(m.shift);
    else if (m.ctrl && k === 'd') this.duplicateSelected();
    else if (k === 'delete') this.deleteSelected();
    else if (k === 'pagedown') this.stepSlide(1);
    else if (k === 'pageup') this.stepSlide(-1);
  }

  // ---------------------------------------------------------- user operations
  private needSel(): ElInfo | null {
    const e = this.selectedEl;
    if (!e) this.toast('Select an element first.', 'info');
    return e;
  }

  setStyle(props: Record<string, string | null>, coalesce?: string) {
    const e = this.needSel();
    if (!e) return;
    this.run((d) => opSetStyle(d.map, d.ctx, e.id, props), { coalesce, soft: { type: 'style', id: e.id, props } });
  }

  setAttr(name: string, value: string | null, coalesce?: string) {
    const e = this.needSel();
    if (!e) return;
    // data-* and framework directives are read by the page's script when it starts (reveal's data-background-*, impress's
    // data-x, a counter's data-target): only a rebuilt canvas shows the change. While the page plays or is paused the
    // attribute is just set, so the live view goes on.
    const reload = this.live === 'off' && attrEditNeedsReload(this.doc!.map, name.toLowerCase());
    this.run((d) => opSetAttr(d.map, d.ctx, e.id, name, value), { coalesce, soft: { type: 'attr', id: e.id, name, value }, reload });
  }

  /** How many elements the canvas shows for the selected source element (x-for / v-for / cloned templates). */
  private selectedCopies(e: ElInfo): number {
    return this.selInfo && this.selInfo.id === e.id ? this.selInfo.copies : 1;
  }

  deleteSelected() {
    const e = this.needSel();
    if (!e) return;
    const rep = repeatInfo(this.doc!.map, e);
    const copies = this.selectedCopies(e);
    if (rep?.kind === 'template-root') {
      const many = /-for$/.test(rep.directive);
      const vue = rep.directive.startsWith('v-');
      return this.toast(`Not deleted: this <${e.tagLower}> is the pattern that <template ${rep.directive}> ${many ? `repeats${copies > 1 ? ` (${copies} copies on the page)` : ' for every entry of its list'}` : 'shows'}. ${vue ? 'Deleting it would remove every copy at once' : "Without it the page's script fails"}. To remove one entry, delete it from the list in the script (code view); to remove them all, delete the <template>.`, 'warn');
    }
    if (!this.run((d) => opDelete(d.map, d.ctx, e.id))) return;
    if (rep || copies > 1) {
      this.toast(`This <${e.tagLower}> was ${rep ? `repeated by ${rep.directive}` : 'shown several times by a script'}: ${copies > 1 ? `all ${copies} copies are` : 'every copy is'} gone. Undo brings them back; to remove a single entry, delete it from the list in the script.`, 'warn');
    }
  }

  duplicateSelected() {
    const e = this.needSel();
    if (!e) return;
    const rep = repeatInfo(this.doc!.map, e);
    if (rep?.kind === 'template-root' && !rep.directive.startsWith('v-')) {
      return this.toast(`Not duplicated: <template ${rep.directive}> may hold only one element, a second one is never shown. To get another copy, add an entry to the list in the script (code view).`, 'warn');
    }
    if (rep) {
      return this.toast(`Not duplicated: this <${e.tagLower}> is repeated by ${rep.directive}, one copy per list entry. To get another copy, add an entry to the list in the script (code view).`, 'warn');
    }
    this.run((d) => opDuplicate(d.map, d.ctx, e.id));
  }

  reorderSelected(dir: -1 | 1) {
    const e = this.needSel();
    if (!e) return;
    this.run((d) => opReorder(d.map, d.ctx, e.id, dir));
  }

  moveElement(id: number, parentId: number, beforeId: number | null) {
    this.run((d) => opMove(d.map, d.ctx, id, parentId, beforeId));
  }

  startTextEdit() {
    const e = this.needSel();
    if (!e) return;
    this.host.post({ type: 'start-text-edit', id: e.id });
  }

  format(cmd: 'bold' | 'italic' | 'underline' | 'strike') {
    if (this.editingText) this.host.post({ type: 'exec', cmd });
    else {
      const e = this.needSel();
      if (!e) return;
      const cs = { bold: ['font-weight', '700', '400'], italic: ['font-style', 'italic', 'normal'], underline: ['text-decoration', 'underline', 'none'], strike: ['text-decoration', 'line-through', 'none'] }[cmd];
      void this.getComputed(['font-weight', 'font-style', 'text-decoration-line']).then((c) => {
        const cur = c?.[cmd === 'bold' ? 'font-weight' : cmd === 'italic' ? 'font-style' : 'text-decoration-line'] ?? '';
        const on = cmd === 'bold' ? parseInt(cur, 10) >= 600 || cur === 'bold' : cmd === 'italic' ? cur === 'italic' : cur.includes(cmd === 'underline' ? 'underline' : 'line-through');
        this.setStyle({ [cs[0]]: on ? cs[2] : cs[1] });
      });
    }
  }

  async getComputed(props: string[]): Promise<Record<string, string> | null> {
    const e = this.selectedEl;
    if (!e || this.mode !== 'edit' || !this.host.ready) return null;
    const r = await this.host.request<Extract<FromCanvas, { type: 'computed' }>>({ type: 'get-computed', id: e.id, props });
    return r?.props ?? null;
  }

  // ------------------------------------------------------------------- slides
  gotoSlide(i: number) {
    const slides = this.deck?.slides ?? [];
    if (!slides.length) return;
    if (this.live === 'paused') return this.toast('The page is paused: press Resume to use its own navigation, or Stop to switch slides here.', 'info');
    if (this.live !== 'off') return this.toast('The page is running live: use its own navigation, or press Stop to switch slides here.', 'info');
    const n = Math.min(Math.max(i, 0), slides.length - 1);
    this.slideIdx = n;
    this.host.post({ type: 'show-slide', index: n });
    this.emit('deck');
  }

  /**
   * PageDown / PageUp. With detected slides: the next / previous one. A deck whose slides only exist while its script runs
   * (drawn from data, React, Vue) has none to list: the deck's own arrow key is pressed instead and remembered, so a reload
   * returns to the same place.
   */
  stepSlide(dir: 1 | -1) {
    if (this.deck?.slides.length) return this.gotoSlide(this.slideIdx + dir);
    if (!this.doc || this.mode !== 'edit' || this.live !== 'off' || !this.host.ready) return;
    const key = dir > 0 ? 'ArrowRight' : 'ArrowLeft';
    const sid = this.stepSid++;
    this.host.post({ type: 'page-key', key, sid });
    this.recordStep({ key }, sid);
  }

  currentSlideEl(): ElInfo | null {
    const slides = this.deck?.slides ?? [];
    const id = slides[this.slideIdx];
    return id === undefined ? null : this.doc!.map.els[id] ?? null;
  }

  duplicateSlide(idx = this.slideIdx) {
    const id = this.deck?.slides[idx];
    if (id === undefined) return;
    this.run((d) => opDuplicate(d.map, d.ctx, id));
    this.slideIdx = idx + 1;
  }
  deleteSlide(idx = this.slideIdx) {
    const id = this.deck?.slides[idx];
    if (id === undefined) return;
    this.run((d) => opDelete(d.map, d.ctx, id));
    this.slideIdx = Math.max(0, idx - 1);
  }
  moveSlide(idx: number, dir: -1 | 1) {
    const id = this.deck?.slides[idx];
    if (id === undefined) return;
    if (this.run((d) => opReorder(d.map, d.ctx, id, dir))) this.slideIdx = idx + dir;
  }

  // ------------------------------------------------------------ add elements
  private insertParent(): { parent: number; before: number | null } | null {
    const doc = this.doc!;
    const slide = this.currentSlideEl();
    if (slide) return { parent: slide.id, before: null };
    const sel = this.selectedEl;
    if (sel && sel.parent >= 0 && !sel.implicit && sel.tagLower !== 'body') {
      // insert after the selection in its parent
      return { parent: sel.parent, before: null };
    }
    if (doc.map.bodyId >= 0) return { parent: doc.map.bodyId, before: null };
    return null;
  }

  addElement(kind: 'text' | 'rect' | 'image', imageDataUrl?: string, natural?: { w: number; h: number }) {
    const target = this.insertParent();
    if (!target) return this.toast('Nowhere to insert: the document has no body.', 'warn');
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    let html: string;
    if (kind === 'text') html = '<div style="position: absolute; left: 80px; top: 80px; width: 360px; font-size: 32px;">New text</div>';
    else if (kind === 'rect') html = '<div style="position: absolute; left: 120px; top: 120px; width: 240px; height: 140px; background-color: #4f46e5; border-radius: 8px;"></div>';
    else {
      const w = Math.min(natural?.w ?? 300, 480);
      html = `<img src="${esc(imageDataUrl ?? '')}" alt="" style="position: absolute; left: 100px; top: 100px; width: ${Math.round(w)}px;">`;
    }
    const ok = this.run((d) => opInsertHtml(d.map, d.ctx, target.parent, target.before, html, `Add ${kind}`));
    if (ok) this.toast(`Added ${kind}. Drag to position it${kind === 'text' ? ', double-click to edit' : ''}.`, 'ok');
  }

  async replaceImage(id: number) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    const file: File | null = await new Promise((resolve) => {
      input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
    if (!file) return;
    const url = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    this.replaceImageWith(id, url);
  }

  /** Write `url` as the picture of <img> `id`: into src and/or the lazy-load attribute the page uses; stale srcset variants go. */
  replaceImageWith(id: number, url: string): boolean {
    const el = this.doc?.map.els[id];
    const bound = this.doc ? resolveBoundImage(this.doc.map, id) : null;
    const ok = this.run((d) => opReplaceImage(d.map, d.ctx, id, url), { reload: true });
    if (ok && bound?.ok) {
      const p = bound.places[0];
      this.toast(`The picture is set by ${bound.attrs[0].name}="${bound.attrs[0].expr}", so the new image was written into the script ${p.key ? `value "${p.key}"` : 'expression'} (line ${p.line}).`, 'ok');
      return ok;
    }
    const pic = ok && el && el.parent >= 0 ? this.doc!.map.els[el.parent] : null;
    if (pic && pic.tagLower === 'picture' && pic.nodes.some((n) => n.kind === 'el' && this.doc!.map.els[n.id].tagLower === 'source')) {
      this.toast('This image sits in a <picture> with <source> alternatives, which browsers prefer over the image itself. If the old picture still shows, remove the <source> elements in the code view.', 'warn');
    }
    return ok;
  }
}
