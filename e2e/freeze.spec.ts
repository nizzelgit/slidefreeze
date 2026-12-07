import { test, expect, type Page } from '@playwright/test';
import { openCorpus, canvas, source, saveBytes, corpusBytes, hasCorpus } from './helpers';

// The page clock: edit mode fast-forwards the page to its end state and freezes it there; Play/Pause runs it on a
// virtual clock that Pause stops and Resume continues without a jump. Fixture: corpus/35-freeze-clock.html.
const FIX = '35-freeze-clock.html';

/** Everything in the fixture that moves with time, read inside the canvas. */
async function sample(page: Page) {
  return canvas(page).locator('body').evaluate(() => {
    const g = (id: string) => document.getElementById(id)!;
    const svg = g('smil') as unknown as SVGSVGElement;
    const a1 = g('aud1') as HTMLAudioElement;
    const a2 = g('aud2') as HTMLAudioElement;
    return {
      count: g('count').textContent,
      ticks: g('ticks').textContent,
      typed: g('typed').textContent,
      frames: g('frames').textContent,
      perfText: Number(g('perf').textContent),
      dateText: Number(g('date').textContent),
      nowText: Number(g('now').textContent),
      perf: performance.now(),
      dateNow: Date.now(),
      newDate: new Date().getTime(),
      dateFn: Date(),
      timeline: document.timeline.currentTime as number,
      css: getComputedStyle(g('css')).transform,
      waapi: getComputedStyle(g('waapi')).transform,
      late: getComputedStyle(g('late')).transform,
      late2: getComputedStyle(g('late2')).transform,
      smil: svg.getCurrentTime(),
      smilPaused: svg.animationsPaused(),
      audioTime: a1.currentTime,
      audioPaused: a1.paused,
      audio2Paused: a2.paused,
      pending: g('pending').textContent,
      running: document.getAnimations().filter((a) => a.playState === 'running').length,
    };
  });
}

/** The values that must not change while the clock stands still. */
function frozenPart(s: Awaited<ReturnType<typeof sample>>) {
  const { count, ticks, typed, frames, perfText, dateText, nowText, perf, dateNow, newDate, dateFn, timeline, css, waapi, late, late2, smil, audioTime, pending } = s;
  return { count, ticks, typed, frames, perfText, dateText, nowText, perf, dateNow, newDate, dateFn, timeline, css, waapi, late, late2, smil, audioTime, pending };
}

/** Edit mode: wait until the fast-forward is over and the page stands still. */
async function waitSettled(page: Page) {
  await expect.poll(async () => {
    const a = await sample(page);
    await page.waitForTimeout(300);
    const b = await sample(page);
    return a.frames === b.frames && a.perf === b.perf && a.ticks === b.ticks && b.smilPaused; // SMIL is stopped when the fast-forward ends
  }, { timeout: 15_000 }).toBe(true);
}

