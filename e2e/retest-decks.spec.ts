import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { canvas, corpusBytes, openCorpus, saveBytes, selectInfo, source, waitReady } from './helpers';

// Regression tests for what a retest on real AI-generated decks found. Every fixture is an offline stand-in for the
// pattern of the deck (Vue template + transition, impress substeps, Mermaid flowchart, ScrollTrigger pin, Marp controls).

const toasts = (page: Page) => page.locator('#toasts').innerText();
const slideIdx = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.slideIdx as number);
const row = (page: Page, text: string) => page.locator('#slides .slide-row', { hasText: text }).first();
const curRow = (page: Page) => page.locator('#slides .slide-row.cur .title');
const inCanvas = <T>(page: Page, fn: () => T) => canvas(page).locator('body').evaluate(fn);
const svRows = (page: Page) => page.getByTestId('sv-list').locator('.sv-row');
const ticked = (page: Page) => svRows(page).locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked));
const steps = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify((window as any).__wysiwyg.editor.clicks)) as unknown[]);
const selectedId = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.selectedEl?.attrs.get('id')?.value as string | undefined);
async function reload(page: Page) {
  await page.evaluate(() => (window as any).__wysiwyg.editor.renderNow());
  await waitReady(page);
}

test.describe('Vue: <template v-for> around a <transition>', () => {
  const FILE = '47-vue-template-transition.html';

  test('the one section of the file is the pattern of every copy: delete and duplicate are refused, a style edit shows on all', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString();
    const secs = canvas(page).locator('#app section.slide');
    await expect(secs).toHaveCount(3);
    await secs.nth(1).click({ position: { x: 200, y: 6 } }); // the section's padding
    await expect(page.locator('#props .sel-head')).toContainText('<section>');
    await expect.poll(async () => (await selectInfo(page))?.copies).toBe(3);
    await expect(page.getByTestId('repeat-note')).toContainText('v-for');
    await secs.nth(1).press('Delete');
    await expect.poll(() => toasts(page)).toContain('Not deleted');
    expect(await toasts(page)).toContain('every copy');
    expect(await source(page)).toBe(orig);
    await page.evaluate(() => (window as any).__wysiwyg.editor.deleteSelected());
    expect(await source(page)).toBe(orig);
    await page.evaluate(() => (window as any).__wysiwyg.editor.duplicateSelected());
    await expect.poll(() => toasts(page)).toContain('Not duplicated');
    expect(await source(page)).toBe(orig);
    await expect(secs).toHaveCount(3);
    // the page still has its three sections after all of this, and the file is untouched
    expect((await saveBytes(page)).equals(corpusBytes(FILE))).toBe(true);
    // editing the pattern is still possible
    await page.evaluate(() => (window as any).__wysiwyg.editor.setStyle({ 'background-color': '#fff7ed' }));
    await expect.poll(() => source(page)).toContain('<section class="slide" style="background-color: #fff7ed;">');
    await expect.poll(() => secs.evaluateAll((l) => l.map((c) => getComputedStyle(c).backgroundColor))).toEqual(Array(3).fill('rgb(255, 247, 237)'));
    expect(await source(page)).toContain('<template v-for="s in sections">');
  });
});

