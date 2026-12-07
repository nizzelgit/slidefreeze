import { test, expect, type Page } from '@playwright/test';
import { canvas, corpusBytes, openCorpus, saveBytes, selectInfo, source, waitReady } from './helpers';

// Real-world pages inside the sandboxed canvas: History/storage, scroll-driven pages on the frozen clock, elements a
// template framework repeats or wraps, attributes a script reads, edits the layout would ignore.
// Offline fixtures: corpus/46-compat-*.html (found by the end-to-end run over 20 generated decks).

const toasts = (page: Page) => page.locator('#toasts').innerText();
const renders = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.lastRenderToken as number);
const inCanvas = <T>(page: Page, fn: () => T) => canvas(page).locator('body').evaluate(fn);

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' || /script error/.test(m.text())) errors.push(m.text()); });
  return errors;
}

test.describe('History API and storage in the opaque-origin canvas', () => {
  const FILE = '46-compat-history.html';
  const DONE = 'init ok push=7 state=1 theme=dark visited=yes scripts=1';

  test('edit mode: a deck that writes the slide into the hash runs its init code to the end', async ({ page }) => {
    const errors = collectErrors(page);
    await openCorpus(page, FILE);
    // scripts=2 in edit mode: the page's own script plus the editor's
    await expect(canvas(page).locator('#out')).toHaveText(DONE.replace('scripts=1', 'scripts=2'));
    await expect(canvas(page).locator('#nav')).toHaveText('hash=#1 state=1');
    expect(errors.filter((e) => /replaceState|pushState|SecurityError|localStorage|sessionStorage/.test(e))).toEqual([]);
    // nothing of it is saved
    expect((await saveBytes(page)).equals(corpusBytes(FILE))).toBe(true);
  });

  test('preview: same behaviour, the document finds no extra script, navigation keeps working', async ({ page }) => {
    const errors = collectErrors(page);
    await openCorpus(page, FILE);
    await page.getByTestId('mode-preview').click();
    await expect(canvas(page).locator('#out')).toHaveText(DONE);
    await expect(canvas(page).locator('#nav')).toHaveText('hash=#1 state=1');
    await canvas(page).locator('body').click();
    await page.keyboard.press('ArrowRight');
    await expect(canvas(page).locator('#nav')).toHaveText('hash=#2 state=2');
    await expect(canvas(page).locator('#s2')).toHaveClass(/active/);
    expect(await inCanvas(page, () => document.querySelectorAll('[data-wysiwyg-ui],[data-wysiwyg-id]').length)).toBe(0);
    expect(errors.filter((e) => /replaceState|pushState|SecurityError|localStorage|sessionStorage/.test(e))).toEqual([]);
  });

  test('Play: the page navigates itself without History errors', async ({ page }) => {
    const errors = collectErrors(page);
    await openCorpus(page, FILE);
    await page.getByTestId('live-toggle').click();
    await waitReady(page);
    await expect(canvas(page).locator('#out')).toContainText('init ok');
    await canvas(page).locator('body').click();
    await page.keyboard.press('ArrowRight');
    await expect(canvas(page).locator('#nav')).toHaveText('hash=#2 state=2');
    expect(errors.filter((e) => /replaceState|pushState|SecurityError/.test(e))).toEqual([]);
  });
});

