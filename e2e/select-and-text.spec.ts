import { test, expect, type Page } from '@playwright/test';
import { canvas, corpusBytes, openCorpus, source } from './helpers';

// Selecting elements and editing their text on patterns that generated decks use all the time:
// boxes made of <span>/<a>, text next to script-made icons, headlines a script splits into words,
// counters with their value in a data attribute, hidden notes. Offline fixture: corpus/40-select-and-text.html.
const F = '40-select-and-text.html';
const ORIG = corpusBytes(F).toString('utf8');

const editing = (page: Page) => page.evaluate(() => (window as any).__wysiwyg.editor.editingText as boolean);
const waitEditing = (page: Page) => page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
const selected = (page: Page) => page.evaluate(() => {
  const e = (window as any).__wysiwyg.editor.selectedEl;
  return e ? (e.attrs.get('id')?.value ?? e.tag) : null;
});
const toasts = (page: Page) => page.locator('#toasts');
async function selectSource(page: Page, htmlId: string) {
  await page.evaluate((hid) => {
    const ed = (window as any).__wysiwyg.editor;
    const el = ed.doc.map.els.find((e: any) => !e.implicit && e.attrs.get('id')?.value === hid);
    ed.selectById(el.id, 'tree');
  }, htmlId);
}
/** Select `word` inside the first text node of `sel` that contains it (as a user would by double-clicking the word). */
async function selectWord(page: Page, sel: string, word: string) {
  await canvas(page).locator(sel).evaluate((root, w) => {
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = tw.nextNode())) {
      const i = (n as Text).data.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i); r.setEnd(n, i + w.length);
      const s = getSelection()!;
      s.removeAllRanges(); s.addRange(r);
      return;
    }
    throw new Error('word not found: ' + w);
  }, word);
}
/** The one changed stretch between the original file and the current source. */
async function change(page: Page) {
  const now = await source(page);
  let s = 0;
  while (s < ORIG.length && s < now.length && ORIG[s] === now[s]) s++;
  let a = ORIG.length, b = now.length;
  while (a > s && b > s && ORIG[a - 1] === now[b - 1]) { a--; b--; }
  return { removed: ORIG.slice(s, a), inserted: now.slice(s, b) };
}

test.describe('what a click selects', () => {
  test('boxes made of inline tags are selected themselves; words in a sentence select the sentence', async ({ page }) => {
    await openCorpus(page, F);
    const c = canvas(page);
    for (const [target, want] of [
      ['#barval', 'barval'],   // <span> with display:block next to a block
      ['#badge', 'badge'],     // inline-block badge in a table cell
      ['#pill', 'pill'],       // plain inline, but with border and padding
      ['#rval', 'rval'],       // <span> next to a block sibling
      ['#when', 'when'],       // <time> above a heading
      ['#cta', 'cta'],         // button-like link directly in a section
      ['#count', 'count'],     // counter: carries data-target
      ['#bold', 'para'],       // <b> inside a sentence -> the paragraph
      ['#link', 'para'],
      ['#grad', 'title'],      // coloured part of a headline -> the headline
    ] as const) {
      await c.locator(target).click();
      await expect.poll(() => selected(page), target).toBe(want);
    }
  });

  test('Delete on a badge removes the badge, not the cell around it', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#badge').click();
    await expect.poll(() => selected(page)).toBe('badge');
    await page.keyboard.press('Delete');
    await expect.poll(() => source(page)).toContain('<td id="cell"></td>');
    expect(await source(page)).toContain('<span class="pill" id="pill">Beta</span>');
  });

  test('a drag that starts on a full-view background does not move it', async ({ page }) => {
    await openCorpus(page, F);
    const fb = (await page.locator('iframe.canvas-frame').boundingBox())!;
    const x = fb.x + fb.width - 40, y = fb.y + fb.height - 60; // right of <main>: only the background is there
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 50, y - 40, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => selected(page)).toBe('bg');
    await expect(toasts(page)).toContainText('fills the whole view');
    expect(await source(page)).toBe(ORIG);
    // the keyboard still moves it on purpose
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => source(page)).toContain('<div id="bg" style="left: 1px;');
  });
});