test.describe('a badge whose number is a block-level <strong>', () => {
  const FILE = '47-retest-page.html';

  test('a click on the number selects the badge; dragging moves the badge and leaves the number alone', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString();
    const f = canvas(page);
    await f.locator('#badge-num').click();
    await expect.poll(() => selectedId(page)).toBe('badge');
    const before = await f.locator('#badge-num').evaluate((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
    const fb = (await page.locator('iframe.canvas-frame').boundingBox())!;
    const r = await f.locator('#badge-num').evaluate((e) => { const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    await page.mouse.move(fb.x + r.x, fb.y + r.y);
    await page.mouse.down();
    await page.mouse.move(fb.x + r.x + 30, fb.y + r.y + 20, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => source(page)).toMatch(/<div class="floating-badge" id="badge" style="left: \d+(\.\d+)?px; top: \d+(\.\d+)?px;">/);
    const now = await source(page);
    // the number has no style of its own, and no size was written anywhere
    expect(now).toContain('<strong id="badge-num">98%</strong>uptime last year</div>');
    expect(now).not.toMatch(/id="badge" style="[^"]*(width|height)/);
    expect(now.length - orig.length).toBeLessThan(45);
    expect(await f.locator('#badge-num').evaluate((e) => { const b = e.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; })).toEqual(before);
    const pos = await f.locator('#badge').evaluate((e) => [Math.round(parseFloat(getComputedStyle(e).left)), Math.round(parseFloat(getComputedStyle(e).top))]);
    // 30px right and 20px down from (40, 60), give or take what snapping to the neighbours takes
    expect(Math.abs(pos[0] - 70)).toBeLessThanOrEqual(4);
    expect(Math.abs(pos[1] - 80)).toBeLessThanOrEqual(4);
  });
});

test.describe('impress.js with the substep plugin', () => {
  test('substeps stay shown after the step has been entered, also after a reload', async ({ page }) => {
    await openCorpus(page, '47-impress-stepenter.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(3);
    const f = canvas(page);
    const shown = () => f.locator('.step.active .substep').evaluateAll((l) => l.map((e) => getComputedStyle(e).opacity).join());
    await row(page, 'Second step').click();
    await expect.poll(() => inCanvas(page, () => document.querySelector('.step.active')!.id)).toBe('two');
    await expect.poll(shown).toBe('1,1');
    // the plugin's reset arrives one second (of the page's clock) after the step was entered: sample across that time
    for (let i = 0; i < 2; i++) {
      await reload(page);
      expect(await shown()).toBe('1,1');
      for (let t = 0; t < 8; t++) {
        await page.waitForTimeout(300);
        expect(await shown()).toBe('1,1');
      }
      expect(await inCanvas(page, () => document.querySelector('.step.active')!.id)).toBe('two');
    }
    await row(page, 'Third step').click();
    await expect.poll(() => inCanvas(page, () => document.querySelector('.step.active')!.id)).toBe('three');
    for (let t = 0; t < 6; t++) {
      expect(await shown()).toBe('1');
      await page.waitForTimeout(300);
    }
  });
});

test.describe('a Mermaid flowchart (labels are HTML inside foreignObject)', () => {
  const FILE = '47-retest-page.html';

  test('a double-click on a node label offers the diagram source', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('.nodeLabel p', { hasText: 'Save checkpoint' }).dblclick();
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('Save checkpoint');
    await expect(svRows(page)).toHaveCount(1);
    await expect(svRows(page).first()).toContainText('page text');
    await expect(page.locator('.toast.warn')).toHaveCount(0);
    await page.getByTestId('sv-new').fill('Store checkpoint');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain('    B --> C[Store checkpoint]\n</pre>');
    await expect(canvas(page).locator('.nodeLabel p', { hasText: 'Store checkpoint' })).toBeVisible();
    expect((await saveBytes(page)).toString()).toBe(corpusBytes(FILE).toString().replace('Save checkpoint', 'Store checkpoint'));
  });

  test('# Value, Text: a node label is found without clicking the diagram', async ({ page }) => {
    await openCorpus(page, FILE);
    await page.getByTestId('script-values').click();
    await page.getByTestId('sv-mode-text').click();
    await page.getByTestId('sv-search').fill('Forward pass');
    await expect(svRows(page)).toHaveCount(1);
    await expect(svRows(page).first()).toContainText('page text');
    await page.getByTestId('sv-new').fill('Backward pass');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain('    A[Load data] --> B[Backward pass]\n');
  });
});

test.describe('a section pinned by ScrollTrigger', () => {
  test('going back to the pinned section lands at the start of its pin, not at the end', async ({ page }) => {
    await openCorpus(page, '47-pinned-section.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(4);
    const y = () => inCanvas(page, () => Math.round(window.scrollY));
    await row(page, 'Pinned story').click();
    await expect.poll(y).toBe(600);
    await row(page, 'Closing').click();
    await expect.poll(y).toBeGreaterThan(1800); // behind the pin: the section has been moved down by the whole pin distance
    expect(await inCanvas(page, () => document.getElementById('progress')!.textContent)).toBe('100');
    await row(page, 'Pinned story').click();
    await expect.poll(y).toBe(600);
    await expect.poll(() => inCanvas(page, () => document.getElementById('progress')!.textContent)).toBe('0');
    await expect.poll(() => slideIdx(page)).toBe(1);
    // the same from the section right behind it, and with a selection through the layer tree
    await row(page, 'Results').click();
    await expect.poll(y).toBe(2100);
    const id = await page.evaluate(() => (window as any).__wysiwyg.editor.map.els.find((e: any) => e.attrs.get('id')?.value === 'b').id as number);
    await page.evaluate((n) => (window as any).__wysiwyg.editor.selectById(n, 'tree'), id);
    await expect.poll(y).toBe(600);
  });
});

test.describe('Marp export with on-screen controls', () => {
  const FILE = '47-marp-osc.html';
  const active = (page: Page) => inCanvas(page, () => [...document.querySelectorAll('svg[data-marpit-svg]')].findIndex((s) => s.classList.contains('bespoke-marp-active')));

  test('Interact: moving the mouse shows the deck\'s controls, and they work', async ({ page }) => {
    await openCorpus(page, FILE);
    const f = canvas(page);
    const osc = () => f.locator('.bespoke-marp-osc').evaluate((e) => getComputedStyle(e).opacity + ' ' + getComputedStyle(e).pointerEvents);
    await page.waitForTimeout(1700); // the page's start has been fast-forwarded
    expect(await osc()).toBe('0 none');
    await page.getByTestId('interact').click();
    const fb = (await page.locator('iframe.canvas-frame').boundingBox())!;
    await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 2);
    await page.mouse.move(fb.x + fb.width / 2 + 20, fb.y + fb.height / 2 + 10, { steps: 4 });
    await expect.poll(osc).toBe('1 auto');
    await f.locator('#osc-next').click();
    await expect.poll(() => active(page)).toBe(1);
    await expect(f.locator('#osc-page')).toHaveText('Page 2 of 3');
    await expect.poll(() => slideIdx(page)).toBe(1);
    await expect(curRow(page)).toHaveText('Agenda');
  });

  test('edit mode: mouse moves do not reach the page', async ({ page }) => {
    await openCorpus(page, FILE);
    const f = canvas(page);
    await page.waitForTimeout(1700);
    const fb = (await page.locator('iframe.canvas-frame').boundingBox())!;
    await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 2);
    await page.mouse.move(fb.x + fb.width / 2 + 20, fb.y + fb.height / 2 + 10, { steps: 4 });
    await page.waitForTimeout(300);
    expect(await f.locator('.bespoke-marp-osc').evaluate((e) => getComputedStyle(e).opacity)).toBe('0');
  });

  test('Play from the last slide shows that slide at once, past the fragments of the slide before', async ({ page }) => {
    await openCorpus(page, FILE);
    await row(page, 'Next steps').click();
    await expect.poll(() => active(page)).toBe(2);
    // (walking there one key every half second would take over three seconds for the six fragments of slide 2)
    const t0 = Date.now();
    await page.getByTestId('live-toggle').click();
    await expect.poll(() => page.evaluate(() => (window as any).__wysiwyg.editor.live as string)).not.toBe('off');
    await expect.poll(async () => (await canvas(page).locator('#osc-page').textContent().catch(() => '')) ?? '', { timeout: 2800, intervals: [50] }).toBe('Page 3 of 3');
    expect(Date.now() - t0).toBeLessThan(2800);
    await waitReady(page);
    expect(await active(page)).toBe(2);
    await expect(canvas(page).locator('#osc-page')).toHaveText('Page 3 of 3');
    await expect.poll(() => slideIdx(page)).toBe(2);
    await page.getByTestId('live-stop').click();
    await waitReady(page);
    await expect.poll(() => active(page)).toBe(2);
  });
});

test.describe('numbers a script counts up', () => {
  const FILE = '47-retest-page.html';

  test('a counter caught mid-count: the dialog offers the end value in its data attribute', async ({ page }) => {
    await openCorpus(page, FILE);
    await expect(canvas(page).locator('#revenue')).toHaveText('1,152');
    await canvas(page).locator('#revenue').dblclick();
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('1840');
    await expect(svRows(page)).toHaveCount(1);
    await expect(svRows(page).first()).toContainText('attribute');
    await expect(svRows(page).first()).toContainText('data-value="1840"');
    expect(await ticked(page)).toEqual([true]);
    await expect(page.getByTestId('sv-hint')).toContainText('The page shows 1,152 at this moment');
    await expect(page.getByTestId('sv-hint')).toContainText('data-value (1840)');
    await page.getByTestId('sv-new').fill('2100');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain('<span id="revenue" class="counter" data-value="2100">0</span> k€');
    expect((await saveBytes(page)).toString()).toBe(corpusBytes(FILE).toString().replace('data-value="1840"', 'data-value="2100"'));
  });

  test('equal numbers: the clicked counter and its own bar are ticked, the equal counter next to it is not', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#n1').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('75');
    await expect(svRows(page)).toHaveCount(3);
    expect(await ticked(page)).toEqual([true, true, false]);
    await page.getByTestId('sv-new').fill('80');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain('id="n1" data-target="80">0</span><div class="bar"><i id="bar1" data-width="80"></i>');
    expect(await source(page)).toContain('id="n2" data-target="75">0</span><div class="bar"><i id="bar2" data-width="40"></i>');
  });

  test('the second of two equal counters ticks only itself; a ring ticks its own two attributes', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#n5').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('84.3');
    await expect(svRows(page)).toHaveCount(2);
    expect(await ticked(page)).toEqual([false, true]);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sv-dialog')).toBeHidden();
    await canvas(page).locator('#n3').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('92');
    await expect(svRows(page)).toHaveCount(2);
    expect(await ticked(page)).toEqual([true, true]);
    // typed into # Value without a clicked element: as before, few places are all ticked
    await page.keyboard.press('Escape');
    await page.getByTestId('script-values').click();
    await page.getByTestId('sv-search').fill('75');
    await expect(svRows(page)).toHaveCount(3);
    expect(await ticked(page)).toEqual([true, true, true]);
  });
});