test.describe('scroll-driven pages on the frozen clock', () => {
  const FILE = '46-compat-scroll.html';
  const state = (page: Page) => inCanvas(page, () => ({
    shown: document.querySelectorAll('.reveal.shown').length,
    count: document.getElementById('count')!.textContent,
    ticks: document.getElementById('ticks')!.textContent,
    now: performance.now(),
    y: Math.round(window.scrollY),
  }));
  async function settled(page: Page) {
    await expect.poll(async () => { const a = await state(page); await page.waitForTimeout(250); const b = await state(page); return a.now === b.now; }, { timeout: 15_000 }).toBe(true);
  }

  test('scrolling the canvas lets throttled handlers and observer-started animations reach their end, then the page stands still', async ({ page }) => {
    await openCorpus(page, FILE);
    await settled(page);
    await page.waitForTimeout(1700); // the load fast-forward may idle at its horizon until its real-time budget (1.5 s) is used up
    const s0 = await state(page);
    expect(s0.shown).toBeLessThan(4);
    expect(s0.count).toBe('0');
    const box = (await page.locator('iframe.canvas-frame').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 500); await page.waitForTimeout(120); }
    // every heading that came into view is revealed (the trailing call of the throttle ran), the count-up finished
    await expect.poll(async () => (await state(page)).shown).toBe(4);
    await expect.poll(async () => (await state(page)).count).toBe('250');
    await settled(page);
    const s1 = await state(page);
    expect(s1.y).toBeGreaterThan(1500);
    // what was already waiting before the scroll (the interval) did not run on: the page is not "playing"
    expect(s1.ticks).toBe(s0.ticks);
    await page.waitForTimeout(600);
    expect(await state(page)).toEqual(s1);
  });

  test('a layer-tree selection that scrolls an element into view reveals it too', async ({ page }) => {
    await openCorpus(page, FILE);
    await settled(page);
    await page.locator('#layers .layer-row', { hasText: '#r4' }).first().click().catch(async () => {
      // collapsed tree: select through the editor instead
      await page.evaluate(() => { const ed = (window as any).__wysiwyg.editor; ed.selectById(ed.doc.map.els.find((e: any) => e.attrs.get('id')?.value === 'r4').id, 'tree'); });
    });
    await expect.poll(async () => inCanvas(page, () => document.getElementById('r4')!.classList.contains('shown'))).toBe(true);
  });

  test('ScrollTrigger-style animations follow the scroll position instead of being frozen at their end', async ({ page }) => {
    await openCorpus(page, '46-compat-scrolltrigger.html');
    const st = () => inCanvas(page, () => ({
      intro: document.getElementById('intro')!.style.opacity,
      track: document.getElementById('track')!.style.transform,
      asleep: (window as any).gsap.ticker.asleep as boolean,
      now: performance.now(),
    }));
    // timed tween: end state; scroll-linked tween: where the scroll position puts it (the start), ticker left awake
    await expect.poll(async () => (await st()).intro).toBe('1');
    await expect.poll(async () => { const a = await st(); await page.waitForTimeout(250); const b = await st(); return a.now === b.now; }, { timeout: 15_000 }).toBe(true);
    const s0 = await st();
    expect(s0.track === '' || s0.track === 'translateX(0px)').toBe(true);
    expect(s0.asleep).toBe(false);
    const box = (await page.locator('iframe.canvas-frame').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await inCanvas(page, () => window.scrollTo(0, 800 + 1050));
    await expect.poll(async () => (await st()).track).toBe('translateX(-800px)');
    await inCanvas(page, () => window.scrollTo(0, 800 + 2100));
    await expect.poll(async () => (await st()).track).toBe('translateX(-1600px)');
    // and back: the first panel can be brought into view again
    await inCanvas(page, () => window.scrollTo(0, 0));
    await expect.poll(async () => (await st()).track).toBe('translateX(0px)');
    expect((await st()).intro).toBe('1');
  });
});

