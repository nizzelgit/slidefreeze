import { expect, test, type Page } from '@playwright/test';
import { canvas, corpusBytes, openCorpus, saveBytes, source } from './helpers';

// Text and numbers that scripts write into the page are changed at their source through the script value dialog.
// The fixtures are offline stand-ins for the patterns of AI-generated decks (Babel/JSX, data arrays, Alpine, D3, Mermaid).

const dialog = (page: Page) => page.getByTestId('sv-dialog');
const rows = (page: Page) => page.getByTestId('sv-list').locator('.sv-row');
const ticked = (page: Page) => rows(page).locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked));
async function apply(page: Page, value: string) {
  await page.getByTestId('sv-new').fill(value);
  await page.getByTestId('sv-apply').click();
  await expect(dialog(page)).toBeHidden();
}

test.describe('Babel / JSX script', () => {
  test('a string literal and a JSX text are found; JSX text is written with safe characters', async ({ page }) => {
    await openCorpus(page, '40-script-jsx.html');
    await canvas(page).getByText('EU Sovereign Region').dblclick();
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('EU Sovereign Region');
    await expect(rows(page)).toHaveCount(1);
    expect(await ticked(page)).toEqual([true]);
    // the dialog is the answer: no warning on top of it
    await expect(page.locator('.toast.warn')).toHaveCount(0);
    await apply(page, 'EU Region');
    await expect.poll(() => source(page)).toContain("{ title: 'EU Region', when: 'Q4' },");
    await expect(canvas(page).locator('li').first()).toHaveText('EU Region');
    await expect(page.locator('.toast.ok')).toContainText('Changed 1 place');

    await canvas(page).getByText("Don't panic: margins are up").dblclick();
    await expect(rows(page)).toHaveCount(1);
    await apply(page, 'Margins are up {again} & <more>');
    await expect.poll(() => source(page)).toContain('<p className="lead">Margins are up &#123;again&#125; &amp; &lt;more&gt;</p>');
    // everything else of the script is untouched
    await page.getByTestId('undo').click();
    await page.getByTestId('undo').click();
    await expect.poll(async () => (await saveBytes(page)).equals(corpusBytes('40-script-jsx.html'))).toBe(true);
  });

  test('# Value finds a number of the Babel script, typed with a decimal comma', async ({ page }) => {
    await openCorpus(page, '40-script-jsx.html');
    await page.getByTestId('script-values').click();
    await page.getByTestId('sv-search').fill('14,2');
    await expect(rows(page)).toHaveCount(1);
    await apply(page, '15,1');
    await expect.poll(() => source(page)).toContain("{ q: 'Q3 26', value: 15.1 },");
    await expect(canvas(page).locator('p.risk')).toHaveText('Revenue: $15.1M');
  });
});

