'use strict';
// Electron shell.
//  - The editor UI (dist/) is served from the privileged custom scheme wysiwyg://app. Its origin is the same on every
//    launch (unlike a random port), so localStorage (snap settings) persists, and no port can be taken by someone else.
//  - The opened document's folder is served read-only by a loopback HTTP server (desktop/assetserver.cjs) under an
//    unguessable per-document prefix; the canvas copy gets a <base href> pointing there (never saved).
//  - desktop/preload.cjs exposes a small validated bridge (window.wysiwygDesktop). No nodeIntegration, context isolation on,
//    renderer sandboxed. Saves name a document id handed out here, never a path.
//  - Single instance: a second launch (`Slidefreeze.exe other.html`) hands its file to the running window,
//    which first asks about unsaved changes through the page's own close dialog.
const { app, BrowserWindow, Menu, shell, protocol, ipcMain, dialog, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AssetServer, resolveInside, typeFor, checkOpenPath, pickFileArg } = require('./assetserver.cjs');

const SCHEME = 'wysiwyg';
const APP_HOST = 'app';
const APP_ORIGIN = `${SCHEME}://${APP_HOST}`;
const MAX_DOC = 256 * 1024 * 1024;
const HTML_FILTERS = [{ name: 'HTML documents', extensions: ['html', 'htm'] }, { name: 'All files', extensions: ['*'] }];
// packaged: dist/ next to this file; development (`npx electron desktop`): the repository's dist/
const DIST = [path.join(__dirname, 'dist'), path.join(__dirname, '..', 'dist')].find((d) => fs.existsSync(path.join(d, 'index.html'))) || path.join(__dirname, 'dist');

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true } }]);
// tests run with a throw-away profile (also gives them their own single-instance lock)
if (process.env.WYSIWYG_USER_DATA) app.setPath('userData', path.resolve(process.env.WYSIWYG_USER_DATA));

const startFile = pickFileArg(process.argv.slice(1), process.cwd());
if (!app.requestSingleInstanceLock({ file: startFile })) {
  app.quit();
} else {
  run();
}

