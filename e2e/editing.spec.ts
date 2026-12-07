import { test, expect, type Page } from '@playwright/test';
import { canvas, corpusBytes, diffWindow, elementById, expectWindowWithin, hasCorpus, openCorpus, saveBytes, selectInfo, source, waitReady } from './helpers';

const DECK = '23-absolute-layout-deck.html';

test.describe('core invariant in the browser', () => {
  for (const name of ['01-reveal-deck.html', '03-gsap-deck.html', '07-crlf.html', '19-bom-utf8.html', '20-latin1-windows1252.html', '21-utf16le-bom.html', '23-absolute-layout-deck.html', '24-style-edge.html', '29-emoji-cjk.html', '28-mixed-eol.html', '08-malformed.html', '31-shift-jis.html', '32-invalid-utf8.html']) {
    test(`open -> save without edits is byte-identical: ${name}`, async ({ page }) => {
      await openCorpus(page, name);
      const saved = await saveBytes(page);
      expect(saved.equals(corpusBytes(name))).toBe(true);
    });
  }
});

test.describe('selection', () => {
  test('canvas click selects, layers + properties follow, Esc selects parent', async ({ page }) => {
    await openCorpus(page, DECK);
    await canvas(page).locator('#rect').click();
    await expect(page.locator('#props .sel-head')).toContainText('<div>');
    await expect(page.locator('#layers .layer-row.sel')).toContainText('#rect');
    expect((await selectInfo(page)).movable).toBe(true);
    await canvas(page).locator('#rect').press('Escape');
    await expect(page.locator('#layers .layer-row.sel')).toContainText('#s1');
  });
  test('layer tree click selects on canvas', async ({ page }) => {
    await openCorpus(page, DECK);
    await page.locator('#layers .layer-row', { hasText: '#pct' }).click();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.selInfo?.tag === 'div');
    expect((await selectInfo(page)).rect.w).toBeGreaterThan(100);
  });
});

test.describe('text editing', () => {
  test('double-click, type, Esc: only the text node range changes', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    const { el } = elementById(DECK, 'title');
    await canvas(page).locator('#title').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type(' & more');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Absolute Title &amp; more');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.inner.start, el.inner.end);
    expect(saved.toString()).toContain('>Absolute Title &amp; more</div>');
  });

  test('Ctrl+B wraps only the selection in <b>; Shift+Enter inserts <br>', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    const { el } = elementById(DECK, 'title');
    await canvas(page).locator('#title').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Control+b');
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('next');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<b>Abs</b>olute Title<br>next');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.inner.start, el.inner.end);
  });

  test('paste inserts plain text only', async ({ page }) => {
    await openCorpus(page, DECK);
    await canvas(page).locator('#title').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await canvas(page).locator('#title').evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', ' PASTED <b>x</b>');
      dt.setData('text/html', '<h1 style="color:red">RICH</h1>');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Absolute Title PASTED &lt;b>x&lt;/b></div>');
    expect(await source(page)).not.toContain('RICH');
  });

  test('typing a character the file encoding cannot hold writes a numeric reference (windows-1252 file)', async ({ page }) => {
    await openCorpus(page, '20-latin1-windows1252.html');
    await canvas(page).locator('h1').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.insertText(' \u{1F600}€');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('&#x1F600;');
    const saved = await saveBytes(page);
    const orig = corpusBytes('20-latin1-windows1252.html');
    expect(saved.includes(Buffer.from('&#x1F600;'))).toBe(true);
    // the euro sign is representable in windows-1252: written as the single byte 0x80
    expect(saved.includes(Buffer.from([0x80]))).toBe(true);
    // the original é (0xE9) is untouched
    expect(saved.indexOf(0xe9)).toBe(orig.indexOf(0xe9));
  });

  test('CRLF documents keep CRLF for inserted lines', async ({ page }) => {
    await openCorpus(page, '07-crlf.html');
    await canvas(page).locator('h1').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Line endings!');
    const saved = (await saveBytes(page)).toString('latin1');
    expect(/[^\r]\n/.test(saved)).toBe(false);
    expect(saved).toContain('<h1>Line endings!</h1>');
  });

  test('text whose content is generated by a script is refused (no corruption)', async ({ page }) => {
    await openCorpus(page, '03-gsap-deck.html');
    const ghost = canvas(page).locator('.ghost');
    await ghost.dblclick();
    // either an explanation, or (the text is a plain string in the script) the dialog that changes it at its source
    await expect(page.getByTestId('toast').first().or(page.getByTestId('sv-apply'))).toBeVisible();
    expect(await page.evaluate(() => (window as any).__wysiwyg.editor.editingText)).toBe(false);
    if (await page.getByTestId('sv-dialog').isVisible()) await page.keyboard.press('Escape');
    if (await page.getByTestId('sv-dialog').isVisible()) await page.getByTestId('sv-dialog').click({ position: { x: 2, y: 2 } });
    const saved = await saveBytes(page);
    expect(saved.equals(corpusBytes('03-gsap-deck.html'))).toBe(true);
  });
});

