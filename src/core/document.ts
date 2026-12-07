import { decodeBytes, encodeText, type Eol, type FileEncoding } from './codec';
import { EditError } from './errors';
import { applyPatches, fingerprint, invertPatches, type Patch } from './patch';
import { makeCtx, type EditCtx, type OpResult } from './ops';
import { parseSource, type SourceMap } from './sourcemap';

export interface Step {
  forward: Patch[];
  inverse: Patch[];
}

export interface HistoryEntry {
  label: string;
  steps: Step[];
  beforeFp: string;
  afterFp: string;
  coalesceKey?: string;
  time: number;
}

export interface ApplyResult {
  /** patches that were applied, relative to the previous text (in forward order) */
  patches: Patch[];
  noop: boolean;
}

export class EditorDocument {
  private _text: string;
  private _map: SourceMap | null = null;
  undoStack: HistoryEntry[] = [];
  redoStack: HistoryEntry[] = [];
  private savedFp: string;
  warnings: string[] = [];

  constructor(text: string, public enc: FileEncoding, public eol: Eol, public name = 'untitled.html') {
    this._text = text;
    this.savedFp = fingerprint(text);
  }

  static fromBytes(bytes: Uint8Array, name = 'untitled.html'): EditorDocument {
    const d = decodeBytes(bytes);
    const doc = new EditorDocument(d.text, d.enc, d.eol, name);
    doc.warnings = d.warnings;
    return doc;
  }

  get text(): string {
    return this._text;
  }

  get map(): SourceMap {
    if (!this._map) this._map = parseSource(this._text);
    return this._map;
  }

  get ctx(): EditCtx {
    return makeCtx(this.map, this.enc, this.eol);
  }

  get dirty(): boolean {
    return fingerprint(this._text) !== this.savedFp;
  }

  markSaved() {
    this.savedFp = fingerprint(this._text);
  }

  /** The exact bytes to write. Never re-serialises a DOM. */
  toBytes(): Uint8Array {
    return encodeText(this._text, this.enc);
  }

  private commitText(newText: string) {
    this._text = newText;
    this._map = null;
  }

  /** Apply an op result. Throws EditError (document unchanged) if verification fails. */
  apply(res: OpResult, opts: { coalesceKey?: string; skipVerify?: boolean } = {}): ApplyResult {
    if (!res.patches.length) return { patches: [], noop: true };
    const old = this._text;
    const next = applyPatches(old, res.patches);
    if (next === old) return { patches: [], noop: true };
    if (res.verify && !opts.skipVerify) {
      const nm = parseSource(next);
      const msg = res.verify(nm);
      if (msg) throw new EditError('verify-failed', `Edit rejected, the document was not changed: ${msg}`);
      this._map = nm;
    } else this._map = null;
    const inverse = invertPatches(old, res.patches);
    const beforeFp = fingerprint(old);
    const afterFp = fingerprint(next);
    this._text = next;
    const step: Step = { forward: res.patches, inverse };
    const top = this.undoStack[this.undoStack.length - 1];
    const now = Date.now();
    if (opts.coalesceKey && top && top.coalesceKey === opts.coalesceKey && top.afterFp === beforeFp && now - top.time < 1500) {
      top.steps.push(step);
      top.afterFp = afterFp;
      top.time = now;
    } else {
      this.undoStack.push({ label: res.label, steps: [step], beforeFp, afterFp, coalesceKey: opts.coalesceKey, time: now });
    }
    if (this.undoStack.length > 1000) this.undoStack.shift();
    this.redoStack = [];
    return { patches: res.patches, noop: false };
  }

  /** Raw patch (code view). No verification. */
  applyRaw(patches: Patch[], label: string, coalesceKey?: string): ApplyResult {
    return this.apply({ patches, label }, { coalesceKey, skipVerify: true });
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Returns the patch lists applied (in order) so callers can map selections, or null. */
  undo(): Patch[][] | null {
    const e = this.undoStack[this.undoStack.length - 1];
    if (!e) return null;
    if (fingerprint(this._text) !== e.afterFp) {
      this.undoStack = [];
      this.redoStack = [];
      throw new EditError('verify-failed', 'History no longer matches the document (it was changed outside the editor); history cleared.');
    }
    const applied: Patch[][] = [];
    for (let i = e.steps.length - 1; i >= 0; i--) {
      this._text = applyPatches(this._text, e.steps[i].inverse);
      applied.push(e.steps[i].inverse);
    }
    this._map = null;
    this.undoStack.pop();
    this.redoStack.push(e);
    return applied;
  }

  redo(): Patch[][] | null {
    const e = this.redoStack[this.redoStack.length - 1];
    if (!e) return null;
    if (fingerprint(this._text) !== e.beforeFp) {
      this.undoStack = [];
      this.redoStack = [];
      throw new EditError('verify-failed', 'History no longer matches the document; history cleared.');
    }
    const applied: Patch[][] = [];
    for (const s of e.steps) {
      this._text = applyPatches(this._text, s.forward);
      applied.push(s.forward);
    }
    this._map = null;
    this.redoStack.pop();
    this.undoStack.push(e);
    return applied;
  }
}