test.describe('elements a template framework repeats or wraps', () => {
  const FILE = '46-compat-clones.html';

  test('a style edit on one x-for copy shows on every copy; delete and duplicate of the pattern are refused', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString();
    const cards = canvas(page).locator('#facts .card');
    await expect(cards).toHaveCount(3);
    await cards.nth(1).click({ position: { x: 30, y: 8 } }); // the card's padding, clear of the resize handles
    await expect.poll(async () => (await selectInfo(page))?.copies).toBe(3);
    await expect(page.getByTestId('repeat-note')).toContainText('x-for');
    await expect(page.getByTestId('repeat-note')).toContainText('3 copies');
    const r0 = await renders(page);
    const bg = page.locator('#props input[data-prop="background-color"]');
    await bg.fill('#fde68a');
    await bg.press('Enter');
    await expect.poll(() => cards.evaluateAll((l) => l.map((c) => getComputedStyle(c).backgroundColor))).toEqual(['rgb(253, 230, 138)', 'rgb(253, 230, 138)', 'rgb(253, 230, 138)']);
    expect(await renders(page)).toBe(r0);
    await expect.poll(() => source(page)).toContain('<div class="card" style="background-color: #fde68a;">');
    // the selection stays on the copy that was clicked
    expect(await inCanvas(page, () => { const s = document.querySelectorAll('#facts .card')[1].getBoundingClientRect(); return Math.round(s.left); }))
      .toBe(Math.round((await selectInfo(page)).rect.x));

    const before = await source(page);
    await cards.nth(1).press('Delete');
    await expect.poll(() => toasts(page)).toContain('Not deleted');
    expect(await source(page)).toBe(before);
    await page.getByTestId('duplicate').click().catch(() => page.evaluate(() => (window as any).__wysiwyg.editor.duplicateSelected()));
    await expect.poll(() => toasts(page)).toContain('Not duplicated');
    expect(await source(page)).toBe(before);
    await expect(cards).toHaveCount(3);
    expect(before.length).toBe(orig.length + ' style="background-color: #fde68a;"'.length);
  });

  test('v-for copies: style lands on all of them, duplicate is refused, delete says that every copy goes', async ({ page }) => {
    await openCorpus(page, FILE);
    const items = canvas(page).locator('#list li');
    await expect(items).toHaveCount(4);
    await items.nth(2).click();
    await expect.poll(async () => (await selectInfo(page))?.copies).toBe(4);
    await page.evaluate(() => (window as any).__wysiwyg.editor.setStyle({ color: '#ff0000' }));
    await expect.poll(() => items.evaluateAll((l) => l.map((c) => getComputedStyle(c).color))).toEqual(Array(4).fill('rgb(255, 0, 0)'));
    const before = await source(page);
    await page.evaluate(() => (window as any).__wysiwyg.editor.duplicateSelected());
    await expect.poll(() => toasts(page)).toContain('repeated by v-for');
    expect(await source(page)).toBe(before);
    await page.evaluate(() => (window as any).__wysiwyg.editor.deleteSelected());
    await expect.poll(() => toasts(page)).toContain('all 4 copies are gone');
    await expect.poll(() => source(page)).not.toContain('<li v-for');
  });

  test('the element a <transition> renders maps to its own source element, not to the wrapper', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString();
    await canvas(page).locator('#stage').click({ position: { x: 60, y: 10 } }); // the section's padding, clear of the resize handles
    await expect(page.locator('#props .sel-head')).toContainText('<section>');
    expect(await page.evaluate(() => (window as any).__wysiwyg.editor.selectedEl.tagLower)).toBe('section');
    await page.evaluate(() => (window as any).__wysiwyg.editor.setStyle({ 'background-color': '#fff7ed' }));
    await expect.poll(() => source(page)).toContain('<section class="slide" id="stage" style="background-color: #fff7ed;">');
    expect(await source(page)).toContain('<transition name="slide">');
    await expect.poll(() => canvas(page).locator('#stage').evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(255, 247, 237)');
    // Delete removes that element only: the wrapper and the rest of the app stay
    await canvas(page).locator('#stage').press('Delete');
    await expect.poll(() => source(page)).not.toContain('id="stage"');
    const now = await source(page);
    expect(now).toContain('<transition name="slide">');
    expect(now).toContain('<li v-for="item in items" class="bullet">Item</li>');
    expect(orig.length - now.length).toBeLessThan(140);
  });
});