test.describe('text in boxes made of inline tags', () => {
  for (const [target, word, typed, removed, inserted] of [
    ['#barval', '72,0', '75,0', '2', '5'],
    ['#rval', '17,9', '16,0', '7,9', '6,0'],
    ['#when', '15', '20', '15', '20'],
    ['#cta', 'öffnen', 'lesen', 'öffn', 'les'],
    ['#badge', 'Firmen', 'Team', 'Firmen', 'Team'],
  ] as const) {
    test(`double-click on ${target} edits its text`, async ({ page }) => {
      await openCorpus(page, F);
      await canvas(page).locator(target).dblclick();
      await waitEditing(page);
      await selectWord(page, target, word);
      await page.keyboard.type(typed);
      await page.keyboard.press('Escape');
      await expect.poll(async () => (await change(page)).inserted).toBe(inserted);
      expect((await change(page)).removed).toBe(removed);
    });
  }

  test('double-click in the middle of a short one-line text starts editing (no resize handle in the way)', async ({ page }) => {
    await openCorpus(page, F);
    const box = (await canvas(page).locator('#short').boundingBox())!;
    expect(box.height).toBeLessThan(18);
    // two separate clicks in the centre, as a person does: the first one selects and draws the handles
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => selected(page)).toBe('short');
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await waitEditing(page);
    await page.keyboard.press('End');
    await page.keyboard.type(' netto');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('id="short">EBIT-Marge netto</div>');
    // the handles of a short box lie around it, not on it
    const h = await canvas(page).locator('#short').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const host = [...document.querySelectorAll('[data-wysiwyg-ui]')].find((n) => n.shadowRoot)!;
      const shown = [...host.shadowRoot!.querySelectorAll('.h')].filter((d) => d.getBoundingClientRect().width > 0);
      if (shown.length !== 8) throw new Error('expected 8 visible handles, got ' + shown.length);
      return shown.filter((d) => {
        const b = d.getBoundingClientRect();
        return b.width > 0 && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top;
      }).length;
    });
    expect(h).toBe(0);
  });
});

test.describe('text a script re-arranged', () => {
  test('text next to an icon that a script replaced (attributes moved over) is edited; the icon tag stays', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#who').dblclick({ position: { x: 120, y: 8 } });
    await waitEditing(page);
    await selectWord(page, '#who', 'Kaya');
    await page.keyboard.type('Öztürk');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<span class="who" id="who"><i data-icon="user"></i> Moderation: Selin Öztürk</span>');
    expect(await change(page)).toEqual({ removed: 'Kaya', inserted: 'Öztürk' });
  });

  test('text next to an icon a script swapped for a new element is edited', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#room').dblclick({ position: { x: 60, y: 8 } });
    await waitEditing(page);
    await selectWord(page, '#room', '4.12');
    await page.keyboard.type('2.01');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<span class="room" id="room"><i data-swap="pin"></i> Raum 2.01</span>');
  });

  test('a headline split into word spans is edited; the new text goes to the file and is split again', async ({ page }) => {
    await openCorpus(page, F);
    const word = canvas(page).locator('#split .word span').nth(2);
    await expect(word).toHaveText('ganzer');
    await word.dblclick();
    await waitEditing(page);
    await selectWord(page, '#split', 'ganzer');
    await page.keyboard.type('breiter');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<h2 id="split" data-split>Wachstum auf breiter Linie</h2>');
    expect(await change(page)).toEqual({ removed: 'ganz', inserted: 'breit' });
    await expect(canvas(page).locator('#split .word span').nth(2)).toHaveText('breiter');
    await expect(toasts(page)).not.toContainText('calculated');
  });

  test('a quote split into one block per sentence keeps the space between the sentences', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#quote .line').nth(1).dblclick();
    await waitEditing(page);
    await selectWord(page, '#quote', 'Dach');
    await page.keyboard.type('Balkon');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<blockquote id="quote" data-lines>Energie kostet mehr. Ihr Balkon kann helfen.</blockquote>');
  });

  test('code coloured by a highlighter is edited in the file\'s plain text', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#code .hl-number').first().dblclick();
    await waitEditing(page);
    await selectWord(page, '#code', '0.01');
    await page.keyboard.type('0.05');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<code id="code">opt = SGD(lr=0.05, momentum=0.9)</code>');
    expect(await change(page)).toEqual({ removed: '1', inserted: '5' });
  });
});