test.describe('where undo, Play and the keys leave the deck', () => {
  test('undo of "duplicate slide" shows the slide that was duplicated, redo its copy', async ({ page }) => {
    const FILE = '40-deck-own-navigation.html';
    await openCorpus(page, FILE);
    await row(page, 'Numbers').click();
    await expect(canvas(page).locator('#label')).toHaveText('2 / 4');
    await page.evaluate(() => (window as any).__wysiwyg.editor.duplicateSlide());
    await expect(page.locator('#slides .slide-row')).toHaveCount(5);
    await waitReady(page);
    expect(await slideIdx(page)).toBe(2);
    await page.getByTestId('undo').click();
    await expect(page.locator('#slides .slide-row')).toHaveCount(4);
    await waitReady(page);
    await expect.poll(() => slideIdx(page)).toBe(1);
    await expect(curRow(page)).toHaveText('Numbers');
    await expect(canvas(page).locator('#label')).toHaveText('2 / 4');
    expect((await saveBytes(page)).equals(corpusBytes(FILE))).toBe(true);
    await page.getByTestId('redo').click();
    await expect(page.locator('#slides .slide-row')).toHaveCount(5);
    await waitReady(page);
    await expect.poll(() => slideIdx(page)).toBe(2);
    await expect(canvas(page).locator('#label')).toHaveText('3 / 5');
  });

  test('undo of an edit on another slide goes to that slide; an edit on the slide shown stays there', async ({ page }) => {
    await openCorpus(page, '40-deck-own-navigation.html');
    await row(page, 'Growth').click();
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    await canvas(page).locator('#t3').click();
    await expect.poll(() => selectedId(page)).toBe('t3');
    await page.evaluate(() => (window as any).__wysiwyg.editor.setStyle({ color: '#ff0000' }));
    await expect.poll(() => source(page)).toContain('id="t3" class="reveal-up" style="color: #ff0000;"');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).not.toContain('#ff0000');
    expect(await slideIdx(page)).toBe(2);
    await page.getByTestId('redo').click();
    await expect.poll(() => source(page)).toContain('#ff0000');
    await row(page, 'Start').click();
    await expect(canvas(page).locator('#label')).toHaveText('1 / 4');
    await page.getByTestId('undo').click();
    await expect.poll(() => slideIdx(page)).toBe(2);
    await expect(curRow(page)).toHaveText('Growth');
  });

  test('clicks while the deck plays are not recorded when the deck has slides', async ({ page }) => {
    await openCorpus(page, '40-deck-own-navigation.html');
    await page.getByTestId('live-toggle').click();
    await waitReady(page);
    const f = canvas(page);
    await f.locator('#next').click();
    await expect(f.locator('#label')).toHaveText('2 / 4');
    await f.locator('#t2').click();
    await f.locator('body').press('ArrowRight');
    await expect(f.locator('#label')).toHaveText('3 / 4');
    await expect.poll(() => slideIdx(page)).toBe(2);
    expect(await steps(page)).toEqual([]);
    await page.getByTestId('live-stop').click();
    await waitReady(page);
    expect(await steps(page)).toEqual([]);
    await expect(canvas(page).locator('#label')).toHaveText('3 / 4');
    expect(await slideIdx(page)).toBe(2);
  });

  test('a deck without slides in the file: what was clicked while it played still brings Stop back to that place', async ({ page }) => {
    await openCorpus(page, '45-script-rendered-deck.html');
    await page.getByTestId('live-toggle').click();
    await waitReady(page);
    await canvas(page).locator('#nextBtn').click();
    await expect(canvas(page).locator('#pos')).toHaveText('2 / 4');
    await page.getByTestId('live-stop').click();
    await waitReady(page);
    await expect(canvas(page).locator('#pos')).toHaveText('2 / 4');
  });

  test('the remembered keys do not pile up: going back shortens the list', async ({ page }) => {
    await openCorpus(page, '45-script-rendered-deck.html');
    const f = canvas(page);
    const step = async (dir: 1 | -1, pos: string) => {
      await page.evaluate((d) => (window as any).__wysiwyg.editor.stepSlide(d), dir);
      await expect(f.locator('#pos')).toHaveText(pos);
    };
    await step(1, '2 / 4');
    await step(1, '3 / 4');
    await step(1, '4 / 4');
    await step(-1, '3 / 4');
    await step(1, '4 / 4');
    await step(-1, '3 / 4');
    await expect.poll(async () => (await steps(page)).length).toBe(2);
    // keys at the end of the deck change nothing: they are not kept either
    await step(1, '4 / 4');
    await step(1, '4 / 4');
    await step(1, '4 / 4');
    await expect.poll(async () => (await steps(page)).length).toBe(3);
    await reload(page);
    await expect(canvas(page).locator('#pos')).toHaveText('4 / 4');
    await step(-1, '3 / 4');
    await step(-1, '2 / 4');
    await step(-1, '1 / 4');
    await expect.poll(() => steps(page)).toEqual([]);
    await reload(page);
    await expect(canvas(page).locator('#pos')).toHaveText('1 / 4');
    // presses in quick succession all count
    await page.evaluate(() => { const ed = (window as any).__wysiwyg.editor; ed.stepSlide(1); ed.stepSlide(1); ed.stepSlide(1); });
    await expect(f.locator('#pos')).toHaveText('4 / 4');
    await reload(page);
    await expect(canvas(page).locator('#pos')).toHaveText('4 / 4');
  });
});