test.describe('page clock', () => {
  test('edit mode fast-forwards timers and frames to their end state, then stands still', async ({ page }) => {
    await openCorpus(page, FIX);
    await waitSettled(page);
    const s = await sample(page);
    // interval-driven counter and typing effect reach their real end value
    expect(s.count).toBe('20');
    expect(s.typed).toBe('Typed to the very end.');
    // string timer, timer created inside a timer, error isolation
    const c = canvas(page);
    await expect(c.locator('#str')).toHaveText('string ran');
    await expect(c.locator('#order')).toHaveText('abc');
    await expect(c.locator('#iso')).toHaveText('still running');
    // endless loops ran ahead (far more than the real time that passed) and then stopped
    expect(Number(s.ticks)).toBeGreaterThan(8);
    expect(s.perfText).toBeGreaterThan(3000);
    // performance.now, new Date() and Date.now advanced together
    expect(Math.abs(s.dateText - s.perfText)).toBeLessThanOrEqual(2);
    expect(Math.abs(s.nowText - s.perfText)).toBeLessThanOrEqual(2);
    // frozen: all clocks read the same twice, SMIL stands still too
    await page.waitForTimeout(500);
    const t = await sample(page);
    expect(frozenPart(t)).toEqual(frozenPart(s));
    expect(t.smilPaused).toBe(true);
    expect(t.smil * 1000).toBeGreaterThan(t.perf - 2000); // SMIL stands at the time the stopped clock shows
    expect(t.timeline).toBe(t.perf);
    // nothing of this is saved
    expect((await saveBytes(page)).equals(corpusBytes(FIX))).toBe(true);
  });

  test('Interact: the delayed reaction to a click is fast-forwarded in edit mode', async ({ page }) => {
    await openCorpus(page, FIX);
    await waitSettled(page);
    await page.getByTestId('interact').click();
    await canvas(page).locator('#later').click();
    await expect(canvas(page).locator('#laterOut')).toHaveText('done', { timeout: 5000 });
    expect(await page.evaluate(() => (window as any).__wysiwyg.isDirty())).toBe(false);
  });

  test('the virtual Date keeps the native Date behaviour', async ({ page }) => {
    await openCorpus(page, FIX);
    for (const live of [false, true]) {
      if (live) {
        await page.getByTestId('live-toggle').click();
        await page.waitForFunction(() => (window as any).__wysiwyg.editor.canvasReady === true);
      }
      const r = await canvas(page).locator('body').evaluate(() => {
        class Sub extends Date { tag() { return 'sub'; } }
        const sub = new Sub(2020, 0, 2);
        const noArgs = new Sub();
        const rc = Reflect.construct(Date, [0]) as Date;
        const now = new Date();
        return {
          args: new Date(2020, 0, 1, 12, 30).getFullYear() === 2020 && new Date(0).getTime() === 0 && new Date('2020-01-01T00:00:00Z').getTime() === 1577836800000,
          utc: Date.UTC(2020, 0, 1) === 1577836800000,
          parse: Date.parse('2020-01-01T00:00:00Z') === 1577836800000,
          instance: now instanceof Date && Object.prototype.toString.call(now) === '[object Date]' && now.constructor === Date,
          proto: Object.getPrototypeOf(now) === Date.prototype && typeof Date.prototype.getTime === 'function',
          meta: Date.name === 'Date' && Date.length === 7 && typeof Date === 'function',
          sub: sub instanceof Sub && sub instanceof Date && sub.tag() === 'sub' && sub.getDate() === 2 && Math.abs(noArgs.getTime() - Date.now()) < 1000,
          reflect: rc instanceof Date && rc.getTime() === 0,
          fn: typeof Date() === 'string' && !isNaN(Date.parse(Date())),
          invalid: isNaN(new Date('nope').getTime()) && isNaN(new Date(undefined as unknown as number).getTime()),
          consistent: Math.abs(new Date().getTime() - Date.now()) < 50 && Number.isInteger(Date.now()),
        };
      });
      expect(r).toEqual({ args: true, utc: true, parse: true, instance: true, proto: true, meta: true, sub: true, reflect: true, fn: true, invalid: true, consistent: true });
    }
  });

  test('Pause freezes every clock, Resume continues without a jump', async ({ page }) => {
    await openCorpus(page, FIX);
    await page.getByTestId('live-toggle').click(); // play
    await expect(page.getByTestId('live-toggle')).toContainText('Pause');
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.canvasReady === true);
    await page.waitForTimeout(1200);
    const playing = await sample(page);
    expect(playing.running).toBeGreaterThan(0);
    expect(playing.smilPaused).toBe(false);
    const audioPlayed = !playing.audioPaused;
    // a Web Audio context the page runs
    const ctxState = () => canvas(page).locator('body').evaluate(() => { const c = (window as any).__ctx as AudioContext; return { state: c.state, time: c.currentTime }; });
    await canvas(page).locator('body').evaluate(async () => {
      const c = new AudioContext();
      (window as any).__ctx = c;
      const o = c.createOscillator(), g = c.createGain();
      g.gain.value = 0;
      o.connect(g).connect(c.destination);
      o.start();
      await c.resume().catch(() => {});
    });
    const ctxRunning = (await ctxState()).state === 'running';

    const tPause = Date.now();
    await page.getByTestId('live-toggle').click(); // pause
    await expect(page.getByTestId('live-toggle')).toContainText('Resume');
    await page.waitForTimeout(100);
    const a = await sample(page);
    await page.waitForTimeout(1500);
    const b = await sample(page);
    // sampled twice while paused: identical
    expect(frozenPart(b)).toEqual(frozenPart(a));
    expect(b.running).toBe(0);
    expect(b.smilPaused).toBe(true);
    expect(b.audioPaused).toBe(true);
    expect(b.audio2Paused).toBe(true);
    if (ctxRunning) {
      const s1 = await ctxState();
      await page.waitForTimeout(300);
      expect(s1.state).toBe('suspended');
      expect(await ctxState()).toEqual(s1);
    }

    // what the page starts while paused does not run on: animations, timers, frames, media
    await canvas(page).locator('body').evaluate(() => {
      const g = (id: string) => document.getElementById(id)!;
      g('late').classList.add('go');
      g('late2').animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(300px)' }], { duration: 2000 });
      setTimeout(() => { g('pending').textContent = 'ran'; }, 0);
      requestAnimationFrame(() => { g('pending').setAttribute('data-raf', '1'); });
      void (g('aud2') as HTMLAudioElement).play().catch(() => {});
    });
    await page.waitForTimeout(150);
    const c1 = await sample(page);
    await page.waitForTimeout(700);
    const c2 = await sample(page);
    expect(frozenPart(c2)).toEqual(frozenPart(c1));
    expect(c2.pending).toBe('-');
    expect(c2.running).toBe(0);
    expect(c2.audio2Paused).toBe(true);
    expect(frozenPart(c2).perf).toBe(b.perf);
    // a script that busy-waits on the stopped clock does not hang the editor
    const waited = await canvas(page).locator('body').evaluate(() => { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 30) n++; return n; });
    expect(waited).toBeGreaterThan(0);

    // a text edit while paused lands in the source and keeps the paused view
    await canvas(page).locator('#title').dblclick();
    await page.waitForFunction(() => (window as any).__wysiwyg.editor.editingText === true);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Escape');
    await expect.poll(() => source(page)).toContain('<h1 id="title">Freeze clock!</h1>');
    await expect(page.getByTestId('live-toggle')).toContainText('Resume');
    const d = await sample(page);
    expect(d.perf).toBe(b.perf);

    // resume: the clocks continue from where they stood, by the real time since Resume, not by the pause
    const tResume = Date.now();
    await page.getByTestId('live-toggle').click();
    await expect(page.getByTestId('live-toggle')).toContainText('Pause');
    await page.waitForTimeout(1000);
    const e = await sample(page);
    const sinceResume = Date.now() - tResume;
    const paused = tResume - tPause;
    expect(paused).toBeGreaterThan(sinceResume + 1000);
    for (const k of ['perf', 'dateNow', 'newDate', 'timeline'] as const) {
      const delta = e[k] - b[k];
      expect(delta, k).toBeGreaterThan(500);
      expect(delta, k).toBeLessThan(sinceResume + 250);
    }
    // the page's own stopwatches (rAF loop) did not jump either
    expect(e.dateText - b.dateText).toBeLessThan(sinceResume + 250);
    expect(e.perfText - b.perfText).toBeLessThan(sinceResume + 250);
    // everything Pause held runs again, things started while paused start now; what never played stays paused
    expect(e.pending).toBe('ran');
    expect(e.running).toBeGreaterThan(0);
    expect(e.smilPaused).toBe(false);
    expect(e.smil).toBeGreaterThan(b.smil);
    expect(e.late).not.toBe(c2.late);
    if (audioPlayed) expect(e.audioPaused).toBe(false);
    expect(e.audio2Paused).toBe(false); // play() called while paused starts on Resume
    if (ctxRunning) expect((await ctxState()).state).toBe('running');
    // syncing an animation to document.timeline works in virtual time (start times are converted)
    const synced = await canvas(page).locator('body').evaluate(() => {
      const an = document.getElementById('late2')!.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 10000 });
      an.startTime = document.timeline.currentTime;
      return [an.currentTime as number, (document.timeline.currentTime as number) - (an.startTime as number)];
    });
    expect(Math.abs(synced[0])).toBeLessThan(100);
    expect(Math.abs(synced[1])).toBeLessThan(100);
    await page.getByTestId('live-stop').click();
    await expect(page.getByTestId('live-toggle')).toContainText('Play');
  });

  test('the user deck still shows its end state in edit mode', async ({ page }) => {
    test.skip(!hasCorpus('user/praesentation-tdot.html'), 'no user file in corpus/user');
    await openCorpus(page, 'user/praesentation-tdot.html');
    await page.locator('#slides .slide-row', { hasText: 'Drei Module' }).first().click();
    await page.waitForTimeout(2500); // past the end of the fast-forward
    const shown = canvas(page).locator('[data-wysiwyg-current]');
    await expect(shown).toHaveCount(1);
    await expect(shown).toContainText('Drei Module');
    expect(await shown.evaluate((e) => e.classList.contains('is-active'))).toBe(true);
    // reveal animations show their end state, the clock stands still
    const rv = await shown.locator('.rv').evaluateAll((els) => els.map((e) => getComputedStyle(e).opacity));
    expect(rv.length).toBeGreaterThan(0);
    expect(rv.every((o) => o === '1')).toBe(true);
    const clock = () => canvas(page).locator('body').evaluate(() => [performance.now(), Date.now()]);
    const c1 = await clock();
    await page.waitForTimeout(300);
    expect(await clock()).toEqual(c1);
  });
});
