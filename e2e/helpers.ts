import { expect, type FrameLocator, type Page } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeBytes } from '../src/core/codec';
import { parseSource, type ElInfo } from '../src/core/sourcemap';

export const CORPUS = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'corpus');

export function corpusPath(name: string) {
  return join(CORPUS, name);
}
export function corpusBytes(name: string): Buffer {
  return readFileSync(corpusPath(name));
}
export function hasCorpus(name: string) {
  return existsSync(corpusPath(name));
}

export async function openCorpus(page: Page, name: string) {
  await page.goto('/?nofsa=1');
  await page.setInputFiles('[data-testid=file-input]', corpusPath(name));
  await waitReady(page);
}

export async function waitReady(page: Page) {
  await page.waitForFunction(() => (window as any).__wysiwyg?.editor.canvasReady === true, null, { timeout: 30_000 });
}

export function canvas(page: Page): FrameLocator {
  return page.frameLocator('iframe.canvas-frame');
}

export async function source(page: Page): Promise<string> {
  return (await page.evaluate(() => (window as any).__wysiwyg.getSource())) as string;
}

/** Click Save and return the downloaded bytes. */
export async function saveBytes(page: Page): Promise<Buffer> {
  const dl = page.waitForEvent('download');
  await page.getByTestId('save').click();
  const d = await dl;
  const path = await d.path();
  return readFileSync(path);
}

/** Smallest differing window between two byte buffers (common prefix/suffix). */
export function diffWindow(a: Buffer, b: Buffer): { start: number; endA: number; endB: number } | null {
  if (a.equals(b)) return null;
  let s = 0;
  const max = Math.min(a.length, b.length);
  while (s < max && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  return { start: s, endA: ea, endB: eb };
}

/** Find an element of the ORIGINAL file by id attribute, as source range info. */
export function elementById(name: string, id: string): { el: ElInfo; text: string } {
  const dec = decodeBytes(new Uint8Array(corpusBytes(name)));
  const map = parseSource(dec.text);
  const el = map.els.find((e) => !e.implicit && e.attrs.get('id')?.value === id);
  if (!el) throw new Error(`#${id} not in ${name}`);
  return { el, text: dec.text };
}

/** The window must lie in [lo,hi] of the original (utf-8/ascii files only: offsets are code units). */
export function expectWindowWithin(w: { start: number; endA: number } | null, lo: number, hi: number) {
  expect(w, 'file should have changed').not.toBeNull();
  expect(w!.start).toBeGreaterThanOrEqual(lo);
  expect(w!.endA).toBeLessThanOrEqual(hi);
}

export async function selectInfo(page: Page) {
  return (await page.evaluate(() => (window as any).__wysiwyg.editor.selInfo)) as any;
}
