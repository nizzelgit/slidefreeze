import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const CORPUS_DIR = resolve(__dirname, '..', 'corpus');

/** Every .html under corpus/ including corpus/user/ (picked up automatically). */
export function corpusFiles(): { name: string; path: string; bytes: Uint8Array }[] {
  const out: { name: string; path: string; bytes: Uint8Array }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const f of readdirSync(dir).sort()) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p, prefix + f + '/');
      else if (/\.html?$/i.test(f)) out.push({ name: prefix + f, path: p, bytes: new Uint8Array(readFileSync(p)) });
    }
  };
  walk(CORPUS_DIR, '');
  return out;
}