/** Snapping preferences live in localStorage; set them before the page loads. */
async function setSnapPrefs(page: Page, prefs: { grid: boolean; size?: number; objects: boolean }) {
  await page.addInitScript((p) => localStorage.setItem('wysiwyg.snap', JSON.stringify({ size: 8, ...p })), prefs);
}

test.describe('style + geometry', () => {
  test.beforeEach(async ({ page }) => setSnapPrefs(page, { grid: false, objects: false }));

  test('colour change through the properties panel edits the style attribute in place', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    const { el } = elementById(DECK, 'title');
    await canvas(page).locator('#title').click();
    const colorInput = page.locator('#props input[data-prop="color"]');
    await expect(colorInput).toBeVisible();
    await colorInput.fill('#ff0000');
    await colorInput.press('Enter');
    await expect.poll(() => source(page)).toContain('font-size: 40px; color: #ff0000;"');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.startTag.start, el.startTag.end);
    expect(saved.toString()).toContain('left: 60px; top: 40px; width: 600px; height: 70px; font-size: 40px; color: #ff0000;');
  });

  test('dragging an absolutely positioned element updates left/top only', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    const { el } = elementById(DECK, 'rect');
    const rect = canvas(page).locator('#rect');
    await rect.click();
    const box = (await rect.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + 70, box.y + 55, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => source(page)).toContain('left: 140px; top: 225px; width: 200px; height: 120px; background: #4f46e5;');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.startTag.start, el.startTag.end);
  });

  test('percent units are preserved when dragging', async ({ page }) => {
    await openCorpus(page, DECK);
    const pct = canvas(page).locator('#pct');
    await pct.click();
    const box = (await pct.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 10 + 96, box.y + 10 + 54, { steps: 6 });
    await page.mouse.up();
    // slide is 960 wide / 540 tall at scale 1: +96px = +10%, +54px = +10% (polled: the drop reaches the shell asynchronously)
    await expect.poll(() => source(page)).toContain('left: 60%; top: 30%; width: 25%; height: 10%;');
  });

  test('right/bottom anchored elements move via right/bottom', async ({ page }) => {
    await openCorpus(page, DECK);
    const note = canvas(page).locator('#note');
    await note.click();
    const box = (await note.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x - 20, box.y - 15, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => source(page)).toContain('right: 70px; bottom: 50px;');
    const s = await source(page);
    expect(s).not.toMatch(/id="note"[^>]*left:/);
  });

  test('resize handle changes width/height', async ({ page }) => {
    await openCorpus(page, DECK);
    const rect = canvas(page).locator('#rect');
    await rect.click();
    const box = (await rect.boundingBox())!;
    // south-east handle lives in the overlay's shadow root at the element's bottom-right corner
    await page.mouse.move(box.x + box.width, box.y + box.height);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 50, box.y + box.height + 20, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => source(page)).toContain('width: 250px; height: 140px;');
  });

  test('arrow keys nudge and coalesce into one undo step', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = await source(page);
    await canvas(page).locator('#rect').click();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(() => source(page)).toContain('left: 105px; top: 210px;');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toBe(orig);
    expect(await page.getByTestId('undo').isDisabled()).toBe(true);
  });
});

