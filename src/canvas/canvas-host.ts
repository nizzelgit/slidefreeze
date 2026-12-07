import { buildEditSrcdoc, buildPreviewSrcdoc, type BootConfig, type PreviewAssets } from './inject';
import { parseFromCanvas, type FromCanvas } from '../core/protocol';
import type { SourceMap } from '../core/sourcemap';

export interface LoadOptions {
  mode: 'edit' | 'preview';
  neutralize: boolean;
  live: boolean;
  slides: number[];
  deckMode: 'auto' | 'single' | 'all';
  restore: BootConfig['restore'];
  /** preview-only resolution of relative asset URLs (`<base>` / data: URLs); never saved */
  assets?: PreviewAssets | null;
}

function randomToken(): string {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** shell events after which no drag in the canvas can still be running (see CanvasHost.onShellRelease) */
const RELEASE_EVENTS = ['pointerup', 'mouseup', 'pointerover'] as const;

/**
 * Owns the sandboxed iframe. Security model:
 *  - sandbox="allow-scripts" WITHOUT allow-same-origin: the document gets an opaque origin and can
 *    never touch the shell DOM, storage or cookies.
 *  - The injected script announces itself with a per-load random token; we only answer if
 *    event.source is OUR iframe window and the token matches, then hand over a MessageChannel port.
 *  - Every message that arrives on the port is validated against a strict schema (parseFromCanvas).
 */
export class CanvasHost {
  private iframe: HTMLIFrameElement | null = null;
  private port: MessagePort | null = null;
  private token = '';
  private reqId = 1;
  private waiters = new Map<number, (m: FromCanvas) => void>();
  private loadSeq = 0;
  ready = false;
  mode: 'edit' | 'preview' = 'edit';
  onMessage: (m: FromCanvas) => void = () => {};
  onLoaded: () => void = () => {};

  constructor(private container: HTMLElement) {
    window.addEventListener('message', this.onWindowMessage);
    for (const t of RELEASE_EVENTS) window.addEventListener(t, this.onShellRelease, true);
  }

  dispose() {
    window.removeEventListener('message', this.onWindowMessage);
    for (const t of RELEASE_EVENTS) window.removeEventListener(t, this.onShellRelease, true);
    this.teardown();
  }

  /**
   * A move/resize that started in the canvas can be released outside the frame without the frame ever seeing the
   * pointerup (it then keeps dragging and writes nothing). When the shell sees the button go up, or the pointer arrives
   * over the shell with no button pressed, the canvas is told to end a drag that is still running; it commits what its
   * preview shows, like a normal release, and ignores the message when no drag runs.
   */
  private onShellRelease = (e: Event) => {
    if (this.mode !== 'edit' || !this.port) return;
    if (e.type === 'pointerover' && (e as PointerEvent).buttons !== 0) return;
    this.port.postMessage({ type: 'end-drag' });
  };

  private teardown() {
    this.port?.close();
    this.port = null;
    this.iframe?.remove();
    this.iframe = null;
    this.ready = false;
    for (const w of this.waiters.values()) w({ type: 'ack', reqId: -1 });
    this.waiters.clear();
  }

  get frame(): HTMLIFrameElement | null {
    return this.iframe;
  }

  load(map: SourceMap, opts: LoadOptions) {
    this.teardown();
    this.mode = opts.mode;
    const seq = ++this.loadSeq;
    const iframe = document.createElement('iframe');
    iframe.className = 'canvas-frame';
    iframe.title = 'Document canvas';
    iframe.setAttribute('data-testid', 'canvas-frame');
    iframe.setAttribute('sandbox', opts.mode === 'edit' ? 'allow-scripts' : 'allow-scripts allow-forms allow-popups');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    this.token = randomToken();
    if (opts.mode === 'edit') {
      const boot: BootConfig = { token: this.token, neutralize: opts.neutralize && !opts.live, live: opts.live, slides: opts.slides, deckMode: opts.deckMode, restore: opts.restore };
      iframe.srcdoc = buildEditSrcdoc(map, boot, opts.assets);
    } else {
      iframe.srcdoc = buildPreviewSrcdoc(map, opts.assets);
      this.ready = true;
    }
    iframe.addEventListener('load', () => {
      if (seq !== this.loadSeq) return;
      // a running page (Preview, Play) is driven with the keyboard: give it the focus unless the user is typing in the shell
      if (opts.mode === 'preview' || opts.live) this.focusFrame();
      this.onLoaded();
    });
    iframe.addEventListener('pointerenter', () => {
      if (this.mode === 'preview') this.focusFrame();
    });
    this.container.appendChild(iframe);
    this.iframe = iframe;
    // (also before the page has loaded all its files, which can take seconds: its keys work from the start)
    if (opts.mode === 'preview' || opts.live) this.focusFrame();
  }

  /** Keyboard focus for the page, but never taken away from a field of the shell. */
  private focusFrame() {
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && (/^(input|textarea|select)$/i.test(a.tagName) || a.isContentEditable)) return;
    try { this.iframe?.focus(); } catch { /* ignore */ }
  }

  private onWindowMessage = (e: MessageEvent) => {
    if (!this.iframe || e.source !== this.iframe.contentWindow) return; // source check
    const d = e.data as { type?: unknown; token?: unknown } | null;
    if (!d || typeof d !== 'object' || d.type !== 'hello' || d.token !== this.token || this.port) return;
    const ch = new MessageChannel();
    const port = ch.port1;
    port.onmessage = (ev) => {
      if (this.port !== port) return;
      const msg = parseFromCanvas(ev.data);
      if (!msg) return; // unknown / malformed -> dropped
      if (msg.type === 'ready') this.ready = true;
      if ('reqId' in msg) {
        const w = this.waiters.get(msg.reqId);
        if (w) {
          this.waiters.delete(msg.reqId);
          w(msg);
          return;
        }
      }
      this.onMessage(msg);
    };
    this.port = port;
    // targetOrigin '*' is required for an opaque-origin (sandboxed) frame; the token + source check authenticate it
    this.iframe.contentWindow!.postMessage({ type: 'init', token: this.token }, '*', [ch.port2]);
  };

  post(msg: Record<string, unknown>) {
    this.port?.postMessage(msg);
  }

  request<T extends FromCanvas>(msg: Record<string, unknown>, timeoutMs = 400): Promise<T | null> {
    return new Promise((resolve) => {
      if (!this.port) return resolve(null);
      const reqId = this.reqId++;
      const t = setTimeout(() => {
        this.waiters.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.waiters.set(reqId, (m) => {
        clearTimeout(t);
        resolve(m.type === 'ack' && (m as { reqId: number }).reqId === -1 ? null : (m as T));
      });
      this.port.postMessage({ ...msg, reqId });
    });
  }
}