function run() {
  const assets = new AssetServer();
  /** docId -> { path, wc, token } */
  const docs = new Map();
  /** webContents id -> { ready, queue: Promise, pending: string[] } */
  const windows = new Map();

  const fail = (msg) => ({ error: String(msg) });

  /** IPC only from the top frame of our own UI */
  function trusted(e) {
    const f = e.senderFrame;
    return !!f && !f.parent && typeof f.url === 'string' && f.url.startsWith(APP_ORIGIN + '/') && windows.has(e.sender.id);
  }

  function forgetDocs(wcId, keep) {
    for (const [id, d] of docs) {
      if (d.wc !== wcId || id === keep) continue;
      docs.delete(id);
      if (![...docs.values()].some((o) => o.token === d.token)) assets.revoke(d.token);
    }
  }

  function registerDoc(wc, file) {
    const token = assets.register(path.dirname(file));
    const docId = crypto.randomBytes(16).toString('hex');
    docs.set(docId, { path: file, wc: wc.id, token });
    const name = path.basename(file);
    return { docId, name, path: file, assetBase: assets.urlFor(token, name) };
  }

  async function openDocument(wc, file) {
    const p = checkOpenPath(file);
    if (!p) return fail(`Not an HTML file: ${String(file).slice(0, 300)}`);
    let st;
    try {
      st = await fs.promises.stat(p);
    } catch (e) {
      return fail(`Cannot open ${p}: ${e.code || e.message}`);
    }
    if (!st.isFile()) return fail(`Not a file: ${p}`);
    if (st.size > MAX_DOC) return fail(`${p} is too large to edit`);
    let bytes;
    try {
      bytes = await fs.promises.readFile(p);
    } catch (e) {
      return fail(`Cannot read ${p}: ${e.code || e.message}`);
    }
    // the window shows this document from now on: earlier documents' folders are no longer served
    forgetDocs(wc.id, null);
    const info = registerDoc(wc, p);
    return { ...info, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }

  const validBytes = (b) => b instanceof Uint8Array && b.byteLength <= MAX_DOC;
  const ownDoc = (e, docId) => {
    const d = typeof docId === 'string' ? docs.get(docId) : null;
    return d && d.wc === e.sender.id ? d : null;
  };

  ipcMain.handle('wysiwyg:open-dialog', async (e) => {
    if (!trusted(e)) return fail('refused');
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: HTML_FILTERS });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return openDocument(e.sender, r.filePaths[0]);
  });

  // a dropped file: the preload turned the File into its path (webUtils.getPathForFile)
  ipcMain.handle('wysiwyg:open-path', async (e, file) => {
    if (!trusted(e)) return fail('refused');
    return openDocument(e.sender, file);
  });

  ipcMain.handle('wysiwyg:save', async (e, docId, bytes) => {
    if (!trusted(e)) return fail('refused');
    const d = ownDoc(e, docId);
    if (!d) return fail('unknown document');
    if (!validBytes(bytes)) return fail('invalid data');
    try {
      await fs.promises.writeFile(d.path, bytes);
    } catch (err) {
      return fail(err.code || err.message);
    }
    return { name: path.basename(d.path), path: d.path };
  });

  ipcMain.handle('wysiwyg:save-as', async (e, docId, suggestedName, bytes) => {
    if (!trusted(e)) return fail('refused');
    if (!validBytes(bytes)) return fail('invalid data');
    const d = docId == null ? null : ownDoc(e, docId);
    const name = (typeof suggestedName === 'string' ? path.basename(suggestedName.replace(/[\\/]/g, '/')) : '').replace(/[\0<>:"|?*]/g, '').slice(0, 200) || 'document.html';
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showSaveDialog(win, { defaultPath: d ? path.join(path.dirname(d.path), name) : name, filters: HTML_FILTERS });
    if (r.canceled || !r.filePath) return null;
    const target = path.resolve(r.filePath);
    try {
      await fs.promises.writeFile(target, bytes);
    } catch (err) {
      return fail(err.code || err.message);
    }
    // the previous document id stays valid until the window opens another document (its canvas may still use it)
    return registerDoc(e.sender, target);
  });

  ipcMain.on('wysiwyg:ready', (e) => {
    if (!trusted(e)) return;
    const st = windows.get(e.sender.id);
    st.ready = true;
    const pending = st.pending.splice(0);
    const win = BrowserWindow.fromWebContents(e.sender);
    for (const f of pending) openExternal(win, f);
  });

  /** Open a file from the command line / a second launch, asking about unsaved changes first (same dialog as on close). */
  function openExternal(win, file) {
    if (!win || win.isDestroyed()) return;
    const st = windows.get(win.webContents.id);
    if (!st) return;
    if (!st.ready) {
      st.pending.push(file);
      return;
    }
    st.queue = st.queue.then(async () => {
      if (win.isDestroyed()) return;
      const answer = await askToLeave(win);
      if (answer === 'cancel' || win.isDestroyed()) return;
      const r = await openDocument(win.webContents, file);
      if (!win.isDestroyed()) win.webContents.send('wysiwyg:open-file', r);
    }).catch(() => {});
  }

  function askToLeave(win) {
    return win.webContents
      .executeJavaScript('window.__wysiwyg && window.__wysiwyg.requestClose ? window.__wysiwyg.requestClose() : "close"')
      .catch(() => 'close');
  }

  function createWindow() {
    const win = new BrowserWindow({
      width: 1500,
      height: 920,
      title: 'Slidefreeze',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
      },
    });
    const wcId = win.webContents.id;
    windows.set(wcId, { ready: false, queue: Promise.resolve(), pending: [] });
    win.setMenuBarVisibility(false);
    // links the document opens in a new window (Preview mode) go to the system browser, web URLs only
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^(https?:|mailto:)/i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    // the UI never navigates away from itself (a dropped file is opened by the page, not navigated to)
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(APP_ORIGIN + '/')) e.preventDefault();
    });
    win.webContents.on('will-attach-webview', (e) => e.preventDefault());
    // The page decides what happens with unsaved changes (save / save as new / discard / cancel); a pending
    // beforeunload prompt must never keep the window alive.
    win.webContents.on('will-prevent-unload', (e) => e.preventDefault());
    let asking = false;
    let leave = false;
    win.on('close', (e) => {
      if (leave) return;
      e.preventDefault();
      if (asking) return;
      asking = true;
      askToLeave(win).then((answer) => {
        asking = false;
        if (answer === 'cancel' || win.isDestroyed()) return;
        leave = true;
        win.close();
      });
    });
    win.on('closed', () => {
      forgetDocs(wcId, null);
      windows.delete(wcId);
    });
    void win.loadURL(`${APP_ORIGIN}/index.html`);
    return win;
  }

  app.on('second-instance', (_e, argv, cwd, extra) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const file = (extra && typeof extra.file === 'string' && checkOpenPath(extra.file)) || pickFileArg(Array.isArray(argv) ? argv.slice(1) : [], cwd);
    if (file) openExternal(win, file);
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // the editor UI from dist/ (read-only, no directory listings, nothing outside dist/)
    protocol.handle(SCHEME, async (req) => {
      let u;
      try {
        u = new URL(req.url);
      } catch {
        return new Response('bad request', { status: 400 });
      }
      if (u.host !== APP_HOST || (req.method !== 'GET' && req.method !== 'HEAD')) return new Response('not found', { status: 404 });
      const rel = u.pathname.replace(/^\/+/, '') || 'index.html';
      const file = resolveInside(DIST, rel);
      const type = file && typeFor(file);
      if (!file || !type) return new Response('not found', { status: 404 });
      try {
        const data = await fs.promises.readFile(file);
        return new Response(data, { status: 200, headers: { 'content-type': type[0], 'x-content-type-options': 'nosniff' } });
      } catch {
        return new Response('not found', { status: 404 });
      }
    });
    // nothing the edited document might ask for (camera, location, notifications ...) except fullscreen and copying
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen' || permission === 'clipboard-sanitized-write'));
    await assets.start();
    const win = createWindow();
    if (startFile) openExternal(win, startFile);
  });

  app.on('window-all-closed', () => {
    void assets.close();
    app.quit();
  });
}