test.describe('grid + alignment snapping', () => {
  async function drag(page: Page, id: string, dx: number, dy: number, mod?: 'Control') {
    const el = canvas(page).locator(`#${id}`);
    await el.click();
    const box = (await el.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.down();
    if (mod) await page.keyboard.down(mod);
    await page.mouse.move(box.x + 30 + dx, box.y + 30 + dy, { steps: 8 });
    await page.mouse.up();
    if (mod) await page.keyboard.up(mod);
  }

  test('moves land on grid multiples', async ({ page }) => {
    await setSnapPrefs(page, { grid: true, size: 8, objects: false });
    await openCorpus(page, DECK);
    await drag(page, 'rect', 40, 25); // 140/225 free -> 144/224 on an 8px grid
    await expect.poll(() => source(page)).toContain('left: 144px; top: 224px; width: 200px;');
  });

  test('Ctrl while dragging moves freely', async ({ page }) => {
    await setSnapPrefs(page, { grid: true, size: 8, objects: false });
    await openCorpus(page, DECK);
    await drag(page, 'rect', 40, 25, 'Control');
    await expect.poll(() => source(page)).toContain('left: 140px; top: 225px; width: 200px;');
  });

  test('edges align with other elements', async ({ page }) => {
    await setSnapPrefs(page, { grid: false, objects: true });
    await openCorpus(page, DECK);
    await drag(page, 'rect', -37, 0); // left would be 63px, the title's left edge is 60px
    await expect.poll(() => source(page)).toContain('left: 60px; top: 200px; width: 200px;');
  });

  test('resize snaps the dragged edge to the grid', async ({ page }) => {
    await setSnapPrefs(page, { grid: true, size: 10, objects: false });
    await openCorpus(page, DECK);
    const rect = canvas(page).locator('#rect');
    await rect.click();
    const box = (await rect.boundingBox())!;
    await page.mouse.move(box.x + box.width, box.y + box.height);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 23, box.y + box.height + 14, { steps: 6 });
    await page.mouse.up();
    // right edge 100+223=323 -> 320, bottom edge 200+134=334 -> 330
    await expect.poll(() => source(page)).toContain('width: 220px; height: 130px;');
  });
});

test.describe('slides cloned from a <template>', () => {
  test('cloned elements map back to the template source and can be edited', async ({ page }) => {
    await openCorpus(page, '31-template-deck.html');
    const h1 = canvas(page).locator('#t1');
    await h1.click();
    await expect.poll(async () => (await selectInfo(page))?.runtime).toBe(false); // the selection arrives over the port, not synchronously
    await h1.dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true); // editing starts once the shell has answered
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<h1 id="t1">Erste Folie!</h1>');
  });
});

test.describe('inline SVG drawings', () => {
  const SVG = '32-svg-drawing.html';

  test('double-click on drawing text edits only that text', async ({ page }) => {
    await openCorpus(page, SVG);
    const t = canvas(page).locator('#card-title');
    await t.dblclick();
    await page.keyboard.press('End');
    await page.keyboard.type(' & mehr');
    await page.keyboard.press('Enter');
    await expect.poll(() => source(page)).toContain('font-size="16">Von außen &amp; mehr</text>');
    const s = await source(page);
    expect(s).toContain('<text id="card-note" x="16" y="56" class="note">Gesichter &amp; Stimmen</text>');
  });

  test('a click on a shape selects its card; dragging writes translate in drawing units', async ({ page }) => {
    await setSnapPrefs(page, { grid: false, objects: false });
    await openCorpus(page, SVG);
    const bg = canvas(page).locator('#card-bg');
    await bg.click({ position: { x: 150, y: 5 } });
    await expect.poll(async () => (await selectInfo(page))?.tag).toBe('g');
    const box = (await bg.boundingBox())!;
    await page.mouse.move(box.x + 150, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 150 + 40, box.y + 5 + 20, { steps: 6 });
    await page.mouse.up();
    // the viewBox is scaled 2x on screen (960px for 480 units): 40px -> 20 units, 20px -> 10 units
    await expect.poll(() => source(page)).toMatch(/<g id="card" transform="translate\(40,40\)" style="translate: 20px 10px;?">/);
  });
});

