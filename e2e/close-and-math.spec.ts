import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { canvas, source, waitReady } from './helpers';

const require = createRequire(import.meta.url);
const katexDist = require.resolve('katex/dist/katex.min.js').replace(/katex\.min\.js$/, '');
const KATEX_JS = readFileSync(katexDist + 'katex.min.js', 'utf8');
const AUTO_JS = readFileSync(katexDist + 'contrib/auto-render.min.js', 'utf8');
const KATEX_CSS = readFileSync(katexDist + 'katex.min.css', 'utf8');

async function openHtml(page: Page, html: string, name = 'doc.html') {
  await page.goto('/?nofsa=1');
  await page.setInputFiles('[data-testid=file-input]', { name, mimeType: 'text/html', buffer: Buffer.from(html, 'utf8') });
  await waitReady(page);
}

const ask = (page: Page) => page.evaluate(() => { (window as any).__answer = null; (window as any).__wysiwyg.requestClose().then((a: string) => { (window as any).__answer = a; }); });
const answer = (page: Page) => page.evaluate(() => (window as any).__answer as string | null);

test.describe('closing the window with unsaved changes', () => {
  test('a clean document closes at once, without a dialog', async ({ page }) => {
    await page.goto('/?nofsa=1');
    await page.getByTestId('sample').click();
    await waitReady(page);
    await ask(page);
    await expect.poll(() => answer(page)).toBe('close');
    await expect(page.getByTestId('close-dialog')).toHaveCount(0);
  });

  test('cancel keeps the window, discard lets it go without saving', async ({ page }) => {
    await page.goto('/?nofsa=1');
    await page.getByTestId('sample').click();
    await waitReady(page);
    await page.getByTestId('add-text').click();
    await expect(page.getByTestId('st-dirty')).toHaveText('unsaved changes');
    await ask(page);
    await expect(page.getByTestId('close-dialog')).toBeVisible();
    await page.getByTestId('close-cancel').click();
    await expect.poll(() => answer(page)).toBe('cancel');
    await expect(page.getByTestId('st-dirty')).toHaveText('unsaved changes');
    await ask(page);
    await page.getByTestId('close-discard').click();
    await expect.poll(() => answer(page)).toBe('close');
    await expect(page.getByTestId('st-dirty')).toHaveText('unsaved changes');
  });

  test('save as new file writes the document, then the window may close', async ({ page }) => {
    await page.goto('/?nofsa=1');
    await page.getByTestId('sample').click();
    await waitReady(page);
    await page.getByTestId('add-text').click();
    await ask(page);
    const dl = page.waitForEvent('download');
    await page.getByTestId('close-saveas').click();
    await dl;
    await expect.poll(() => answer(page)).toBe('close');
    await expect(page.getByTestId('st-dirty')).toHaveText('saved');
  });
});

test.describe('formula editor', () => {
  const page$ = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${KATEX_CSS}</style></head><body>
${body}
<script>${KATEX_JS}</script><script>${AUTO_JS}</script>
<script>renderMathInElement(document.body, { delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }] });</script>
</body></html>`;

  const fieldTex = (page: Page) => page.evaluate(() => (document.querySelector('math-field') as any)?.getValue('latex') as string ?? '');

  test('double-click opens the formula on screen; changing a number writes the TeX into the file', async ({ page }) => {
    await openHtml(page, page$('<p id="t">Die Formel $$\\frac{3}{4}+1$$ gilt.</p><p>Und $x^2$ hier.</p>'));
    await canvas(page).locator('#t .katex').first().dblclick();
    await expect(page.getByTestId('math-dialog')).toBeVisible();
    await expect(page.getByTestId('math-apply')).toBeDisabled(); // nothing changed yet
    expect(await fieldTex(page)).toBe('\\frac{3}{4}+1');
    // no code on screen: the formula is shown as a formula
    await expect(page.getByTestId('math-dialog')).not.toContainText('\\frac');
    await page.getByTestId('math-field').click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight'); // into the numerator
    await page.keyboard.press('Delete');
    await page.keyboard.type('5');
    expect(await fieldTex(page)).toBe('\\frac54+1');
    await page.getByTestId('math-apply').click();
    await expect(page.getByTestId('math-dialog')).toBeHidden();
    // the file keeps its own spelling (the braces); only the digit that was typed over changes
    await expect.poll(() => source(page)).toContain('Die Formel $$\\frac{5}{4}+1$$ gilt.');
    expect(await source(page)).toContain('Und $x^2$ hier.');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toContain('$$\\frac{3}{4}+1$$');
  });

  test('buttons add symbols and structures without any code', async ({ page }) => {
    await openHtml(page, page$('<p>$x$</p>'));
    await canvas(page).locator('.katex').first().dblclick();
    await page.getByTestId('math-field').click();
    await page.keyboard.press('End');
    await page.getByRole('button', { name: 'π', exact: true }).click();
    expect(await fieldTex(page)).toBe('x\\pi');
    await page.getByTitle('Square root').click();
    await page.keyboard.type('2');
    expect(await fieldTex(page)).toBe('x\\pi\\sqrt2');
    await page.getByTestId('math-apply').click();
    await expect.poll(() => source(page)).toContain('<p>$x\\pi\\sqrt2$</p>');
  });

  test('a formula drawn by katex.render from a script string is changed in the script', async ({ page }) => {
    const html = `<!doctype html><html><body><div id="f"></div>
<script>${KATEX_JS}</script>
<script>katex.render("\\\\int_0^1 x\\\\,dx", document.getElementById('f'));</script></body></html>`;
    await openHtml(page, html);
    await canvas(page).locator('#f .katex').dblclick();
    await page.getByTestId('math-field').click();
    await page.keyboard.press('End');
    await page.keyboard.type('+1');
    await page.getByTestId('math-apply').click();
    await expect.poll(() => source(page)).toContain('katex.render("\\\\int_0^1 x\\\\,dx+1"'); // the space of the file stays
  });

  test('formula markup that is already rendered in the file is replaced by a freshly rendered one', async ({ page }) => {
    const katex = require('katex') as typeof import('katex').default;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${KATEX_CSS}</style></head><body><p>Vor</p>${katex.renderToString('a+b', { displayMode: true })}<p>Nach</p></body></html>`;
    await openHtml(page, html);
    await canvas(page).locator('.katex').dblclick();
    await expect.poll(() => fieldTex(page)).toBe('a+b');
    await page.getByTestId('math-field').click();
    await page.keyboard.press('End');
    await page.keyboard.type('=c');
    await page.getByTestId('math-apply').click();
    await expect.poll(() => source(page)).toContain('<annotation encoding="application/x-tex">a+b=c</annotation>');
    const src = await source(page);
    expect(src).not.toContain('>a+b<');
    expect(src).toContain('<p>Vor</p><span class="katex-display">');
    expect(src).toContain('</span></span></span><p>Nach</p>');
  });
});