test.describe('Preview takes the keyboard', () => {
  test('arrow keys reach the deck from the moment Preview opens, and again after a click into it', async ({ page }) => {
    await openCorpus(page, '40-deck-own-navigation.html');
    // the frame has the keyboard as soon as it exists, not only once the page in it has loaded all its files
    // (asked in the capture phase of the frame's load event: before anything that reacts to "loaded")
    await page.evaluate(() => {
      (window as any).__focusAtLoad = [];
      document.addEventListener('load', (e) => {
        if ((e.target as HTMLElement).tagName === 'IFRAME') (window as any).__focusAtLoad.push(document.activeElement === e.target);
      }, true);
    });
    await page.getByTestId('mode-preview').click();
    const f = canvas(page);
    await expect(f.locator('#label')).toHaveText('1 / 4');
    await expect.poll(() => page.evaluate(() => (window as any).__focusAtLoad as boolean[])).toEqual([true]);
    await page.keyboard.press('ArrowRight');
    await expect(f.locator('#label')).toHaveText('2 / 4');
    // the shell has the focus again; a press into the page gives it back to the page even when the page cancels
    // mousedown (a carousel's drag handling does), which would otherwise keep the focus where it was
    await page.getByTestId('filename').click();
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.focus(); });
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME');
    await f.locator('#t2').evaluate((e) => {
      document.addEventListener('mousedown', (ev) => ev.preventDefault(), true);
      e.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse' }));
    });
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
    await page.waitForTimeout(700); // past the deck's transition lock
    await page.keyboard.press('ArrowRight');
    await expect(f.locator('#label')).toHaveText('3 / 4');
  });
});

