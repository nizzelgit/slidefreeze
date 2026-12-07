import { test, expect, type Page } from '@playwright/test';
import { canvas, corpusBytes, diffWindow, hasCorpus, openCorpus, saveBytes, source } from './helpers';

const FILE = '35-css-rules.html';

/** Byte range [start, end) of `value` in the original file, searched after `anchor`. */
function valueRange(name: string, anchor: string, value: string): [number, number] {
  const text = corpusBytes(name).toString('latin1');
  const a = text.indexOf(anchor);
  expect(a, `anchor ${anchor}`).toBeGreaterThanOrEqual(0);
  const v = text.indexOf(value, a);
  expect(v, `value ${value}`).toBeGreaterThanOrEqual(0);
  return [v, v + value.length];
}

async function renders(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).__wysiwyg.editor.lastRenderToken as number);
}

/** Pick the edit target whose option text starts with `prefix`. */
async function pickTarget(page: Page, prefix: string) {
  const sel = page.getByTestId('style-target');
  await expect(sel).toBeVisible();
  await expect.poll(() => sel.evaluate((s: HTMLSelectElement, p) => [...s.options].some((o) => !o.disabled && o.textContent!.startsWith(p)), prefix)).toBe(true);
  const value = await sel.evaluate((s: HTMLSelectElement, p) => [...s.options].find((o) => !o.disabled && o.textContent!.startsWith(p))!.value, prefix);
  await sel.selectOption(value);
  await expect(page.getByTestId('target-note')).toBeVisible();
  await page.waitForTimeout(250); // let the panel settle before typing into it
}

const colorOf = (page: Page, sel: string) => canvas(page).locator(sel).evaluate((el) => getComputedStyle(el).color);