test.describe('values a script fills in', () => {
  test('a counter placeholder is not typed over: its data attribute is offered instead', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#count').dblclick();
    await expect(toasts(page)).toContainText('data-target');
    await expect(toasts(page)).toContainText('48.6');
    expect(await editing(page)).toBe(false);
    await expect.poll(() => selected(page)).toBe('count');
    // the attribute is right there in the panel
    const field = page.locator('#props input[data-attr="data-target"]');
    await expect(field).toHaveValue('48.6');
    await field.fill('52.1');
    await field.press('Enter');
    await expect.poll(() => source(page)).toContain('data-target="52.1">0</span> Mio. €');
  });

  test('a counter that is the whole text of its element (no id, found through data-count)', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#lone').dblclick();
    await expect(toasts(page)).toContainText('data-count');
    expect(await editing(page)).toBe(false);
    expect(await source(page)).toBe(ORIG);
  });

  test('the text around a counter stays editable, the counter itself is left alone', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#kv').dblclick({ position: { x: 70, y: 14 } }); // on "Mio. €"
    await waitEditing(page);
    expect(await canvas(page).locator('#count').getAttribute('contenteditable')).toBe('false');
    await selectWord(page, '#kv', 'Mio.');
    await page.keyboard.type('Tsd.');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<span class="count" id="count" data-target="48.6">0</span> Tsd. €</div>');
  });

  test('typed text that comes from an attribute points to that attribute', async ({ page }) => {
    await openCorpus(page, F);
    await expect(canvas(page).locator('#typed')).toHaveText('Rekordquartal bei Umsatz');
    await canvas(page).locator('#typed').dblclick();
    // the element with the attribute is selected (the attribute is in the panel) and the script value dialog
    // names the attribute as the place to change: the new text is typed there
    await expect(page.getByTestId('sv-dialog')).toBeVisible();
    await expect(page.getByTestId('sv-search')).toHaveValue('Rekordquartal bei Umsatz');
    const row = page.getByTestId('sv-list').locator('.sv-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('attribute');
    await expect(row).toContainText('data-typewriter');
    await expect(page.locator('#props input[data-attr="data-typewriter"]')).toHaveValue('Rekordquartal bei Umsatz');
    expect(await editing(page)).toBe(false);
    expect(await source(page)).toBe(ORIG);
    await page.getByTestId('sv-new').fill('Starkes Quartal');
    await page.getByTestId('sv-apply').click();
    await expect.poll(async () => change(page)).toEqual({ removed: 'Rekordquartal bei Umsatz', inserted: 'Starkes Quartal' });
    await expect(canvas(page).locator('#typed')).toHaveText('Starkes Quartal');
  });
});

