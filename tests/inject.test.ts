import { describe, it, expect } from 'vitest';
import { corpusFiles } from './_helpers';
import { EditorDocument } from '../src/core/document';
import { buildEditSrcdoc, injectedScript } from '../src/canvas/inject';

const boot = { token: 'tok', neutralize: true, live: false, slides: [], deckMode: 'auto' as const, restore: { slide: 0, scroll: [0, 0] as [number, number], selectId: null } };

describe('edit srcdoc', () => {
  it('injected script cannot terminate its own <script> element', () => {
    const s = injectedScript(boot);
    expect(s.toLowerCase()).not.toContain('</script');
    expect(s).not.toContain('__WYSIWYG_BOOT__');
  });
  for (const f of corpusFiles()) {
    if (f.bytes.length > 400_000) continue;
    it(`only inserts ids + script into ${f.name}`, () => {
      const doc = EditorDocument.fromBytes(f.bytes, f.name);
      const out = buildEditSrcdoc(doc.map, boot);
      const stripped = out
        .replace(/<script data-wysiwyg-ui>[\s\S]*?<\/script>/, '')
        .replace(/ data-wysiwyg-id="\d+"/g, '')
        .replace(/data-wysiwyg-disabled-/g, '');
      expect(stripped).toBe(doc.text);
    });
  }
  it('tags template content so clones made by scripts map back to the source', () => {
    const doc = EditorDocument.fromBytes(new TextEncoder().encode('<template><i>x</i></template><b>y</b>'));
    const out = buildEditSrcdoc(doc.map, boot);
    expect(out).toContain('<b data-wysiwyg-id');
    expect(out).toContain('<i data-wysiwyg-id');
  });
  it('disables meta refresh and CSP in the canvas copy only', () => {
    const doc = EditorDocument.fromBytes(new TextEncoder().encode('<meta http-equiv="refresh" content="1"><meta http-equiv="Content-Security-Policy" content="script-src none"><p>x</p>'));
    const out = buildEditSrcdoc(doc.map, boot);
    expect(out).toContain('data-wysiwyg-disabled-http-equiv="refresh"');
    expect(doc.text).toContain(' http-equiv="refresh"');
  });
});