test.describe('undo / redo / save', () => {
  test('several edits then undo all gives the exact original bytes; redo re-applies', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    // 1: text
    await canvas(page).locator('#title').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Title!</div>');
    // 2: colour
    await canvas(page).locator('#rect').click();
    // the panel is rebuilt for #rect once the selection has arrived over the port; until then it still shows #title's fields
    await expect(page.locator('#props .sel-head')).toContainText('#rect');
    const bg = page.locator('#props input[data-prop="background-color"]');
    await bg.fill('#00ff00');
    await bg.press('Enter');
    // #rect declares its colour as `background: #4f46e5`: the colour is changed there, no background-color is added next to it
    await expect.poll(() => source(page)).toContain('height: 120px; background: #00ff00;"');
    expect(await source(page)).not.toContain('background-color');
    // 3: drag
    const box = (await canvas(page).locator('#rect').boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 30, box.y + 10, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => source(page)).toContain('left: 120px');
    const edited = await saveBytes(page);
    for (let i = 0; i < 3; i++) await page.getByTestId('undo').click();
    await expect.poll(async () => (await page.evaluate(() => (window as any).__wysiwyg.getBytes())).length).toBe(orig.length);
    const back = await saveBytes(page);
    expect(back.equals(orig)).toBe(true);
    for (let i = 0; i < 3; i++) await page.getByTestId('redo').click();
    await expect.poll(() => source(page)).toContain('left: 120px');
    const again = await saveBytes(page);
    expect(again.equals(edited)).toBe(true);
  });

  test('keyboard shortcuts: Ctrl+Z / Ctrl+Y inside the canvas', async ({ page }) => {
    await setSnapPrefs(page, { grid: false, objects: false });
    await openCorpus(page, DECK);
    const orig = await source(page);
    await canvas(page).locator('#rect').click();
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(() => source(page)).toContain('left: 110px');
    await page.keyboard.press('Control+z');
    await expect.poll(() => source(page)).toBe(orig);
    await page.keyboard.press('Control+y');
    await expect.poll(() => source(page)).toContain('left: 110px');
  });
});

test.describe('structure operations', () => {
  test('duplicate, reorder and delete via toolbar produce minimal source changes', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = await source(page);
    await canvas(page).locator('#rect').click();
    await page.getByTestId('duplicate').click();
    await expect.poll(() => source(page)).toContain('id="rect-copy"');
    const afterDup = await source(page);
    // only an insertion
    expect(afterDup.length).toBeGreaterThan(orig.length);
    expect(afterDup.replace(/\n  <div class="box shape" id="rect-copy"[^\n]*<\/div>/, '')).toBe(orig);
    await page.getByTestId('delete').click();
    await expect.poll(() => source(page)).toBe(orig);
  });

  test('add text box and image; delete undoable', async ({ page }) => {
    await openCorpus(page, DECK);
    await page.getByTestId('add-text').click();
    await expect.poll(() => source(page)).toContain('>New text</div>');
    await page.getByTestId('undo').click();
    await expect.poll(async () => (await source(page)).includes('New text')).toBe(false);
  });

  test('image replacement writes a new src and nothing else', async ({ page }) => {
    await openCorpus(page, DECK);
    const orig = corpusBytes(DECK);
    const { el } = elementById(DECK, 'logo');
    await canvas(page).locator('#logo').click();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const chooser = page.waitForEvent('filechooser');
    await canvas(page).locator('#logo').dblclick();
    (await chooser).setFiles({ name: 'p.png', mimeType: 'image/png', buffer: png });
    await expect.poll(() => source(page)).toContain('src="data:image/png;base64,iVBORw0KGgo');
    const saved = await saveBytes(page);
    expectWindowWithin(diffWindow(orig, saved), el.startTag.start, el.startTag.end);
  });

  test('layer tree drag and drop reorders siblings', async ({ page }) => {
    await openCorpus(page, DECK);
    const before = await source(page);
    const src = page.locator('#layers .layer-row', { hasText: '#note' });
    const dst = page.locator('#layers .layer-row', { hasText: '#title' });
    await src.dragTo(dst, { targetPosition: { x: 40, y: 2 } });
    await expect.poll(async () => (await source(page)) !== before).toBe(true);
    const s = await source(page);
    expect(s.indexOf('id="note"')).toBeLessThan(s.indexOf('id="title"'));
  });
});