test.describe('formula editor: the file keeps its own spelling', () => {
  const require = createRequire(import.meta.url);
  const dist = require.resolve('katex/dist/katex.min.js').replace(/katex\.min\.js$/, '');
  const TEX = String.raw`L(\theta) = \frac{1}{N} \sum_{i=1}^{N} \left( y_i - f_\theta(x_i) \right)^2`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${readFileSync(dist + 'katex.min.css', 'utf8')}</style></head><body>
<p id="t">Loss: $$${TEX}$$ done.</p>
<script>${readFileSync(dist + 'katex.min.js', 'utf8')}</script><script>${readFileSync(dist + 'contrib/auto-render.min.js', 'utf8')}</script>
<script>renderMathInElement(document.body, { delimiters: [{ left: '$$', right: '$$', display: true }] });</script>
</body></html>`;

  test('typing at the end of a long formula adds just that to the TeX of the file', async ({ page }) => {
    await page.goto('/?nofsa=1');
    await page.setInputFiles('[data-testid=file-input]', { name: 'doc.html', mimeType: 'text/html', buffer: Buffer.from(html, 'utf8') });
    await waitReady(page);
    await canvas(page).locator('#t .katex').first().dblclick();
    await expect(page.getByTestId('math-dialog')).toBeVisible();
    await page.getByTestId('math-field').click();
    await page.keyboard.press('End');
    await page.keyboard.type('+c');
    await page.getByTestId('math-apply').click();
    await expect(page.getByTestId('math-dialog')).toBeHidden();
    await expect.poll(() => source(page)).toContain(`<p id="t">Loss: $$${TEX}+c$$ done.</p>`);
    expect(await source(page)).toBe(html.replace(`${TEX}$$`, () => `${TEX}+c$$`));
    await expect(canvas(page).locator('#t .katex annotation').first()).toHaveText(`${TEX}+c`);
  });
});

test.describe('properties panel', () => {
  test('a field of the element selected before does not write to the newly selected one', async ({ page }) => {
    const FILE = '47-retest-page.html';
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString();
    await canvas(page).locator('#boxa').click();
    await expect(page.locator('#props .sel-head')).toContainText('#boxa');
    const bg = page.locator('#props input[data-prop="background-color"]');
    await expect(bg).toHaveValue('#ffeedd');
    // the selection changes while the form of #boxa is still on screen (it is rebuilt a moment later);
    // the stale colour field and the stale attribute field commit in that moment
    const stale = await page.evaluate(() => {
      const ed = (window as any).__wysiwyg.editor;
      const b = ed.map.els.find((e: any) => e.attrs.get('id')?.value === 'boxb');
      const colour = document.querySelector('#props input[data-prop="background-color"]') as HTMLInputElement;
      const attr = document.querySelector('#props input[data-attr="id"]') as HTMLInputElement;
      ed.selectById(b.id, 'tree');
      const there = colour.isConnected && attr.isConnected;
      colour.value = '#ff0000';
      colour.dispatchEvent(new Event('input', { bubbles: true }));
      colour.dispatchEvent(new Event('change', { bubbles: true }));
      colour.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      attr.value = 'stolen';
      attr.dispatchEvent(new Event('change', { bubbles: true }));
      return there;
    });
    expect(stale).toBe(true);
    await expect(page.locator('#props .sel-head')).toContainText('#boxb');
    await expect(page.locator('#props input[data-prop="background-color"]')).toHaveValue('#ddeeff');
    expect(await source(page)).toBe(orig);
    // the rebuilt form writes to the element it shows
    const bg2 = page.locator('#props input[data-prop="background-color"]');
    await bg2.fill('#00ff00');
    await bg2.press('Enter');
    await expect.poll(() => source(page)).toContain('<div class="box" id="boxb" style="background-color: #00ff00;">B</div>');
    expect(await source(page)).toContain('<div class="box" id="boxa" style="background-color: #ffeedd;">A</div>');
  });
});
