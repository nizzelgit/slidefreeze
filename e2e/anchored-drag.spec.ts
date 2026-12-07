import { expect, test, type Frame, type Page } from '@playwright/test';
import { canvas, corpusBytes, diffWindow, elementById, expectWindowWithin, openCorpus, source } from './helpers';

// Move/resize of elements a STYLESHEET anchors with right/bottom, and drags whose release the canvas never sees.
// Offline fixtures: corpus/48-anchored-insets.html, corpus/48-edge-box.html (found on swiper-product, scroll-snap-story
// and reveal-quarterly in corpus/ai-decks).

const INSETS = '48-anchored-insets.html';
const EDGE = '48-edge-box.html';

async function noSnap(page: Page, grid = false, size = 8) {
  await page.addInitScript((p) => localStorage.setItem('wysiwyg.snap', JSON.stringify(p)), { grid, size, objects: false });
}
function frameOf(page: Page): Frame {
  return page.frames().find((f) => f !== page.mainFrame())!;
}
async function rectOf(page: Page, id: string) {
  return frameOf(page).evaluate((i) => {
    const e = document.getElementById(i)!;
    const r = e.getBoundingClientRect();
    return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), style: e.getAttribute('style') };
  }, id);
}
const undoCount = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.doc.undoStack.length as number);

async function dragBy(page: Page, x: number, y: number, dx: number, dy: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

test.describe('stylesheet-anchored right/bottom', () => {
  test('moving a bottom-anchored box writes left/bottom and keeps its height; undo is byte-exact', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, INSETS);
    const orig = corpusBytes(INSETS);
    const { el } = elementById(INSETS, 'badge');
    const r0 = await rectOf(page, 'badge');
    const badge = canvas(page).locator('#badge');
    await badge.click({ position: { x: 4, y: 4 } });
    const b = (await badge.boundingBox())!;
    await dragBy(page, b.x + 4, b.y + 4, 30, -20);
    await expect.poll(() => source(page)).toContain('id="badge" style="left: 70px; bottom: 56px;"');
    const r1 = await rectOf(page, 'badge');
    expect(r1.h).toBe(r0.h);
    expect(r1.w).toBe(r0.w);
    expect(r1.l - r0.l).toBe(30);
    expect(r1.b - r0.b).toBe(-20);
    const now = Buffer.from(await page.evaluate(() => (window as any).__wysiwyg.getBytes()));
    expectWindowWithin(diffWindow(orig, now), el.startTag.start, el.startTag.end);
    await page.getByTestId('undo').click();
    await expect.poll(async () => Buffer.from(await page.evaluate(() => (window as any).__wysiwyg.getBytes())).equals(orig)).toBe(true);
  });

  test('moving a right-anchored box writes right/top and keeps its width', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, INSETS);
    const r0 = await rectOf(page, 'tag');
    const tag = canvas(page).locator('#tag');
    await tag.click({ position: { x: 3, y: 3 } });
    const b = (await tag.boundingBox())!;
    await dragBy(page, b.x + 3, b.y + 3, -25, 15);
    await expect.poll(() => source(page)).toContain('id="tag" style="right: 55px; top: 45px;"');
    const r1 = await rectOf(page, 'tag');
    expect(r1.w).toBe(r0.w);
    expect(r1.h).toBe(r0.h);
  });

  test('the south-east handle of a right/bottom-anchored box follows the mouse', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, INSETS);
    const r0 = await rectOf(page, 'corner');
    const c = canvas(page).locator('#corner');
    await c.click();
    const b = (await c.boundingBox())!;
    await dragBy(page, b.x + b.width, b.y + b.height, 30, 20);
    await expect.poll(() => source(page)).toContain('id="corner" style="width: 190px; height: 110px; right: 10px; bottom: 20px;"');
    const r1 = await rectOf(page, 'corner');
    // the dragged edges moved with the mouse, the opposite ones stayed
    expect([r1.l, r1.t, r1.r - r0.r, r1.b - r0.b]).toEqual([r0.l, r0.t, 30, 20]);
    await page.getByTestId('undo').click();
    await expect.poll(async () => Buffer.from(await page.evaluate(() => (window as any).__wysiwyg.getBytes())).equals(corpusBytes(INSETS))).toBe(true);
  });

  test('the north-west handle of a right/bottom-anchored box changes only the size', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, INSETS);
    const r0 = await rectOf(page, 'corner');
    const c = canvas(page).locator('#corner');
    await c.click();
    const b = (await c.boundingBox())!;
    await dragBy(page, b.x, b.y, -20, -10);
    await expect.poll(() => source(page)).toContain('id="corner" style="width: 180px; height: 100px;"');
    const r1 = await rectOf(page, 'corner');
    expect([r1.l - r0.l, r1.t - r0.t, r1.r, r1.b]).toEqual([-20, -10, r0.r, r0.b]);
  });

  test('with the grid on, the dragged right/bottom edge lands on the grid of the right/bottom insets', async ({ page }) => {
    await noSnap(page, true, 10);
    await openCorpus(page, INSETS);
    const c = canvas(page).locator('#corner');
    await c.click();
    const b = (await c.boundingBox())!;
    // right 40 - 23 = 17 -> 20 (width 180), bottom 40 - 14 = 26 -> 30 (height 100)
    await dragBy(page, b.x + b.width, b.y + b.height, 23, 14);
    await expect.poll(() => source(page)).toContain('id="corner" style="width: 180px; height: 100px; right: 20px; bottom: 30px;"');
  });
});

