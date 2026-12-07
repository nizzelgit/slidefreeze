/**
 * Smoke test of the Electron shell (desktop/main.cjs + preload.cjs + assetserver.cjs) with Playwright's _electron.
 * Needs an Electron binary: set ELECTRON_EXE (e.g. an unpacked electron-v45 zip), or install the `electron` package.
 * Without one the tests are skipped. Uses dist/ (the e2e web server builds it first) and a throw-away profile.
 */
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canvas, diffWindow, elementById, expectWindowWithin } from './helpers';
import { ASSET_DECK, ASSET_DECK_DIR, assetState, expectAllAssets, picWidth } from './asset-helpers';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const DESKTOP = join(ROOT, 'desktop');

function electronExe(): string {
  if (process.env.ELECTRON_EXE) return process.env.ELECTRON_EXE;
  try {
    return createRequire(import.meta.url)('electron') as string;
  } catch {
    return '';
  }
}
const EXE = electronExe();

test.skip(!EXE || !existsSync(EXE), 'no Electron binary: set ELECTRON_EXE or install the electron package');
test.skip(!existsSync(join(ROOT, 'dist', 'index.html')), 'dist/ missing: run npm run build');
test.describe.configure({ mode: 'serial' });

let work = '';
let userData = '';
test.beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'wysiwyg-desktop-'));
  userData = join(work, 'profile');
  cpSync(ASSET_DECK_DIR, join(work, 'deck'), { recursive: true });
});
test.afterEach(() => {
  try { rmSync(work, { recursive: true, force: true }); } catch { /* Electron may still hold the profile briefly */ }
});

async function launch(file?: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({ executablePath: EXE, args: file ? [DESKTOP, file] : [DESKTOP], env: { ...process.env, WYSIWYG_USER_DATA: userData }, timeout: 60_000 });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!(window as any).__wysiwyg, null, { timeout: 30_000 });
  return { app, win };
}

async function waitDoc(win: Page, name: string) {
  await win.waitForFunction((n) => { const e = (window as any).__wysiwyg?.editor; return e && e.fileName === n && e.canvasReady === true; }, name, { timeout: 30_000 });
}

/** a second launch with a file: must hand it to the running window and exit */
function secondLaunch(file: string): Promise<number | null> {
  return new Promise((res) => {
    const p = spawn(EXE, [DESKTOP, file], { env: { ...process.env, WYSIWYG_USER_DATA: userData }, stdio: 'ignore' });
    p.on('exit', (code) => res(code));
  });
}

async function closeApp(app: ElectronApplication) {
  const done = new Promise<void>((r) => app.once('close', () => r()));
  await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
  await done;
}

