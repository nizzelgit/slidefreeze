import { Editor, type Toast } from './editor';
import { LayerTree } from './layers';
import { PropertiesPanel } from './props';
import { SlidesPanel } from './slides';
import { CodeView } from './codeview';
import { WebFileIO, type FileIO } from '../platform/fileio';
import { clear, h } from './dom';
import { SAMPLE_DECK } from './sample';
import { ScriptValueDialog } from './scriptvalues';
import { MathDialog } from './math';
import { CloseGuard } from './closeguard';
import { desktopBridge, ElectronFileIO } from '../platform/electron';
import { DesktopAssets, FolderAssets } from '../platform/assets';

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const fileInput = $<HTMLInputElement>('#file-input');
// desktop app: native dialogs, real paths, the document's folder served to the canvas (desktop/preload.cjs)
const bridge = desktopBridge();
const io: FileIO = bridge ? new ElectronFileIO(bridge) : new WebFileIO(fileInput);
const ed = new Editor($('#canvas-wrap'), io);
// relative assets (images, CSS, fonts, scripts next to the document) for the canvas copy only
const folderAssets = new FolderAssets((msg, level) => ed.toast(msg, level));
ed.assetSource = bridge ? new DesktopAssets() : folderAssets;
if (io instanceof ElectronFileIO) {
  io.onError = (msg) => ed.toast(msg, 'error');
  io.onExternalOpen((f) => ed.openBytes(f.bytes, f.name, f.handle ?? null));
}
new LayerTree(ed, $('#layers'));
new PropertiesPanel(ed, $('#props'));
new SlidesPanel(ed, $('#slides'));
const code = new CodeView(ed, $('#code-wrap'));
const scriptValues = new ScriptValueDialog(ed);
new MathDialog(ed);
const closeGuard = new CloseGuard(ed);
// the desktop app runs inside Electron: it has no way to show the browser's own beforeunload prompt
const desktop = /Electron\//.test(navigator.userAgent);

// ----------------------------------------------------------------- toolbar
const btn = (a: string) => document.querySelector<HTMLButtonElement>(`[data-action="${a}"]`)!;
const actions: Record<string, () => void> = {
  open: () => void ed.openViaDialog(),
  save: () => void ed.save(),
  saveas: () => void ed.save(true),
  undo: () => void ed.undo(),
  redo: () => void ed.redo(),
  'mode-edit': () => ed.setMode('edit'),
  'mode-preview': () => ed.setMode('preview'),
  'live-toggle': () => void ed.toggleLive(),
  'live-stop': () => ed.stopLive(),
  interact: () => ed.setInteract(!ed.interact),
  'snap-grid': () => ed.setSnap({ grid: !ed.snap.grid }),
  'snap-objects': () => ed.setSnap({ objects: !ed.snap.objects }),
  'script-values': () => scriptValues.open(),
  'add-text': () => ed.addElement('text'),
  'add-rect': () => ed.addElement('rect'),
  'add-image': () => void pickImage(),
  bold: () => ed.format('bold'),
  italic: () => ed.format('italic'),
  underline: () => ed.format('underline'),
  'insert-math': () => ed.beginMathInsert(),
  'edit-text': () => ed.startTextEdit(),
  duplicate: () => ed.duplicateSelected(),
  delete: () => ed.deleteSelected(),
  forward: () => ed.reorderSelected(1),
  backward: () => ed.reorderSelected(-1),
  'view-canvas': () => setView('canvas'),
  'view-split': () => setView('split'),
  'view-code': () => setView('code'),
  sample: () => ed.openBytes(new TextEncoder().encode(SAMPLE_DECK), 'sample-deck.html'),
  'connect-folder': () => void connectFolder(),
};
document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((b) => {
  // keep focus where it is (important while editing text in the canvas)
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => actions[b.dataset.action!]?.());
});
$<HTMLSelectElement>('#grid-size').addEventListener('change', (e) => ed.setSnap({ size: Number((e.target as HTMLSelectElement).value) }));
$<HTMLInputElement>('#chk-neutralize').addEventListener('change', (e) => ed.setNeutralize((e.target as HTMLInputElement).checked));