test.describe('attributes and styles a script or the layout decides about', () => {
  const FILE = '46-compat-attrs.html';
  const byIdAttr = (page: Page, id: string) => page.evaluate((v) => {
    const ed = (window as any).__wysiwyg.editor;
    ed.selectById(ed.doc.map.els.find((e: any) => e.attrs.get('id')?.value === v).id, 'tree');
  }, id);

  test('an edited data-* attribute that a script reads is shown: the canvas runs the page again', async ({ page }) => {
    await openCorpus(page, FILE);
    await expect(canvas(page).locator('#dots button')).toHaveText('Why now');
    await byIdAttr(page, 'panel');
    const r0 = await renders(page);
    const inp = page.locator('#props input[data-attr="data-label"]');
    await inp.fill('Timing');
    await inp.press('Enter');
    await expect(canvas(page).locator('#dots button')).toHaveText('Timing');
    expect(await renders(page)).toBeGreaterThan(r0);
    await waitReady(page); // a reloading canvas restores the previous selection when it is ready
    await byIdAttr(page, 'bar');
    const w = page.locator('#props input[data-attr="data-width"]');
    await w.fill('50');
    await w.press('Enter');
    await expect.poll(() => canvas(page).locator('#bar').evaluate((e) => Math.round(e.getBoundingClientRect().width))).toBe(200);
    await waitReady(page);
    // attributes the browser handles itself are still set on the live page without a reload
    await byIdAttr(page, 'title');
    await expect(page.locator('#props input[data-attr="id"]')).toBeVisible();
    const r1 = await renders(page);
    await page.evaluate(() => (window as any).__wysiwyg.editor.setAttr('title', 'tip'));
    await expect(canvas(page).locator('#title')).toHaveAttribute('title', 'tip');
    expect(await renders(page)).toBe(r1);
    const src = await source(page);
    expect(src).toContain('data-label="Timing"');
    expect(src).toContain('data-width="50"');
  });

  test('two CSS variables of one rule can be changed one after the other; uses in scripts are counted', async ({ page }) => {
    await openCorpus(page, FILE);
    const vars = page.locator('#props [data-testid=css-vars]');
    await expect(vars.locator('[data-var="--primary"]')).toContainText('2 uses'); // h1 rule + the script's config
    await expect(vars.locator('[data-var="--unused"]')).toContainText('0 uses');
    const a = vars.locator('input[data-var-input="--primary"]');
    await a.fill('#10b981');
    await a.press('Enter');
    await expect.poll(() => source(page)).toContain('--primary: #10b981;');
    // focus is still in the panel, so it was not rebuilt: the second edit must use the rule as it is now
    const b = vars.locator('input[data-var-input="--gradient-main"]');
    await b.fill('linear-gradient(90deg, #10b981, #0ea5e9)');
    await b.press('Enter');
    await expect.poll(() => source(page)).toContain('--gradient-main: linear-gradient(90deg, #10b981, #0ea5e9);');
    const c = vars.locator('input[data-var-input="--unused"]');
    await c.fill('8px');
    await c.press('Enter');
    await expect.poll(() => source(page)).toContain('--unused: 8px;');
    expect(await toasts(page)).not.toContain('changed in the meantime');
    await expect.poll(() => canvas(page).locator('#title').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(16, 185, 129)');
  });

  test('resizing a flex item whose width the container sets writes nothing and says why; a free box still resizes', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('wysiwyg.snap', JSON.stringify({ grid: false, size: 8, objects: false })));
    await openCorpus(page, FILE);
    const drag = async (sel: string) => {
      await canvas(page).locator(sel).click({ position: { x: 10, y: 10 } });
      const box = (await canvas(page).locator(sel).boundingBox())!;
      const x = box.x + box.width, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 30, y, { steps: 3 });
      await page.mouse.move(x + 60, y, { steps: 3 });
      await page.mouse.up();
      return box;
    };
    const before = await source(page);
    const f1 = await drag('#f1');
    await expect.poll(() => toasts(page)).toContain('flex container');
    expect(await source(page)).toBe(before);
    expect((await canvas(page).locator('#f1').boundingBox())!.width).toBeCloseTo(f1.width, 0);
    expect(await canvas(page).locator('#f1').evaluate((e) => e.style.width)).toBe('');
    const free = await drag('#free');
    await expect.poll(() => source(page)).toContain('id="free" style="width: 260px;"');
    expect((await canvas(page).locator('#free').boundingBox())!.width).toBeCloseTo(free.width + 60, 0);
    // the panel offers the property that does change a flex item
    await canvas(page).locator('#f1').click({ position: { x: 10, y: 10 } });
    await expect(page.locator('#props input[data-prop="flex-grow"]')).toHaveValue('45');
  });

  test('a colour declared as background: <colour> is changed in that declaration', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#avatar').click();
    const bg = page.locator('#props input[data-prop="background-color"]');
    await expect(bg).toBeVisible();
    await bg.fill('#123456');
    await bg.press('Enter');
    await expect.poll(() => source(page)).toContain('id="avatar" style="background:#123456"');
    await expect.poll(() => canvas(page).locator('#avatar').evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(18, 52, 86)');
  });

  test('replace image on a lazy <img data-src> writes the lazy attribute, so the loader shows the new picture', async ({ page }) => {
    await openCorpus(page, FILE);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const pick = async (id: string) => {
      await canvas(page).locator(id).click();
      await expect(page.locator('#props input[data-attr="id"]')).toHaveValue(id.slice(1)); // the panel shows this image
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('replace-image').click();
      await (await chooser).setFiles({ name: 'new.png', mimeType: 'image/png', buffer: png });
    };
    await pick('#lazy');
    await expect.poll(() => source(page)).toContain('<img id="lazy" alt="Lazy" width="40" height="40" data-src="data:image/png;base64,');
    await waitReady(page);
    // the page's loader ran again and put the NEW picture into src; the stale candidate list is gone
    await expect.poll(() => canvas(page).locator('#lazy').evaluate((e: HTMLImageElement) => e.currentSrc.slice(0, 22))).toBe('data:image/png;base64,');
    const src = await source(page);
    expect(src).not.toContain('data-srcset');
    expect(src.match(/<img id="lazy"[^>]*>/)![0]).not.toContain(' src=');
    await pick('#plain');
    await expect.poll(() => source(page)).toContain('<img id="plain" alt="Plain" width="40" height="40" src="data:image/png;base64,');
  });
});