test.describe('runtime-generated DOM', () => {
  test('script-created elements are marked read-only with an explanation', async ({ page }) => {
    await openCorpus(page, '03-gsap-deck.html');
    await canvas(page).locator('.ghost').click();
    await expect(page.getByTestId('runtime-note')).toBeVisible();
    await expect(page.getByTestId('runtime-note')).toContainText('does not exist in the file');
    const info = await selectInfo(page);
    expect(info.runtime).toBe(true);
    expect(info.movable).toBe(false);
    // dragging it changes nothing
    const box = (await canvas(page).locator('.ghost').boundingBox())!;
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 40, { steps: 4 });
    await page.mouse.up();
    expect(await page.evaluate(() => (window as any).__wysiwyg.isDirty())).toBe(false);
    await expect(page.getByTestId('st-runtime')).toContainText(/[1-9]\d* script-generated/);
  });

  test('edit mode shows the end state of CSS animations; preview mode runs scripts normally', async ({ page }) => {
    await openCorpus(page, '03-gsap-deck.html');
    const title = canvas(page).locator('.title').first();
    // opacity:0 + translateY(40px) in CSS; the script sets opacity=1 after a timeout (neutralised timers run immediately)
    await expect.poll(async () => await title.evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    await page.getByTestId('mode-preview').click();
    await page.waitForTimeout(500);
    const prev = page.frameLocator('iframe.canvas-frame');
    expect(await prev.locator('[data-wysiwyg-id]').count()).toBe(0);
    await expect(page.locator('#status')).toContainText('Preview');
    await page.getByTestId('mode-edit').click();
    await waitReady(page);
    expect(await canvas(page).locator('[data-wysiwyg-id]').count()).toBeGreaterThan(5);
  });
});

test.describe('code view', () => {
  test('canvas selection highlights the element source; code caret selects the element', async ({ page }) => {
    await openCorpus(page, DECK);
    await page.getByTestId('view-split').click();
    await canvas(page).locator('#note').click();
    await expect(page.locator('.cm-el-start').first()).toContainText('id="note"');
    // click into the title line of the code view
    await page.locator('.cm-line', { hasText: 'id="rect"' }).first().click({ position: { x: 300, y: 5 } });
    await expect.poll(async () => (await page.evaluate(() => (window as any).__wysiwyg.editor.selectedEl?.attrs.get('id')?.value))).toBe('rect');
    await expect(page.locator('#layers .layer-row.sel')).toContainText('#rect');
  });

  test('typing in the code view patches the source and re-renders the canvas', async ({ page }) => {
    await openCorpus(page, DECK);
    await page.getByTestId('view-split').click();
    const line = page.locator('.cm-line', { hasText: 'Absolute Title' }).first();
    await line.click();
    // End/ArrowLeft depend on how lineWrapping wraps the long style attribute at this viewport, so place the caret by offset
    await page.evaluate(() => {
      const view = (window as any).__wysiwyg.codeView;
      const pos = view.state.doc.toString().indexOf('Absolute Title</div>') + 'Absolute Title'.length;
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    await page.keyboard.type('XX');
    await expect.poll(() => source(page)).toContain('XX</div>');
    await expect(canvas(page).locator('#title')).toContainText('XX', { timeout: 10_000 });
    // Ctrl+Z in the code view is the global patch-level undo
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await source(page)).includes('XX')).toBe(false);
  });
});