test.describe('data-driven deck', () => {
  test('the visible text of a string with markup is edited, one part at a time', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await canvas(page).locator('#stage h1').dblclick({ position: { x: 20, y: 12 } });
    await expect(page.getByTestId('sv-search')).toHaveValue('Welcome to Halcyon');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('formatted text');
    await page.getByTestId('sv-new').fill('Hello Halcyon Labs');
    await expect(page.getByTestId('sv-note')).toContainText('one part at a time');
    await expect(page.getByTestId('sv-apply')).toBeDisabled();
    await apply(page, 'Welcome at Halcyon');
    await expect.poll(() => source(page)).toContain("title: 'Welcome at <span>Halcyon</span>',");
    await expect(canvas(page).locator('#stage h1')).toHaveText('Welcome at Halcyon');
    // the coloured word alone
    await canvas(page).locator('#stage h1 span').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('Halcyon');
    await apply(page, 'Aurora');
    await expect.poll(() => source(page)).toContain("title: 'Welcome at <span>Aurora</span>',");
  });

  test('of two equal texts only the one of the slide on screen is ticked', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await page.getByTestId('interact').click();
    await canvas(page).locator('#next').click();
    await canvas(page).locator('#next').click();
    await expect(canvas(page).locator('#stage h1')).toHaveText('How we work');
    await page.getByTestId('interact').click();
    await canvas(page).locator('#stage .section').dblclick();
    await expect(rows(page)).toHaveCount(2);
    expect(await ticked(page)).toEqual([false, true]);
    await page.keyboard.press('Escape');
    // the same label in an element of the file that the script fills: the texts around it are asked from the page
    await canvas(page).locator('#where').dblclick();
    await expect(rows(page)).toHaveCount(2);
    expect(await ticked(page)).toEqual([false, true]);
    await apply(page, 'Culture');
    await expect.poll(() => source(page)).toContain("section: 'Culture',\n      title: 'How we work',");
    expect(await source(page)).toContain("section: 'About us',\n      title: 'Who we are',");
  });

  test('a radix is not offered as the source of a calculated number', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await canvas(page).locator('#total').dblclick();
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('10');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('parseInt');
    expect(await ticked(page)).toEqual([false]);
    await expect(page.getByTestId('sv-hint')).toContainText('settings');
    await page.getByTestId('sv-new').fill('12');
    await expect(page.getByTestId('sv-apply')).toBeDisabled();
    await page.keyboard.press('Escape');
    expect(await source(page)).toContain("parseInt(location.hash.replace('#', ''), 10)");
  });

  test('only the part of a paragraph that a script fills in is looked up', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    // the paragraph also shows "10" and "8": the differing part is the date, a string in x-data
    await canvas(page).locator('#app strong[x-text]').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('31. Januar 2027');
    await expect(rows(page)).toHaveCount(1);
    await apply(page, '15. Februar 2027');
    await expect.poll(() => source(page)).toContain(`x-data="{ deadline: '15. Februar 2027', seats: 64 }"`);
    await expect(canvas(page).locator('#app strong[x-text]')).toHaveText('15. Februar 2027');
    // a calculated total: the static "64" in front of it is not proposed
    await canvas(page).locator('#sum').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('45312');
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByTestId('sv-hint')).toContainText('calculated');
  });

  test('a typewriter text leads to its data-attribute', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await canvas(page).locator('h2.typewriter').dblclick({ position: { x: 30, y: 10 } });
    await expect(page.getByTestId('sv-search')).toHaveValue('Rekordquartal bei Umsatz und Auftragseingang');
    await expect(rows(page).first()).toContainText('attribute');
    await expect(page.locator('.toast.warn')).toHaveCount(0);
    await apply(page, 'Starkes Quartal & mehr');
    await expect.poll(() => source(page)).toContain('<span data-typewriter="Starkes Quartal &amp; mehr"></span>');
    await expect(canvas(page).locator('h2.typewriter')).toHaveText('Starkes Quartal & mehr');
  });

  test('a script-drawn label with a decimal comma maps to its number', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await canvas(page).locator('#bars text.value').first().dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('11.8');
    await expect(rows(page)).toHaveCount(1);
    expect(await ticked(page)).toEqual([true]);
    await apply(page, '12,4');
    await expect.poll(() => source(page)).toContain("{ name: 'Bayern', mwp: 12.4 }");
    await expect(canvas(page).locator('#bars text.value').first()).toHaveText('12,4');
  });

  test('# Value has a text mode for labels painted on a canvas', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    await page.getByTestId('script-values').click();
    await page.getByTestId('sv-mode-text').click();
    await page.getByTestId('sv-search').fill('Speicher & Wallbox');
    await expect(rows(page)).toHaveCount(1);
    await apply(page, 'Speicher');
    await expect.poll(() => source(page)).toContain("const chartLabels = ['Speicher', 'Dach'];");
  });

  test('the count of script-made elements is refreshed on pause', async ({ page }) => {
    await openCorpus(page, '41-script-data-deck.html');
    const count = async () => Number(/\d+/.exec(await page.getByTestId('st-runtime').innerText())![0]);
    const before = await count();
    await page.getByTestId('live-toggle').click(); // play
    await canvas(page).locator('#more').click();
    await expect(canvas(page).locator('#late i')).toHaveCount(3);
    await page.getByTestId('live-toggle').click(); // pause
    await expect.poll(count).toBe(before + 3);
    await page.getByTestId('live-stop').click();
  });
});

test.describe('text a library redraws', () => {
  test('a Mermaid label is patched in the diagram source', async ({ page }) => {
    await openCorpus(page, '42-script-mermaid.html');
    await canvas(page).getByText('Save checkpoint').dblclick();
    await expect(page.getByTestId('sv-search')).toHaveValue('Save checkpoint');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText('page text');
    await page.getByTestId('sv-new').fill('Save [all]');
    await expect(page.getByTestId('sv-note')).toContainText('diagram label');
    await expect(page.getByTestId('sv-apply')).toBeDisabled();
    await apply(page, 'Keep best model');
    await expect.poll(() => source(page)).toContain('    C --> I[Keep best model]\n    I --> B\n');
    await expect(canvas(page).getByText('Keep best model')).toBeVisible();
    // one hunk: everything around the label, including line ends and indentation, is as before
    const saved = (await saveBytes(page)).toString('utf8');
    expect(saved).toBe(corpusBytes('42-script-mermaid.html').toString('utf8').replace('Save checkpoint', 'Keep best model'));
  });

  test('highlighted code is patched in the code text', async ({ page }) => {
    await openCorpus(page, '42-script-mermaid.html');
    // the highlighter only wrapped the file's own text in spans: it is edited right on the page, no dialog needed
    await canvas(page).locator('.hljs-number', { hasText: '0.01' }).dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await expect(dialog(page)).toBeHidden();
    await expect(page.locator('.toast.warn')).toHaveCount(0);
    await canvas(page).locator('pre.code-block code').evaluate((root) => {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        const i = (n as Text).data.indexOf('0.01');
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i); r.setEnd(n, i + 4);
        const s = getSelection()!;
        s.removeAllRanges(); s.addRange(r);
        return;
      }
      throw new Error('0.01 not found');
    });
    await page.keyboard.type('0.05');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('optimizer = SGD(model.parameters(), lr=0.05)');
    // the code is highlighted again, and nothing but the number changed in the file
    await expect(canvas(page).locator('.hljs-number', { hasText: '0.05' })).toHaveCount(1);
    const saved = (await saveBytes(page)).toString('utf8');
    expect(saved).toBe(corpusBytes('42-script-mermaid.html').toString('utf8').replace('lr=0.01', 'lr=0.05'));
  });
});