test.describe('stylesheet rules and CSS variables', () => {
  test('a colour set on a rule changes every matching element and exactly one declaration value', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE);
    await canvas(page).locator('#h-a').click();
    // provenance: the colour comes from the h2 rule through --accent
    await expect(page.locator('#props [data-src="color"]')).toContainText('h2');
    await expect(page.getByTestId('var-btn-color')).toContainText('change --accent (used in 1 place)');
    await pickTarget(page, 'Rule h2 (2 elements)');
    const r0 = await renders(page);
    const input = page.locator('#props input[data-prop="color"]');
    await input.fill('#ff0000');
    await input.press('Enter');
    await expect.poll(() => colorOf(page, '#h-a')).toBe('rgb(255, 0, 0)');
    await expect.poll(() => colorOf(page, '#h-b')).toBe('rgb(255, 0, 0)');
    expect(await renders(page)).toBe(r0); // soft update, no reload
    const saved = await saveBytes(page);
    const w = diffWindow(orig, saved)!;
    const [vs, ve] = valueRange(FILE, 'h2 { color: ', 'var(--accent)');
    expect(w.start).toBeGreaterThanOrEqual(vs);
    expect(w.endA).toBeLessThanOrEqual(ve);
    expect(saved.toString('latin1')).toContain('h2 { color: #ff0000; margin: 0 0 8px; }');
    // undo restores the original bytes
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toBe(orig.toString('latin1'));
    expect((await saveBytes(page)).equals(orig)).toBe(true);
  });

  test('changing a :root variable restyles the page without a reload', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE);
    const row = page.locator('#props [data-testid=css-vars] [data-var="--accent"]').first();
    await expect(row).toContainText(':root');
    const r0 = await renders(page);
    const input = row.locator('input[data-var-input="--accent"]');
    await expect(input).toHaveValue('#2f7bff');
    await input.fill('#00aa00');
    await input.press('Enter');
    await expect.poll(() => colorOf(page, '#h-b')).toBe('rgb(0, 170, 0)');
    expect(await renders(page)).toBe(r0);
    const saved = await saveBytes(page);
    const w = diffWindow(orig, saved)!;
    const [vs, ve] = valueRange(FILE, '--accent: ', '#2f7bff');
    expect(w.start).toBeGreaterThanOrEqual(vs);
    expect(w.endA).toBeLessThanOrEqual(ve);
    // the dark-scheme variant is a separate entry and untouched
    await expect(page.locator('#props [data-var="--accent"]')).toHaveCount(3);
    expect(saved.toString('latin1')).toContain(':root { --accent: #5b9bff; }');
  });

  test('the "change --x" button leads to the variable that styles the element', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#h-a').click();
    await page.getByTestId('var-btn-color').click();
    await expect(page.locator('#props [data-var="--accent"] input[data-var-input]').first()).toBeFocused();
  });

  test('a rule inside @media is edited in place', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE);
    await canvas(page).locator('#wide').click();
    await expect(page.locator('#props [data-src="color"]')).toContainText('.wide');
    await pickTarget(page, 'Rule @media (min-width: 1px) › .wide');
    const input = page.locator('#props input[data-prop="color"]');
    await expect(input).toHaveValue('rgb(10, 20, 30)');
    await input.fill('#123456');
    await input.press('Enter');
    await expect.poll(() => colorOf(page, '#wide')).toBe('rgb(18, 52, 86)');
    const saved = await saveBytes(page);
    const w = diffWindow(orig, saved)!;
    const [vs, ve] = valueRange(FILE, '.wide { color: ', 'rgb(10, 20, 30)');
    expect(w.start).toBeGreaterThanOrEqual(vs);
    expect(w.endA).toBeLessThanOrEqual(ve);
  });

  test('duplicate identical rules: the picked one is edited', async ({ page }) => {
    await openCorpus(page, FILE);
    const orig = corpusBytes(FILE).toString('latin1');
    await canvas(page).locator('#dup').click();
    const sel = page.getByTestId('style-target');
    await expect.poll(() => sel.evaluate((s: HTMLSelectElement) => [...s.options].filter((o) => o.textContent!.startsWith('Rule .dup')).length)).toBe(2);
    // the first option is the rule that wins (the later one in the file)
    await pickTarget(page, 'Rule .dup');
    const input = page.locator('#props input[data-prop="color"]');
    await input.fill('teal');
    await input.press('Enter');
    await expect.poll(() => source(page)).toContain('.dup { color: maroon }\n  .dup { color: teal }');
    expect((await source(page)).length).toBe(orig.length - 'maroon'.length + 'teal'.length);
  });

  test('rules that are not in the file are refused with a notice', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#ext').click();
    const src = page.locator('#props [data-src="color"]');
    await expect(src).toContainText('external sheet');
    await src.click();
    await expect(page.getByTestId('toast').last()).toContainText('external stylesheet');
    const opts = await page.getByTestId('style-target').evaluate((s: HTMLSelectElement) => [...s.options].map((o) => [o.textContent, o.disabled]));
    expect(opts).toContainEqual(['Rule .ext (read-only)', true]);
    // nesting is shown, never edited
    await canvas(page).locator('#nest').click();
    await expect(page.locator('#props [data-src="color"]')).toContainText('read-only');
  });

  test('an inline value that loses against !important says so', async ({ page }) => {
    await openCorpus(page, FILE);
    await canvas(page).locator('#lead').click();
    await expect(page.getByTestId('imp-warning-color')).toContainText('!important');
    await expect(page.locator('#props [data-src="color"]')).toContainText('.lead !important');
  });

  test('a variable edit while paused keeps the live view', async ({ page }) => {
    await openCorpus(page, FILE);
    await page.getByTestId('live-toggle').click();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.canvasReady === true);
    await page.getByTestId('live-toggle').click(); // pause
    await expect(page.getByTestId('live-toggle')).toContainText('Resume');
    const input = page.locator('#props [data-var="--accent"] input[data-var-input]').first();
    await input.fill('#aa0000');
    await input.press('Enter');
    await expect.poll(() => colorOf(page, '#h-a')).toBe('rgb(170, 0, 0)');
    await expect(page.getByTestId('live-toggle')).toContainText('Resume');
  });

  test('the user deck: a class rule and a variable can be changed', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    const name = 'user/praesentation-tdot.html';
    await openCorpus(page, name);
    const orig = corpusBytes(name);
    // go to the first slide with a .kicker on a dark slide
    const idx = await canvas(page).locator('body').evaluate(() => {
      const slides = [...document.querySelectorAll('.slide')];
      return slides.findIndex((s) => s.classList.contains('slide--dark') && s.querySelector('.kicker'));
    });
    expect(idx).toBeGreaterThanOrEqual(0);
    await page.locator('#slides .slide-row').nth(idx).click();
    const kicker = canvas(page).locator('.slide').nth(idx).locator('.kicker').first();
    await expect(kicker).toBeVisible();
    await kicker.click({ position: { x: 12, y: 6 } }); // away from the slide's selection handles
    await expect(page.locator('#props [data-src="color"]')).toContainText('.kicker');
    await pickTarget(page, 'Rule .kicker (');
    const input = page.locator('#props input[data-prop="color"]');
    await input.fill('#ff00aa');
    await input.press('Enter');
    await expect.poll(() => kicker.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 0, 170)');
    let saved = await saveBytes(page);
    let w = diffWindow(orig, saved)!;
    let [vs, ve] = valueRange(name, '.kicker{', 'var(--mint-deep)');
    expect(w.start).toBeGreaterThanOrEqual(vs);
    expect(w.endA).toBeLessThanOrEqual(ve);
    await page.getByTestId('undo').click();
    await expect.poll(async () => (await source(page)).includes('#ff00aa')).toBe(false);
    // the variable
    const vin = page.locator('#props [data-var="--mint-deep"] input[data-var-input]').first();
    await expect(vin).toHaveValue('#57C9A2');
    await vin.fill('#00FF00');
    await vin.press('Enter');
    await expect.poll(async () => (await source(page)).includes('--mint-deep: #00FF00;')).toBe(true);
    saved = await saveBytes(page);
    w = diffWindow(orig, saved)!;
    [vs, ve] = valueRange(name, '--mint-deep:', '#57C9A2');
    expect(w.start).toBeGreaterThanOrEqual(vs);
    expect(w.endA).toBeLessThanOrEqual(ve);
    expect(saved.length).toBe(orig.length);
  });
});
