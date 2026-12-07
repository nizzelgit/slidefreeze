import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { canvas, source, waitReady } from './helpers';

const require = createRequire(import.meta.url);
const dist = require.resolve('katex/dist/katex.min.js').replace(/katex\.min\.js$/, '');
const JS = readFileSync(dist + 'katex.min.js', 'utf8');
const AUTO = readFileSync(dist + 'contrib/auto-render.min.js', 'utf8');
const CSS = readFileSync(dist + 'katex.min.css', 'utf8');

const pageWith = (body: string, cfg = '') => `<!doctype html><html><head><meta charset="utf-8"><style>${CSS} p { width: max-content; }</style></head><body>
${body}
<script>${JS}</script><script>${AUTO}</script>
<script>renderMathInElement(document.body${cfg});</script>
</body></html>`;

async function open(page: Page, html: string) {
  await page.goto('/?nofsa=1');
  await page.setInputFiles('[data-testid=file-input]', { name: 'doc.html', mimeType: 'text/html', buffer: Buffer.from(html, 'utf8') });
  await waitReady(page);
}

/** Double-click the right end of the text element, which is plain text, not a formula. */
async function editTextOf(page: Page, selector: string) {
  const box = (await canvas(page).locator(selector).boundingBox())!;
  await page.mouse.dblclick(box.x + box.width - 20, box.y + box.height / 2);
  await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
}

test.describe('formulas next to text', () => {
  test('text around a rendered formula can be edited and the formula stays untouched', async ({ page }) => {
    await open(page, pageWith('<p id="t">Die Formel \\(\\frac{3}{4}\\) gilt immer.</p>'));
    await editTextOf(page, '#t');
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<p id="t">Die Formel \\(\\frac{3}{4}\\) gilt immer.!</p>');
    await expect(canvas(page).locator('#t .katex')).toHaveCount(1);
  });

  test('a new formula is built on screen and placed in the text at the cursor', async ({ page }) => {
    await open(page, pageWith('<p id="t">Ein Satz hier.</p>'));
    await editTextOf(page, '#t');
    await page.keyboard.press('Home');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight'); // behind "Ein"
    await page.getByTestId('insert-math').click();
    await expect(page.getByTestId('math-dialog')).toBeVisible();
    await expect(page.getByTestId('math-apply')).toBeDisabled(); // empty formula
    await page.getByTestId('math-field').click();
    await page.keyboard.type('x');
    await page.getByRole('button', { name: 'π', exact: true }).click();
    await page.getByTestId('math-apply').click();
    await expect(page.getByTestId('math-dialog')).toBeHidden();
    await expect.poll(() => source(page)).toContain('<p id="t">Ein\\(x\\pi\\) Satz hier.</p>');
    await expect(canvas(page).locator('#t .katex')).toHaveCount(1);
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toContain('<p id="t">Ein Satz hier.</p>');
  });

  test('the formula goes in with the delimiters the page uses, and can sit on its own line', async ({ page }) => {
    const cfg = ", { delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }] }";
    await open(page, pageWith('<p id="t">Vor Nach</p>', cfg));
    await editTextOf(page, '#t');
    await page.keyboard.press('End');
    await page.getByTestId('insert-math').click();
    await page.getByTestId('math-field').click();
    await page.keyboard.type('y');
    await page.getByTestId('math-display').check();
    await page.getByTestId('math-apply').click();
    await expect.poll(() => source(page)).toContain('<p id="t">Vor Nach$$y$$</p>');
    await expect(canvas(page).locator('#t .katex-display')).toHaveCount(1);
  });

  test('text typed before the insert is kept, and the formula lands behind it', async ({ page }) => {
    await open(page, pageWith('<p id="t">Wert:</p>'));
    await editTextOf(page, '#t');
    await page.keyboard.press('End');
    await page.keyboard.type(' ok ');
    await page.getByTestId('insert-math').click();
    await page.getByTestId('math-field').click();
    await page.keyboard.type('z');
    await page.getByTestId('math-apply').click();
    await expect.poll(() => source(page)).toContain('<p id="t">Wert: ok \\(z\\)</p>');
  });

  test('a page without formula rendering says so instead of inserting raw code', async ({ page }) => {
    await open(page, '<!doctype html><html><head><meta charset="utf-8"></head><body><p id="t" style="width:max-content">Nur Text</p></body></html>');
    await editTextOf(page, '#t');
    await page.getByTestId('insert-math').click();
    await expect(page.getByTestId('toast').filter({ hasText: 'auto-render' })).toBeVisible();
    await expect(page.getByTestId('math-dialog')).toHaveCount(0);
  });
});
