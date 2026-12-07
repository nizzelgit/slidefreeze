import { expect, type Page } from '@playwright/test';
import { canvas, corpusPath } from './helpers';

/** corpus/assets-deck: a deck with css/, img/, fonts/ and js/ next to it */
export const ASSET_DECK = 'assets-deck/deck.html';
export const ASSET_DECK_DIR = corpusPath('assets-deck');

/** what the canvas shows of the fixture's relative assets */
export async function assetState(page: Page) {
  const f = canvas(page);
  return {
    pic: await f.locator('#pic').evaluate((i: HTMLImageElement) => i.naturalWidth),
    pic2: await f.locator('#pic2').evaluate((i: HTMLImageElement) => i.naturalWidth),
    h1: await f.locator('#title').evaluate((e) => getComputedStyle(e).color),
    lead: await f.locator('#lead').evaluate((e) => getComputedStyle(e).color),
    font: await f.locator('#lead').evaluate(async () => {
      await document.fonts.ready;
      let s = 'none';
      document.fonts.forEach((ff) => { if (ff.family.replace(/"/g, '') === 'DeckFont') s = ff.status; });
      return s;
    }),
    heroBg: await f.locator('#hero').evaluate((e) => getComputedStyle(e).backgroundImage),
    slideBg: await f.locator('#s1').evaluate((e) => getComputedStyle(e).backgroundImage),
    styledBg: await f.locator('#styled').evaluate((e) => getComputedStyle(e).backgroundImage),
    appjs: await f.locator('#appjs-marker').count(),
  };
}

export function expectAllAssets(s: Awaited<ReturnType<typeof assetState>>) {
  expect(s.pic).toBe(40);
  expect(s.pic2).toBeGreaterThan(0); // srcset (density-corrected width depends on the candidate picked)
  expect(s.h1).toBe('rgb(200, 10, 20)'); // css/theme.css via @import in css/deck.css
  expect(s.lead).toBe('rgb(12, 34, 56)'); // css/deck.css
  expect(s.font).toBe('loaded'); // ../fonts/deck.woff2 relative to the stylesheet
  expect(s.heroBg).not.toBe('none'); // url() in an inline <style>
  expect(s.slideBg).not.toBe('none'); // url(../img/bg.png) in the linked stylesheet
  expect(s.styledBg).not.toBe('none'); // url() in a style attribute
  expect(s.appjs).toBe(1); // js/app.js ran
}

export async function picWidth(page: Page): Promise<number> {
  return canvas(page).locator('#pic').evaluate((i: HTMLImageElement) => i.naturalWidth);
}
