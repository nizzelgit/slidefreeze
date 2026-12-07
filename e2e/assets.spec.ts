import { test, expect, type Page } from '@playwright/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { canvas, corpusBytes, diffWindow, elementById, expectWindowWithin, openCorpus, saveBytes, source, waitReady } from './helpers';
import { ASSET_DECK as DECK, ASSET_DECK_DIR as DECK_DIR, assetState, expectAllAssets, picWidth } from './asset-helpers';
import { AssetServer } from '../desktop/assetserver.cjs';

function folderFiles(): { path: string; b64: string }[] {
  const out: { path: string; b64: string }[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else out.push({ path: relative(DECK_DIR, p).split('\\').join('/'), b64: readFileSync(p).toString('base64') });
    }
  };
  walk(DECK_DIR);
  return out;
}

/** Copy the fixture folder into the origin-private file system and let showDirectoryPicker return it (headless Chromium cannot answer pickers). */
async function stubFolderPicker(page: Page, files = folderFiles(), name = 'assets-deck') {
  await page.evaluate(async ({ files, name }) => {
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry(name, { recursive: true }); } catch { /* first run */ }
    const top = await root.getDirectoryHandle(name, { create: true });
    for (const f of files) {
      const segs = f.path.split('/');
      let d = top;
      for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s, { create: true });
      const w = await (await d.getFileHandle(segs[segs.length - 1], { create: true })).createWritable();
      await w.write(Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)));
      await w.close();
    }
    (window as any).showDirectoryPicker = async () => top;
  }, { files, name });
}

test.describe('relative assets in the browser', () => {
  test('without a folder the canvas cannot show them and one notice says what to do', async ({ page }) => {
    await openCorpus(page, DECK);
    const notice = page.getByTestId('toast').filter({ hasText: 'Connect folder' });
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText('deck.html references 4 files');
    expect(await picWidth(page)).toBe(0);
    // re-rendering the same document does not repeat it
    await page.getByTestId('mode-preview').click();
    await page.getByTestId('mode-edit').click();
    await waitReady(page);
    await expect(notice).toHaveCount(1);
  });

  test('a document without relative references gets no notice', async ({ page }) => {
    await openCorpus(page, '23-absolute-layout-deck.html');
    await page.waitForTimeout(300);
    await expect(page.getByTestId('toast').filter({ hasText: 'Connect folder' })).toHaveCount(0);
  });

  test('Connect folder: images, linked/imported CSS, fonts, inline-CSS images and scripts load; the saved file is untouched', async ({ page }) => {
    await openCorpus(page, DECK);
    await stubFolderPicker(page);
    await page.getByTestId('connect-folder').click();
    await expect(page.getByTestId('connect-folder')).toHaveClass(/\bon\b/);
    await expect.poll(() => picWidth(page), { timeout: 15_000 }).toBe(40);
    await waitReady(page);
    expectAllAssets(await assetState(page));
    // absolute URLs are left alone
    expect(await canvas(page).locator('#cdn').getAttribute('src')).toBe('https://example.invalid/never.png');
    // preview shows the same
    await page.getByTestId('mode-preview').click();
    await expect.poll(() => picWidth(page), { timeout: 15_000 }).toBe(40);
    expect(await canvas(page).locator('#lead').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(12, 34, 56)');
    await page.getByTestId('mode-edit').click();
    await waitReady(page);
    // open -> save without edits: byte-identical (no data: URLs, no <base>)
    const orig = corpusBytes(DECK);
    expect((await saveBytes(page)).equals(orig)).toBe(true);
    // a text edit changes only that text
    const { el } = elementById(DECK, 'lead');
    await canvas(page).locator('#lead').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type(' Edited.');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('next to this document. Edited.</p>');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.inner.start, el.inner.end);
    const text = saved.toString('utf8');
    expect(text).not.toContain('data:');
    expect(text).not.toContain('<base');
    expect(text).not.toContain('wysiwyg');
    // the image is still shown after the reload the edit may have caused
    await waitReady(page);
    expect(await picWidth(page)).toBe(40);
  });

  test('a folder that lacks the files: one warning names a missing file', async ({ page }) => {
    await openCorpus(page, DECK);
    await stubFolderPicker(page, folderFiles().filter((f) => !f.path.startsWith('img/')), 'partial');
    await page.getByTestId('connect-folder').click();
    const warn = page.getByTestId('toast').filter({ hasText: 'not found in the connected folder' });
    await expect(warn).toHaveCount(1);
    await expect(warn).toContainText('img/');
    await waitReady(page);
    expect(await canvas(page).locator('#lead').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(12, 34, 56)');
  });
});

test.describe('desktop asset server + <base> (in Chromium, without Electron)', () => {
  const server = new AssetServer();
  test.beforeAll(async () => { await server.start(); });
  test.afterAll(async () => { await server.close(); });

  test('an opaque-origin canvas loads everything through the loopback server in edit and preview mode; nothing is saved', async ({ page }) => {
    const token = server.register(DECK_DIR);
    const base = server.urlFor(token, 'deck.html');
    await openCorpus(page, DECK);
    await page.evaluate((b) => {
      const ed = (window as any).__wysiwyg.editor;
      ed.assetSource = { prepare: () => ({ baseHref: b }) };
      return ed.renderNow();
    }, base);
    await waitReady(page);
    await expect.poll(() => picWidth(page), { timeout: 15_000 }).toBe(40);
    expectAllAssets(await assetState(page));
    expect(await canvas(page).locator('#pic').evaluate((i: HTMLImageElement) => i.currentSrc)).toBe(base.replace('deck.html', 'img/bild.png'));
    // the canvas is still an opaque origin
    expect(await canvas(page).locator('body').evaluate(() => String(self.origin))).toBe('null');
    await page.getByTestId('mode-preview').click();
    await expect.poll(() => picWidth(page), { timeout: 15_000 }).toBe(40);
    expect(await canvas(page).locator('#appjs-marker').count()).toBe(1);
    await page.getByTestId('mode-edit').click();
    await waitReady(page);
    expect((await saveBytes(page)).equals(corpusBytes(DECK))).toBe(true);
    server.revoke(token);
  });
});