test.describe('safety', () => {
  test('the edited document cannot reach the shell', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('shell-secret', 'yes'));
    await openCorpus(page, DECK);
    const res = await canvas(page).locator('body').evaluate(() => {
      const out: Record<string, string> = {};
      try { out.doc = String((window.parent as any).document.title); } catch (e) { out.doc = 'blocked:' + (e as Error).name; }
      try { out.wys = String((window.top as any).__wysiwyg); } catch (e) { out.wys = 'blocked:' + (e as Error).name; }
      // storage in the canvas is a private in-memory stand-in (pages that use localStorage must not crash): it shows
      // nothing of the shell's storage and nothing written to it arrives there
      try { out.ls = String(localStorage.getItem('shell-secret')) + ':' + localStorage.length; localStorage.setItem('from-doc', '1'); sessionStorage.setItem('from-doc', '1'); } catch (e) { out.ls = 'threw:' + (e as Error).name; }
      try { out.cookie = String(document.cookie); } catch (e) { out.cookie = 'blocked:' + (e as Error).name; }
      out.origin = String(location.origin);
      return out;
    });
    expect(res.doc).toMatch(/blocked:SecurityError/);
    expect(res.wys).toMatch(/blocked:SecurityError/);
    expect(res.ls).toBe('null:0');
    expect(res.cookie).toMatch(/blocked:SecurityError/);
    expect(res.origin).toBe('null');
    expect(await page.evaluate(() => [localStorage.getItem('shell-secret'), localStorage.getItem('from-doc'), sessionStorage.getItem('from-doc')])).toEqual(['yes', null, null]);
  });

  test('forged / malformed messages from the document are ignored', async ({ page }) => {
    await openCorpus(page, DECK);
    const before = await source(page);
    await canvas(page).locator('body').evaluate(() => {
      const p = window.parent;
      p.postMessage({ type: 'hello', token: 'wrong' }, '*');
      p.postMessage({ type: 'style', id: 7, props: { left: '1px' } }, '*');
      p.postMessage('garbage', '*');
      p.postMessage({ type: 'text-commit', id: 7, items: [{ t: 's', v: 'PWNED' }] }, '*');
    });
    await page.waitForTimeout(400);
    expect(await source(page)).toBe(before);
    // unknown port messages are also dropped: the only channel is the private MessagePort
    expect(await page.evaluate(() => (window as any).__wysiwyg.isDirty())).toBe(false);
  });

  test('malformed markup: ambiguous elements are read-only, file untouched', async ({ page }) => {
    await openCorpus(page, '08-malformed.html');
    await expect(page.getByTestId('toast').first()).toBeVisible();
    const saved = await saveBytes(page);
    expect(saved.equals(corpusBytes('08-malformed.html'))).toBe(true);
  });
});