test.describe('whitespace and line breaks', () => {
  test('editing the end of an inline element keeps the line break and indentation behind it', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#grad').dblclick();
    await waitEditing(page);
    await selectWord(page, '#title', 'alltag');
    await page.keyboard.type('welt');
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await change(page)).inserted).toBe('welt');
    expect((await change(page)).removed).toBe('alltag');
    expect(await source(page)).toContain('id="grad">Arbeitswelt</span>\n    </h1>');
  });

  test('replacing a word keeps the space in front of a following element', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#agenda').dblclick({ position: { x: 20, y: 8 } });
    await waitEditing(page);
    await selectWord(page, '#agenda', 'Region');
    await page.keyboard.type('Märkten');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('Umsatz nach Märkten <span class="time" id="dur">10 min</span>');
  });

  test('typing at the end keeps the file\'s trailing line break', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#hw').dblclick();
    await waitEditing(page);
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Due 23:59.');
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await change(page)).inserted).toBe(' Due 23:59.');
    expect((await change(page)).removed).toBe('');
  });

  test('a space the user can see can still be deleted', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#para').dblclick({ position: { x: 5, y: 8 } });
    await waitEditing(page);
    // caret right before <b>, Backspace removes the visible space after "Ein"
    await canvas(page).locator('#para').evaluate((p) => {
      const t = p.firstChild as Text;
      const r = document.createRange();
      r.setStart(t, t.data.length); r.collapse(true);
      const s = getSelection()!; s.removeAllRanges(); s.addRange(r);
    });
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<p id="para">Ein<b id="bold">fetter</b>');
  });

  test('Enter in a pre-wrap block writes a newline, not a <br>', async ({ page }) => {
    await openCorpus(page, F);
    await canvas(page).locator('#prompt').dblclick();
    await waitEditing(page);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Bitte freundlich & knapp.');
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Kurz.');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<pre id="prompt">Schreibe eine Mail.\nKurz.\nVorschlag für Donnerstag.\nBitte freundlich &amp; knapp.</pre>');
    expect(await source(page)).not.toContain('<br');
  });
});

test.describe('text that is not visible where it is', () => {
  test('hidden speaker notes are shown in a note box while they are edited, and the typing is saved', async ({ page }) => {
    await openCorpus(page, F);
    await selectSource(page, 'notes');
    await page.getByTestId('edit-text').click();
    await waitEditing(page);
    const notes = canvas(page).locator('#notes');
    await expect(notes).toBeVisible();
    await expect(toasts(page)).toContainText('hidden on the page');
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Danach Fragen.');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('id="notes">Begrüßung, kurz auf die Agenda verweisen. Danach Fragen.</aside>');
    await expect(notes).toBeHidden();
    expect(await notes.getAttribute('style') ?? '').toBe('');
    expect((await change(page)).removed).toBe('');
  });

  test('text an animation has not shown yet becomes visible while it is edited', async ({ page }) => {
    await openCorpus(page, F);
    const p = canvas(page).locator('#faded');
    expect(await p.evaluate((e) => getComputedStyle(e).opacity)).toBe('0');
    await p.dblclick();
    await waitEditing(page);
    await expect(toasts(page)).toContainText('invisible at this moment');
    expect(await p.evaluate((e) => getComputedStyle(e).opacity)).toBe('1');
    await selectWord(page, '#faded', '27');
    await page.keyboard.type('31');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('id="faded">+31 % mehr Abschlüsse</p>');
    expect(await p.evaluate((e) => getComputedStyle(e).opacity)).toBe('0');
  });
});

test.describe('text in drawings', () => {
  test('a label under a line of the drawing is found by the double-click', async ({ page }) => {
    await openCorpus(page, F);
    const box = (await canvas(page).locator('#svglabel').boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    // the line is painted over the label: it is what the pointer hits
    expect(await canvas(page).locator('#svglabel').evaluate((e) => {
      const r = e.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id ?? null;
    })).toBe('wire');
    await page.mouse.dblclick(x, y);
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Event Bus');
    await page.keyboard.press('Enter');
    await expect.poll(() => source(page)).toContain('fill="#ffffff">Event Bus</text>');
  });

  test('Escape finishes a drawing text and keeps it, like any other text; Ctrl+Z takes it back', async ({ page }) => {
    await openCorpus(page, F);
    await selectSource(page, 'svglabel');
    await page.getByTestId('edit-text').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Streams');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('fill="#ffffff">Streams</text>');
    await page.getByTestId('undo').click();
    await expect.poll(() => source(page)).toBe(ORIG);
  });
});