test('opens a deck from the command line with its relative assets, saves in place and as a new file, keeps the document sandboxed', async () => {
  const deck = join(work, 'deck', 'deck.html');
  const orig = readFileSync(deck);
  const { app, win } = await launch(deck);
  try {
    await waitDoc(win, 'deck.html');
    expect(new URL(win.url()).protocol).toBe('wysiwyg:');
    expect(await win.evaluate(() => location.origin)).toBe('wysiwyg://app');
    await expect.poll(() => picWidth(win), { timeout: 15_000 }).toBe(40);
    expectAllAssets(await assetState(win));
    expect(await canvas(win).locator('#pic').evaluate((i: HTMLImageElement) => i.currentSrc)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/d\/[0-9a-f]{32}\/img\/bild\.png$/);
    // the edited document gets nothing of the shell
    const iso = await canvas(win).locator('body').evaluate(() => {
      let parentReachable = true;
      try { void (parent as any).wysiwygDesktop; void parent.document; } catch { parentReachable = false; }
      return { origin: String(self.origin), bridge: typeof (window as any).wysiwygDesktop, req: typeof (window as any).require, proc: typeof (window as any).process, parentReachable };
    });
    expect(iso).toEqual({ origin: 'null', bridge: 'undefined', req: 'undefined', proc: 'undefined', parentReachable: false });
    expect(await win.locator('iframe.canvas-frame').getAttribute('sandbox')).toBe('allow-scripts');
    expect(await win.evaluate(() => typeof (window as any).require + typeof (window as any).process)).toBe('undefinedundefined');
    await expect(win.getByTestId('connect-folder')).toBeHidden();
    // preview shows the same page
    await win.getByTestId('mode-preview').click();
    await expect.poll(() => picWidth(win), { timeout: 15_000 }).toBe(40);
    await win.getByTestId('mode-edit').click();
    await waitDoc(win, 'deck.html');

    // edit a text and save in place: only that text changes on disk, no <base>
    const { el } = elementById(ASSET_DECK, 'lead');
    await canvas(win).locator('#lead').dblclick();
    await win.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await win.keyboard.press('End');
    await win.keyboard.type(' Edited.');
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => (window as any).__wysiwyg.isDirty() === true);
    await win.getByTestId('save').click();
    await win.waitForFunction(() => (window as any).__wysiwyg.isDirty() === false);
    const saved = readFileSync(deck);
    expectWindowWithin(diffWindow(orig, saved), el.inner.start, el.inner.end);
    expect(saved.toString()).toContain('next to this document. Edited.</p>');
    expect(saved.toString()).not.toContain('<base');
    expect(saved.toString()).not.toContain('wysiwyg');

    // Save as (native dialog answered in the main process)
    const copy = join(work, 'deck', 'copy.html');
    await app.evaluate(({ dialog }, p) => { (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: p }); }, copy);
    await win.getByTestId('save-as').click();
    await expect.poll(() => existsSync(copy)).toBe(true);
    expect(readFileSync(copy).equals(saved)).toBe(true);
    await win.waitForFunction(() => (window as any).__wysiwyg.editor.fileName === 'copy.html');

    // a second launch hands its file over; unsaved changes are asked about first (Cancel keeps the document)
    await canvas(win).locator('#title').dblclick();
    await win.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await win.keyboard.press('End');
    await win.keyboard.type('!');
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => (window as any).__wysiwyg.isDirty() === true);
    const other = join(work, 'deck', 'other.html');
    cpSync(deck, other);
    expect(await secondLaunch(other)).toBe(0);
    await expect(win.getByTestId('close-dialog')).toBeVisible();
    await win.getByTestId('close-cancel').click();
    expect(await win.evaluate(() => (window as any).__wysiwyg.editor.fileName)).toBe('copy.html');
    expect(await secondLaunch(other)).toBe(0);
    await win.getByTestId('close-discard').click();
    await waitDoc(win, 'other.html');
    await expect.poll(() => picWidth(win), { timeout: 15_000 }).toBe(40);

    // a dropped file is opened from its real path (webUtils.getPathForFile in the preload)
    // (a File with a real path, picked through a scratch input, then dropped onto the window)
    await win.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = 'drop-src'; i.hidden = true; document.body.append(i); });
    await win.setInputFiles('#drop-src', deck);
    await win.evaluate(() => {
      const f = (document.querySelector('#drop-src') as HTMLInputElement).files![0];
      const dt = new DataTransfer();
      dt.items.add(f);
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, cancelable: true }));
    });
    await win.waitForFunction((p) => (window as any).__wysiwyg.editor.handle?.path === p, deck);
    await expect.poll(() => picWidth(win), { timeout: 15_000 }).toBe(40);
  } finally {
    await closeApp(app);
  }
});

test('settings persist across launches (stable origin) and closing with unsaved changes asks first', async () => {
  const deck = join(work, 'deck', 'deck.html');
  let { app, win } = await launch();
  try {
    expect(await win.evaluate(() => (window as any).__wysiwyg.editor.snap.grid)).toBe(true);
    await win.getByTestId('snap-grid').click();
    expect(await win.evaluate(() => (window as any).__wysiwyg.editor.snap.grid)).toBe(false);
  } finally {
    await closeApp(app);
  }
  ({ app, win } = await launch(deck));
  try {
    expect(await win.evaluate(() => (window as any).__wysiwyg.editor.snap.grid)).toBe(false);
    await waitDoc(win, 'deck.html');
    await canvas(win).locator('#title').dblclick();
    await win.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await win.keyboard.press('End');
    await win.keyboard.type('?');
    await win.keyboard.press('Escape');
    await win.waitForFunction(() => (window as any).__wysiwyg.isDirty() === true);
    const closed = new Promise<void>((r) => app.once('close', () => r()));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect(win.getByTestId('close-dialog')).toBeVisible();
    await win.getByTestId('close-discard').click();
    await closed;
    expect(readFileSync(deck).toString()).not.toContain('Relative assets?');
  } catch (e) {
    await closeApp(app);
    throw e;
  }
});
