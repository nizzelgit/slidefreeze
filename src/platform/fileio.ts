/**
 * File access abstraction. The web implementation uses the File System Access API when
 * available and falls back to <input type=file> + download. An Electron build can provide
 * another implementation of FileIO without touching the editor core or shell.
 */
export interface OpenedFile {
  name: string;
  bytes: Uint8Array;
  handle?: FileSystemFileHandleLike | null;
}

export interface FileSystemFileHandleLike {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: BufferSource | Blob | string): Promise<void>; close(): Promise<void> }>;
  queryPermission?(d: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(d: { mode: 'readwrite' }): Promise<PermissionState>;
}

export interface SaveResult {
  method: 'handle' | 'picker' | 'download';
  name: string;
  handle?: FileSystemFileHandleLike | null;
}

export interface FileIO {
  open(): Promise<OpenedFile | null>;
  save(name: string, bytes: Uint8Array, handle?: FileSystemFileHandleLike | null, forcePicker?: boolean): Promise<SaveResult | null>;
  /** A file dropped onto the window. The desktop shell opens it from its real path; null = use its bytes only. */
  openDropped?(file: File): Promise<OpenedFile | null>;
  /** Files the shell asks to open (command line, a second launch). The shell has already asked about unsaved changes. */
  onExternalOpen?(cb: (f: OpenedFile) => void): void;
}

interface PickerWindow {
  showOpenFilePicker?: (o: unknown) => Promise<FileSystemFileHandleLike[]>;
  showSaveFilePicker?: (o: unknown) => Promise<FileSystemFileHandleLike>;
}

const HTML_TYPES = [{ description: 'HTML documents', accept: { 'text/html': ['.html', '.htm'] } }];

export class WebFileIO implements FileIO {
  /** `useFsa:false` forces the input/download fallback (used by e2e tests; headless browsers cannot answer pickers). */
  constructor(private input: HTMLInputElement, private useFsa = !new URLSearchParams(location.search).has('nofsa')) {}

  async open(): Promise<OpenedFile | null> {
    const w = (this.useFsa ? window : {}) as unknown as PickerWindow;
    if (w.showOpenFilePicker) {
      try {
        const [h] = await w.showOpenFilePicker({ types: HTML_TYPES, multiple: false });
        const f = await h.getFile();
        return { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: h };
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return null;
        // fall through to input
      }
    }
    return new Promise((resolve) => {
      const onChange = async () => {
        this.input.removeEventListener('change', onChange);
        const f = this.input.files?.[0];
        this.input.value = '';
        if (!f) return resolve(null);
        resolve(await WebFileIO.fromFile(f));
      };
      this.input.addEventListener('change', onChange);
      this.input.click();
    });
  }

  static async fromFile(f: File): Promise<OpenedFile> {
    return { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: null };
  }

  async save(name: string, bytes: Uint8Array, handle?: FileSystemFileHandleLike | null, forcePicker = false): Promise<SaveResult | null> {
    const w = (this.useFsa ? window : {}) as unknown as PickerWindow;
    let h = forcePicker ? null : handle ?? null;
    if (h) {
      try {
        if (h.queryPermission && (await h.queryPermission({ mode: 'readwrite' })) !== 'granted') {
          if (!h.requestPermission || (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('permission denied');
        }
        const ws = await h.createWritable();
        await ws.write(bytes as unknown as BufferSource);
        await ws.close();
        return { method: 'handle', name: h.name, handle: h };
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return null;
        h = null; // fall back to picker / download
      }
    }
    if (w.showSaveFilePicker) {
      try {
        const nh = await w.showSaveFilePicker({ suggestedName: name, types: HTML_TYPES });
        const ws = await nh.createWritable();
        await ws.write(bytes as unknown as BufferSource);
        await ws.close();
        return { method: 'picker', name: nh.name, handle: nh };
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return null;
      }
    }
    const blob = new Blob([bytes as unknown as BlobPart], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return { method: 'download', name };
  }
}
