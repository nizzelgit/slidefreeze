/**
 * FileIO for the desktop app. The Electron preload (desktop/preload.cjs) exposes a small bridge as
 * `window.wysiwygDesktop`; the main process shows the native dialogs, reads and writes the files and
 * serves the document's folder to the canvas. The renderer never sees Node or arbitrary paths: a save
 * names a document id that the main process handed out, never a path.
 */
import type { FileIO, FileSystemFileHandleLike, OpenedFile, SaveResult } from './fileio';

export interface DesktopDocInfo {
  /** opaque id; the main process maps it to the file path */
  docId: string;
  name: string;
  /** full path, for display */
  path: string;
  /** absolute URL of the document on the local asset server; relative references resolve against it */
  assetBase: string;
}
export interface DesktopDoc extends DesktopDocInfo {
  bytes: Uint8Array;
}
type Failure = { error: string };

export interface DesktopBridge {
  readonly version: number;
  open(): Promise<DesktopDoc | null | Failure>;
  openDropped(file: File): Promise<DesktopDoc | null | Failure>;
  save(docId: string, bytes: Uint8Array): Promise<{ name: string; path: string } | Failure>;
  saveAs(docId: string | null, suggestedName: string, bytes: Uint8Array): Promise<DesktopDocInfo | null | Failure>;
  onOpenFile(cb: (d: DesktopDoc | Failure) => void): void;
  ready(): void;
}

/** The bridge, when running inside the desktop app. */
export function desktopBridge(): DesktopBridge | null {
  const b = (window as unknown as { wysiwygDesktop?: DesktopBridge }).wysiwygDesktop;
  return b && typeof b === 'object' && b.version === 1 ? b : null;
}

const isFailure = (v: unknown): v is Failure => !!v && typeof v === 'object' && typeof (v as Failure).error === 'string';

/** A document opened by the desktop shell: knows its id, path and asset URL. */
export class ElectronFileHandle implements FileSystemFileHandleLike {
  constructor(public readonly info: DesktopDocInfo, private bridge: DesktopBridge) {}
  get name() {
    return this.info.name;
  }
  get path() {
    return this.info.path;
  }
  get assetBase() {
    return this.info.assetBase;
  }
  async getFile(): Promise<File> {
    throw new Error('not supported in the desktop app');
  }
  async createWritable() {
    const parts: Uint8Array[] = [];
    const enc = new TextEncoder();
    return {
      write: async (data: BufferSource | Blob | string) => {
        if (typeof data === 'string') parts.push(enc.encode(data));
        else if (data instanceof Blob) parts.push(new Uint8Array(await data.arrayBuffer()));
        else parts.push(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      },
      close: async () => {
        const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) { all.set(p, o); o += p.length; }
        const r = await this.bridge.save(this.info.docId, all);
        if (isFailure(r)) throw new Error(r.error);
      },
    };
  }
}

export class ElectronFileIO implements FileIO {
  /** shown to the user when the main process refuses or fails */
  onError: (msg: string) => void = (m) => console.error(m);

  constructor(private bridge: DesktopBridge) {}

  private opened(r: DesktopDoc | null | Failure): OpenedFile | null {
    if (!r) return null;
    if (isFailure(r)) { this.onError(r.error); return null; }
    const { bytes, ...info } = r;
    return { name: info.name, bytes, handle: new ElectronFileHandle(info, this.bridge) };
  }

  async open(): Promise<OpenedFile | null> {
    return this.opened(await this.bridge.open());
  }

  async openDropped(file: File): Promise<OpenedFile | null> {
    return this.opened(await this.bridge.openDropped(file));
  }

  onExternalOpen(cb: (f: OpenedFile) => void) {
    this.bridge.onOpenFile((d) => {
      const f = this.opened(d);
      if (f) cb(f);
    });
    this.bridge.ready();
  }

  async save(name: string, bytes: Uint8Array, handle?: FileSystemFileHandleLike | null, forcePicker = false): Promise<SaveResult | null> {
    const h = handle instanceof ElectronFileHandle ? handle : null;
    if (h && !forcePicker) {
      const r = await this.bridge.save(h.info.docId, bytes);
      if (isFailure(r)) { this.onError(`Could not save ${h.name}: ${r.error}`); return null; }
      return { method: 'handle', name: r.name, handle: h };
    }
    const r = await this.bridge.saveAs(h ? h.info.docId : null, name, bytes);
    if (!r) return null;
    if (isFailure(r)) { this.onError(`Could not save: ${r.error}`); return null; }
    const nh = new ElectronFileHandle(r, this.bridge);
    return { method: 'picker', name: r.name, handle: nh };
  }
}