test.describe('replace image on an <img :src> a framework binds (corpus/48-bound-image.html)', () => {
  const FILE = '48-bound-image.html';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const pick = async (page: Page, id: string) => {
    await canvas(page).locator(id).click();
    await expect(page.locator('#props input[data-attr="id"]')).toHaveValue(id.slice(1));
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('replace-image').click();
    await (await chooser).setFiles({ name: 'new.png', mimeType: 'image/png', buffer: png });
  };

  test('the script value is rewritten (not a static src), the canvas shows the new picture, undo is byte-exact', async ({ page }) => {
    await openCorpus(page, FILE);
    const original = corpusBytes(FILE).toString('utf8');
    await expect.poll(() => canvas(page).locator('#bound').evaluate((e: HTMLImageElement) => e.currentSrc.slice(0, 19))).toBe('data:image/svg+xml,');
    await pick(page, '#bound');
    await expect.poll(() => source(page)).toContain("cover: 'data:image/png;base64,");
    const src = await source(page);
    // the <img> tag itself is untouched: no src written next to the binding
    expect(src.match(/<img id="bound"[^>]*>/)![0]).toBe(original.match(/<img id="bound"[^>]*>/)![0]);
    // nothing but the literal changed
    const at = original.indexOf("cover: '") + 8;
    const end = original.indexOf("'", at);
    expect(src.slice(0, at)).toBe(original.slice(0, at));
    expect(src.slice(src.length - (original.length - end))).toBe(original.slice(end));
    await waitReady(page);
    await expect.poll(() => canvas(page).locator('#bound').evaluate((e: HTMLImageElement) => e.currentSrc.slice(0, 22))).toBe('data:image/png;base64,');
    await expect.poll(() => toasts(page)).toContain('written into the script value "cover"');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toBe(original);
    expect((await saveBytes(page)).equals(corpusBytes(FILE))).toBe(true);
  });

  test('a computed value or a list entry is not guessed: nothing is written, a toast says where the picture comes from', async ({ page }) => {
    await openCorpus(page, FILE);
    const original = corpusBytes(FILE).toString('utf8');
    await pick(page, '#computed');
    await expect.poll(() => toasts(page)).toContain('the script computes "logo"');
    await pick(page, '#loop');
    await expect.poll(() => toasts(page)).toContain('a field of each entry of the list that v-for repeats');
    expect(await source(page)).toBe(original);
    await expect.poll(() => canvas(page).locator('#computed').evaluate((e: HTMLImageElement) => e.currentSrc.slice(0, 19))).toBe('data:image/svg+xml,');
  });
});
