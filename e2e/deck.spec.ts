import { test, expect, type Page } from '@playwright/test';
import { canvas, corpusBytes, openCorpus, saveBytes, source, waitReady } from './helpers';

// Slides are changed through the deck itself (framework API or its own keys), so every slide shows its end state,
// the shell and the canvas agree on the current slide, and reloads come back to it. All fixtures are offline stand-ins.

const slideIdx = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.slideIdx as number);
const row = (page: Page, text: string) => page.locator('#slides .slide-row', { hasText: text }).first();
const curRow = (page: Page) => page.locator('#slides .slide-row.cur .title');
async function reload(page: Page) {
  await page.evaluate(() => (window as any).__wysiwyg.editor.renderNow());
  await waitReady(page);
}
const inCanvas = <T>(page: Page, fn: () => T) => canvas(page).locator('body').evaluate(fn);

test.describe('a deck with its own navigation (keys, transition lock, counters)', () => {
  const DECK = '40-deck-own-navigation.html';

  test('another slide is shown in its end state, with the deck\'s own page number', async ({ page }) => {
    await openCorpus(page, DECK);
    await row(page, 'Growth').click();
    const f = canvas(page);
    await expect(f.locator('#label')).toHaveText('3 / 4'); // the deck's own goTo() ran
    await expect(f.locator('#c3')).toHaveText('127');      // its counter reached the end value
    await expect.poll(() => f.locator('#b3').evaluate((e: HTMLElement) => e.style.width)).toBe('70%');
    await expect.poll(() => f.locator('#t3').evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    const shown = f.locator('[data-wysiwyg-current]');
    await expect(shown).toHaveCount(1);
    await expect(shown).toContainText('Growth');
    // going back resets nothing the user sees wrongly: slide 2 has its own end state
    await row(page, 'Numbers').click();
    await expect(f.locator('#label')).toHaveText('2 / 4');
    await expect(f.locator('#c2')).toHaveText('84');
    // looking at slides changes nothing in the file
    expect((await saveBytes(page)).equals(corpusBytes(DECK))).toBe(true);
  });

  test('a reload keeps the slide in the shell and on the canvas; new elements go into it', async ({ page }) => {
    await openCorpus(page, DECK);
    await row(page, 'Growth').click();
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    await reload(page);
    expect(await slideIdx(page)).toBe(2);
    await expect(curRow(page)).toHaveText('Growth');
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    await expect(canvas(page).locator('#c3')).toHaveText('127');
    await page.getByTestId('add-text').click();
    await expect.poll(() => source(page)).toContain('New text');
    const s = await source(page);
    expect(s.indexOf('New text')).toBeGreaterThan(s.indexOf('id="t3"'));
    expect(s.indexOf('New text')).toBeLessThan(s.indexOf('id="t4"'));
    await waitReady(page);
    expect(await slideIdx(page)).toBe(2);
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    // PageDown goes on from there
    await page.evaluate(() => (window as any).__wysiwyg.editor.stepSlide(1));
    await expect(canvas(page).locator('#label')).toHaveText('4 / 4');
    await expect(curRow(page)).toHaveText('End');
  });

  test('Interact: the deck\'s own Next button is followed by the canvas and the slides panel', async ({ page }) => {
    await openCorpus(page, DECK);
    await page.getByTestId('interact').click();
    const f = canvas(page);
    await f.locator('#next').click();
    await expect(f.locator('#label')).toHaveText('2 / 4');
    await expect.poll(() => slideIdx(page)).toBe(1);
    await expect(f.locator('[data-wysiwyg-current]')).toContainText('Numbers');
    await expect(f.locator('#t2')).toBeVisible();
    await expect(f.locator('#c2')).toHaveText('84');
    await f.locator('#next').click();
    await expect.poll(() => slideIdx(page)).toBe(2);
    await expect(curRow(page)).toHaveText('Growth');
    // the replayed clicks run one after the other past the deck's lock, then the slide is restored
    await reload(page);
    await expect(f.locator('#label')).toHaveText('3 / 4');
    expect(await slideIdx(page)).toBe(2);
  });

  test('Play starts on the current slide; Stop stays where the page was', async ({ page }) => {
    await openCorpus(page, DECK);
    await row(page, 'Growth').click();
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    await page.getByTestId('live-toggle').click();
    await waitReady(page);
    const f = canvas(page);
    await expect(f.locator('#label')).toHaveText('3 / 4');
    await expect(f.locator('#c3')).toHaveText('127'); // the entrance ran live
    await expect.poll(() => slideIdx(page)).toBe(2);
    await f.locator('#next').click();
    await expect(f.locator('#label')).toHaveText('4 / 4');
    await expect.poll(() => slideIdx(page)).toBe(3);
    await page.getByTestId('live-stop').click();
    await waitReady(page);
    await expect(canvas(page).locator('#label')).toHaveText('4 / 4');
    expect(await slideIdx(page)).toBe(3);
    await expect(curRow(page)).toHaveText('End');
  });
});

test.describe('framework adapters', () => {
  test('reveal.js: slides are reached with Reveal.slide(h, v), vertical stacks included; fragments are shown', async ({ page }) => {
    await openCorpus(page, '41-reveal-api-stub.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(5);
    await row(page, 'Stack below').click();
    const f = canvas(page);
    await expect(f.locator('#r4')).toBeVisible();
    expect(await inCanvas(page, () => (window as any).Reveal.calls.slice(-1)[0])).toEqual([2, 1]);
    await expect(f.locator('#num')).toHaveText('3.2');
    await expect(f.locator('#f3')).toBeVisible(); // fragment of the slide: end state
    await expect(f.locator('[data-wysiwyg-hide]')).toHaveCount(0); // reveal shows its slide itself
    await row(page, 'Agenda').click();
    await expect(f.locator('#f1')).toBeVisible();
    await expect(f.locator('#f2')).toBeVisible();
    expect(await inCanvas(page, () => (window as any).Reveal.calls.slice(-1)[0])).toEqual([1, 0]);
    // the deck's own control (Interact) moves reveal: the editor follows
    await page.getByTestId('interact').click();
    await f.locator('#num').click();
    await expect.poll(() => slideIdx(page)).toBe(2);
    await expect(curRow(page)).toHaveText('Stack top');
    // a reload returns to the slide through the API again
    await page.getByTestId('interact').click();
    await page.locator('#slides .slide-row').nth(4).click(); // "End"
    await reload(page);
    await expect(canvas(page).locator('#r5')).toBeVisible();
    expect(await slideIdx(page)).toBe(4);
    expect((await saveBytes(page)).equals(corpusBytes('41-reveal-api-stub.html'))).toBe(true);
  });

  test('impress.js: steps are slides, reached with impress().goto(); substeps are shown; selecting never scrolls the window', async ({ page }) => {
    await openCorpus(page, '42-impress-api-stub.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(3);
    await expect(page.locator('#slides')).toContainText('detected via impress');
    await row(page, 'Second step').click();
    const f = canvas(page);
    await expect.poll(() => inCanvas(page, () => (window as any).impress().gotos.slice(-1)[0])).toBe('two');
    await expect.poll(() => f.locator('#s1').evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    await expect.poll(() => f.locator('#s2').evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    // layer-tree selection of an element on a far-away step: the step is shown through the API, the window stays put
    const id = await page.evaluate(() => {
      const ed = (window as any).__wysiwyg.editor;
      return ed.map.els.find((e: any) => e.attrs.get('id')?.value === 'i3').id as number;
    });
    await page.evaluate((n) => (window as any).__wysiwyg.editor.selectById(n, 'tree'), id);
    await expect.poll(() => inCanvas(page, () => (window as any).impress().gotos.slice(-1)[0])).toBe('three');
    await expect.poll(() => slideIdx(page)).toBe(2);
    expect(await inCanvas(page, () => [window.scrollX, window.scrollY])).toEqual([0, 0]);
    await reload(page);
    expect(await inCanvas(page, () => [window.scrollX, window.scrollY])).toEqual([0, 0]);
    await expect.poll(() => inCanvas(page, () => document.querySelector('.step.active')!.id)).toBe('three');
  });

  test('Swiper: slides are reached with swiper.slideTo(); the container is never scrolled', async ({ page }) => {
    await openCorpus(page, '43-swiper-api-stub.html');
    await row(page, 'Numbers').click();
    const f = canvas(page);
    await expect.poll(() => inCanvas(page, () => (window as any).deck.swiper.calls.slice(-1)[0])).toBe(2);
    await expect(f.locator('#w3')).toBeVisible();
    await expect(f.locator('#stat')).toHaveText('48'); // the deck's slide-change handler ran and was fast-forwarded
    expect(await f.locator('#deck').evaluate((e) => e.scrollLeft)).toBe(0);
    await page.getByTestId('interact').click();
    await f.locator('#sw-next').click();
    await expect.poll(() => slideIdx(page)).toBe(3);
    await expect(curRow(page)).toHaveText('Plans');
  });

  test('Marp export: the sections inside svg > foreignObject are slides, moved with the deck\'s keys; fragments are shown', async ({ page }) => {
    await openCorpus(page, '44-marp-bespoke-stub.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(3);
    await row(page, 'Next steps').click();
    const f = canvas(page);
    const active = () => inCanvas(page, () => [...document.querySelectorAll('svg[data-marpit-svg]')].findIndex((s) => s.classList.contains('bespoke-marp-active')));
    await expect.poll(active).toBe(2); // through the two fragments of slide 2
    await expect(f.locator('#m3')).toBeVisible();
    await row(page, 'Agenda').click();
    await expect.poll(active).toBe(1);
    await expect.poll(() => f.locator('#mf2').evaluate((e) => getComputedStyle(e).visibility)).toBe('visible');
    await row(page, 'Onboarding').click();
    await expect.poll(active).toBe(0);
    await expect(f.locator('#m1')).toBeVisible();
  });
});

test.describe('pages without slides in the file', () => {
  test('a deck drawn by a script: PageDown presses its own key; clicks on script-made controls are replayed after a reload', async ({ page }) => {
    await openCorpus(page, '45-script-rendered-deck.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(0);
    const f = canvas(page);
    await page.evaluate(() => { const ed = (window as any).__wysiwyg.editor; ed.stepSlide(1); });
    await expect(f.locator('#pos')).toHaveText('2 / 4');
    await page.evaluate(() => { const ed = (window as any).__wysiwyg.editor; ed.stepSlide(1); });
    await expect(f.locator('#pos')).toHaveText('3 / 4');
    await reload(page);
    await expect(canvas(page).locator('#pos')).toHaveText('3 / 4'); // both key presses got past the deck's lock
    await page.evaluate(() => { const ed = (window as any).__wysiwyg.editor; ed.stepSlide(-1); });
    await expect(f.locator('#pos')).toHaveText('2 / 4');
    // a dot the script made: recorded as "4th child of #dots", not as #dots
    await page.getByTestId('interact').click();
    await f.locator('#dots button').nth(3).click();
    await expect(f.locator('#pos')).toHaveText('4 / 4');
    await reload(page);
    await expect(canvas(page).locator('#pos')).toHaveText('4 / 4');
    await expect(canvas(page).locator('.title')).toHaveText('Questions');
  });

  test('a scrolling page: the slides panel follows the scroll position and scrolls the real scroll container', async ({ page }) => {
    await openCorpus(page, '46-scroll-sections.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(4);
    const f = canvas(page);
    const h = await f.locator('#story').evaluate((e) => e.clientHeight);
    await f.locator('#story').evaluate((e, y) => { e.scrollTop = y; }, 2 * h);
    await expect.poll(() => slideIdx(page)).toBe(2);
    await expect(curRow(page)).toHaveText('Chapter three');
    await row(page, 'Chapter four').click();
    await expect.poll(() => f.locator('#story').evaluate((e) => Math.round(e.scrollTop))).toBe(3 * h);
    expect(await inCanvas(page, () => window.scrollY)).toBe(0);
    await reload(page);
    expect(await slideIdx(page)).toBe(3);
    await expect.poll(() => canvas(page).locator('#story').evaluate((e) => Math.round(e.scrollTop))).toBe(3 * h);
  });
});