test.describe('reveal-style and user decks', () => {
  test('reveal-style deck: slide navigation shows other slides and text edit works on a vertical slide', async ({ page }) => {
    await openCorpus(page, '01-reveal-deck.html');
    await expect(page.locator('#slides .slide-row')).toHaveCount(4);
    await page.locator('#slides .slide-row', { hasText: 'Highlights' }).first().click();
    await expect(canvas(page).locator('h2', { hasText: 'Highlights' })).toBeVisible();
    await canvas(page).locator('h2', { hasText: 'Highlights' }).dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type(' 2026');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<h2>Highlights 2026</h2>');
  });

  test('the user-supplied presentation (if present) opens, navigates, edits and saves minimally', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    const name = 'user/praesentation-tdot.html';
    await openCorpus(page, name);
    const orig = corpusBytes(name);
    const n = await page.locator('#slides .slide-row').count();
    expect(n).toBeGreaterThanOrEqual(10);
    await page.locator('#slides .slide-row').nth(1).click();
    const h2 = canvas(page).locator('.slide.is-active h2').first();
    await expect(h2).toBeVisible();
    await h2.dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).not.toBe(orig.toString());
    const saved = await saveBytes(page);
    const w = diffWindow(orig, saved)!;
    expect(w.endB - w.start).toBeLessThanOrEqual(1); // exactly one character inserted
    expect(w.endA).toBe(w.start);
  });

  test('Interact switches module tabs so Modul 2 and 3 can be edited', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    await openCorpus(page, 'user/praesentation-tdot.html');
    await page.locator('#slides .slide-row', { hasText: 'Drei Module' }).first().click();
    const m2 = canvas(page).locator('.mod-panel').nth(1);
    await expect(m2).toBeHidden();
    // without Interact the click is swallowed (selects the tab only)
    await canvas(page).locator('.mod-tab').nth(1).click();
    await expect(m2).toBeHidden();
    await page.getByTestId('interact').click();
    await canvas(page).locator('.mod-tab').nth(1).click();
    await expect(m2).toBeVisible();
    await m2.locator('li', { hasText: 'Datenklassifizierung' }).dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<li>Datenklassifizierung!</li>');
    // the clicked tab is replayed after the canvas reloads
    await page.getByTestId('view-split').click();
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await source(page)).includes('Datenklassifizierung!')).toBe(false);
    await expect(m2).toBeVisible();
  });

  test('Play runs the page, Pause freezes it for editing, Stop returns to the edit view', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    await openCorpus(page, 'user/praesentation-tdot.html');
    await page.locator('#slides .slide-row', { hasText: 'Drei Module' }).first().click();
    await page.getByTestId('live-toggle').click();
    await expect(page.getByTestId('live-toggle')).toContainText('Pause');
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.canvasReady === true);
    // playing: the page navigates itself and reacts to clicks
    await canvas(page).locator('.mod-tab').nth(2).click();
    await expect(canvas(page).locator('.mod-panel').nth(2)).toBeVisible();
    await page.getByTestId('live-toggle').click(); // pause
    await expect(page.getByTestId('live-toggle')).toContainText('Resume');
    // paused: CSS animations stand still
    const running = await canvas(page).locator('body').evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
    expect(running).toBe(0);
    // paused: clicks select instead of reaching the page
    await canvas(page).locator('.mod-tab').nth(0).click();
    await expect(canvas(page).locator('.mod-panel').nth(2)).toBeVisible();
    const li = canvas(page).locator('.mod-panel').nth(2).locator('li', { hasText: 'Planung' });
    await li.dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Projekten!</li>');
    await expect(page.getByTestId('live-toggle')).toContainText('Resume'); // a text edit does not end the live view
    await page.getByTestId('live-stop').click();
    await expect(page.getByTestId('live-toggle')).toContainText('Play');
  });

  test('a script-written number (0 -> 57 %) can be changed at its source', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    await openCorpus(page, 'user/praesentation-tdot.html');
    await page.locator('#slides .slide-row', { hasText: 'kein Zukunftsthema' }).first().click();
    // frozen edit view shows the placeholder 0: the dialog opens empty
    await canvas(page).locator('#pct57').dblclick();
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sv-dialog')).toBeHidden();
    // play, pause at the end value: the dialog opens with 57 prefilled
    await page.getByTestId('live-toggle').click();
    await page.waitForTimeout(3000);
    await page.getByTestId('live-toggle').click();
    await canvas(page).locator('#pct57').dblclick();
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('57');
    await expect(page.getByTestId('sv-list').locator('.sv-row')).toHaveCount(2);
    await page.getByTestId('sv-new').fill('62');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain('Math.round(62*e)');
    expect(await source(page)).toContain('326.7*(1-.62)');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toContain('Math.round(57*e)');
  });

  test('a script-typed text (the cat prompt) can be changed at its source', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    await openCorpus(page, 'user/praesentation-tdot.html');
    await page.locator('#slides .slide-row', { hasText: 'ehrliches Experiment' }).first().click();
    await page.getByTestId('live-toggle').click(); // play: the page types the prompt itself
    await expect(canvas(page).locator('#typed')).toContainText('Katze mit 4 Beinen.', { timeout: 15_000 });
    await page.getByTestId('live-toggle').click(); // pause
    await canvas(page).locator('#typed').dblclick();
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue(/Katze mit 4 Beinen/);
    await expect(page.getByTestId('sv-list').locator('.sv-row')).toHaveCount(1);
    await page.getByTestId('sv-new').fill('Zeichne einen Hund mit "4" Beinen.');
    await page.getByTestId('sv-apply').click();
    await expect.poll(() => source(page)).toContain(`const txt = 'Zeichne einen Hund mit "4" Beinen.';`);
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toContain('Katze mit 4 Beinen.');
  });
});