async function pickImage() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  const file: File | null = await new Promise((resolve) => {
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
  if (!file) return;
  const url = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
  const dims = await new Promise<{ w: number; h: number }>((res) => { const im = new Image(); im.onload = () => res({ w: im.naturalWidth, h: im.naturalHeight }); im.onerror = () => res({ w: 300, h: 200 }); im.src = url; });
  ed.addElement('image', url, dims);
}

/** Browser only: let the canvas show the document's relative assets from a folder the user picks. */
async function connectFolder() {
  if (!(await folderAssets.connect())) return;
  const b = btn('connect-folder');
  b.classList.add('on');
  b.title = `Connected folder: ${folderAssets.folderName}. Pick another folder to change it.`;
  ed.toast(`Connected folder "${folderAssets.folderName}". Images, stylesheets, fonts and scripts written in the HTML/CSS are shown; files that scripts request while running are not.`, 'ok');
  if (ed.doc) void ed.renderNow();
}
// the desktop app serves the document's folder itself
if (bridge) btn('connect-folder').hidden = true;

function setView(v: 'canvas' | 'split' | 'code') {
  const ws = $('#workspace');
  ws.className = `view-${v}`;
  for (const k of ['canvas', 'split', 'code']) btn(`view-${k}`).classList.toggle('on', k === v);
  if (v !== 'canvas') setTimeout(() => code.measure(), 30);
}

// -------------------------------------------------------------- state mirror
function refreshToolbar() {
  const has = !!ed.doc;
  const sel = !!ed.selectedEl;
  btn('save').disabled = !has;
  btn('saveas').disabled = !has;
  btn('undo').disabled = !ed.doc?.canUndo;
  btn('redo').disabled = !ed.doc?.canRedo;
  for (const a of ['add-text', 'add-rect', 'add-image']) btn(a).disabled = !has || ed.mode !== 'edit';
  for (const a of ['edit-text', 'duplicate', 'delete', 'forward', 'backward']) btn(a).disabled = !sel || ed.mode !== 'edit';
  for (const a of ['bold', 'italic', 'underline']) btn(a).disabled = !sel && !ed.editingText;
  btn('insert-math').disabled = !ed.editingText;
  btn('mode-edit').classList.toggle('on', ed.mode === 'edit');
  btn('mode-preview').classList.toggle('on', ed.mode === 'preview');
  btn('mode-edit').disabled = !has;
  btn('mode-preview').disabled = !has;
  const liveBtn = btn('live-toggle');
  liveBtn.disabled = !has || ed.mode !== 'edit';
  liveBtn.textContent = ed.live === 'playing' ? '⏸ Pause' : ed.live === 'paused' ? '▶ Resume' : '▶ Play';
  liveBtn.classList.toggle('on', ed.live === 'playing');
  btn('live-stop').disabled = ed.live === 'off';
  btn('interact').disabled = !has || ed.mode !== 'edit';
  btn('script-values').disabled = !has;
  btn('interact').classList.toggle('on', ed.interact);
  btn('snap-grid').classList.toggle('on', ed.snap.grid);
  btn('snap-objects').classList.toggle('on', ed.snap.objects);
  const gridSel = $<HTMLSelectElement>('#grid-size');
  if (!Array.from(gridSel.options).some((o) => Number(o.value) === ed.snap.size)) gridSel.add(new Option(String(ed.snap.size), String(ed.snap.size)));
  gridSel.value = String(ed.snap.size);
  gridSel.disabled = !ed.snap.grid;
  $('#empty').style.display = has ? 'none' : 'grid';
}

function refreshStatus() {
  const bar = $('#status');
  clear(bar);
  const d = ed.doc;
  $('#filename').textContent = d ? `${ed.fileName}${d.dirty ? ' ●' : ''}` : 'no file';
  document.title = d ? `${d.dirty ? '● ' : ''}${ed.fileName} – Slidefreeze` : 'Slidefreeze';
  if (!d) return void bar.append(h('span', { text: 'Ready' }));
  const m = d.map;
  const eolName = d.eol === '\r\n' ? 'CRLF' : d.eol === '\r' ? 'CR' : 'LF';
  const ro = m.els.filter((e) => e.readOnly && !e.implicit).length;
  const items = [
    h('span', { 'data-testid': 'st-enc', text: `${d.enc.name.toUpperCase()}${d.enc.bom ? ' + BOM' : ''}` }),
    h('span', { 'data-testid': 'st-eol', text: eolName }),
    h('span', { text: `${m.els.filter((e) => !e.implicit).length} elements` }),
    m.issues.length ? h('span', { class: 'warn', title: m.issues.slice(0, 20).map((i) => i.code).join(', '), text: `${m.issues.length} parse issue(s)` }) : null,
    ro ? h('span', { class: 'warn', text: `${ro} read-only (ambiguous mapping)` }) : null,
    ed.live === 'playing' ? h('span', { class: 'ok', text: 'Playing live: Pause to edit' }) : ed.live === 'paused' ? h('span', { class: 'warn', text: 'Paused: edit now, Resume to continue' }) : null,
    ed.mode === 'edit' ? h('span', { 'data-testid': 'st-runtime', title: 'Elements created by scripts at runtime have no source and cannot be edited', text: `${ed.runtimeCount} script-generated (read-only)` }) : h('span', { class: 'ok', text: 'Preview: scripts run normally, editing disabled' }),
    h('span', { class: d.dirty ? 'warn' : 'ok', 'data-testid': 'st-dirty', text: d.dirty ? 'unsaved changes' : 'saved' }),
    d.canUndo ? h('span', { text: `undo: ${d.undoStack[d.undoStack.length - 1].label}` }) : null,
  ];
  bar.append(...(items.filter(Boolean) as HTMLElement[]));
}

for (const ev of ['doc', 'selection', 'history', 'status', 'editing', 'canvas'] as const) ed.on(ev, () => { refreshToolbar(); refreshStatus(); });
ed.on('toast', (t) => showToast(t as Toast));
refreshToolbar();
refreshStatus();

function showToast(t: Toast) {
  const el = h('div', { class: `toast ${t.level}`, role: 'status', 'data-testid': 'toast', text: t.msg });
  $('#toasts').append(el);
  setTimeout(() => el.remove(), t.level === 'error' || t.level === 'warn' ? 9000 : 4500);
  while ($('#toasts').children.length > 5) $('#toasts').firstElementChild!.remove();
}

// ------------------------------------------------------------------ file open
fileInput.addEventListener('change', async () => {
  const f = fileInput.files?.[0];
  if (!f) return;
  const o = await WebFileIO.fromFile(f);
  fileInput.value = '';
  ed.openBytes(o.bytes, o.name, null);
});
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('#app').classList.add('dragging'); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#app').classList.remove('dragging'); });
window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  dragDepth = 0;
  $('#app').classList.remove('dragging');
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault();
  if (!/\.html?$/i.test(f.name) && f.type !== 'text/html') return ed.toast('Only .html files can be opened.', 'warn');
  // desktop: open from the file's real path (save in place, assets next to it); otherwise just its bytes
  const o = (io.openDropped ? await io.openDropped(f) : null) ?? (await WebFileIO.fromFile(f));
  ed.openBytes(o.bytes, o.name, o.handle ?? null);
});
window.addEventListener('beforeunload', (e) => {
  if (!desktop && ed.doc?.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// ------------------------------------------------------------------ shortcuts
window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  const typing = t && (t.matches('input,textarea,select') || t.isContentEditable || t.closest('.cm-editor'));
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); void ed.save(e.shiftKey); return; }
  if (mod && k === 'o') { e.preventDefault(); void ed.openViaDialog(); return; }
  if (typing) return;
  if (mod && k === 'z') { e.preventDefault(); void (e.shiftKey ? ed.redo() : ed.undo()); }
  else if (mod && k === 'y') { e.preventDefault(); void ed.redo(); }
  else if (mod && k === 'd') { e.preventDefault(); ed.duplicateSelected(); }
  else if (k === 'delete' || k === 'backspace') { if (ed.selectedEl) { e.preventDefault(); ed.deleteSelected(); } }
  else if (k === 'enter') { if (ed.selectedEl) { e.preventDefault(); ed.startTextEdit(); } }
  else if (k === 'escape') ed.selectById(null, 'api');
  else if (k === 'pagedown') ed.stepSlide(1);
  else if (k === 'pageup') ed.stepSlide(-1);
});

// Test / debugging hook (read-only helpers; the shell is never reachable from the edited document).
(window as unknown as Record<string, unknown>).__wysiwyg = {
  editor: ed,
  codeView: code.view,
  getSource: () => ed.doc?.text ?? null,
  getBytes: () => (ed.doc ? Array.from(ed.doc.toBytes()) : null),
  isDirty: () => !!ed.doc?.dirty,
  /** called by the desktop shell when the window is closed */
  requestClose: () => closeGuard.request(),
};