test.describe('a drag whose release the canvas never sees', () => {
  async function pressAndPull(page: Page) {
    const w = canvas(page).locator('#wide');
    await w.click();
    const b = (await w.boundingBox())!;
    const fb = (await page.locator('iframe.canvas-frame').boundingBox())!;
    // the box reaches nearly to the frame's right edge: the pointer ends up outside the frame
    expect(b.x + b.width + 40).toBeGreaterThan(fb.x + fb.width);
    await page.mouse.move(b.x + b.width, b.y + b.height);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width + 40, b.y + b.height + 20, { steps: 8 });
    // the preview already shows the new size
    await expect.poll(async () => (await rectOf(page, 'wide')).style ?? '').toContain('height: 80px');
    return b;
  }

  test('the shell seeing the release ends the drag and commits the preview (one undo step)', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, EDGE);
    const orig = corpusBytes(EDGE);
    await pressAndPull(page);
    expect(await undoCount(page)).toBe(0);
    // the pointerup lands in the shell (as in the desktop app), the canvas gets none
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 0 })));
    await expect.poll(() => source(page)).toMatch(/id="wide" style="width: [\d.]+px; height: 80px;"/);
    expect(await undoCount(page)).toBe(1);
    await page.mouse.up(); // the late real release changes nothing
    await page.waitForTimeout(200);
    expect(await undoCount(page)).toBe(1);
    await page.getByTestId('undo').click();
    await expect.poll(async () => Buffer.from(await page.evaluate(() => (window as any).__wysiwyg.getBytes())).equals(orig)).toBe(true);
    await expect.poll(async () => (await rectOf(page, 'wide')).style).toBeNull();
  });

  test('a pointer move without a pressed button ends the drag inside the canvas', async ({ page }) => {
    await noSnap(page);
    await openCorpus(page, EDGE);
    const b = await pressAndPull(page);
    await frameOf(page).evaluate(([x, y]) => {
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', buttons: 0, clientX: x, clientY: y }));
    }, [Math.round(b.width) - 20, 150]);
    await expect.poll(() => source(page)).toMatch(/id="wide" style="width: [\d.]+px; height: 80px;"/);
    expect(await undoCount(page)).toBe(1);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await undoCount(page)).toBe(1);
  });
});
