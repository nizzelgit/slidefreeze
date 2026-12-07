# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Visual editor for single-file HTML documents (decks, AI-generated pages). The file is the source of truth: every edit becomes a minimal text patch against the original bytes, and the DOM is never serialized to save. See README.md for the feature list and known limitations.

## Commands

```
npm run dev                  # Vite dev server on :5173
npm test                     # Vitest (unit + fast-check property tests)
npx vitest run tests/ops.test.ts            # one test file
npx vitest run -t "name fragment"           # one test by name
npm run test:e2e             # Playwright; builds and serves a PRODUCTION build on :4173
npx playwright test -g "name fragment"      # one e2e test
npx playwright install chromium             # once per machine
npm run typecheck            # tsc --noEmit (also part of `npm run build`)
npm run gen:corpus           # regenerate the binary/huge corpus files
node scripts/build-desktop.mjs   # build + pack the Electron exe into release/ (desktop/main.cjs serves dist/ on a local port)
```

- Playwright has `reuseExistingServer: true`: a server already on :4173 is reused and may serve a stale build. Kill it if e2e does not reflect your edits.
- When using the Vite dev server in a browser, HMR can leave a page running old modules after an edit; reload fully before judging behaviour. Vite also rewrites `.html` files it serves (injects its client), so never use it to obtain a file's original bytes.
- `corpus/*.html` are fixtures for the invariant tests (open -> save must be byte-identical). `corpus/user/*.html` are the user's own decks and are picked up automatically by the tests; the `praesentation-tdot.html` e2e tests skip when it is absent. That deck has mixed CRLF/LF line endings, which must be preserved.

## Architecture

Layers, from bottom to top; the first one runs in Node with no DOM.

- `src/core`: the byte-exact edit engine. `codec` (bytes <-> text, must round-trip; unrepresentable data falls back to a lossless Latin-1 view), `sourcemap` (parse5 locations -> element ids and ranges; ids are indexes in document order), `tokens`/`diff` (minimal text hunks), `ops` (each user operation returns patches plus a `verify` run on the re-parsed result), `document` (apply with rollback, patch-level undo/redo), `protocol` (strict schema for every message coming from the canvas). `scriptvalues`/`scriptstrings` locate number and string literals in inline scripts for values a script writes into the page; both read scripts through `jsscan`, a tokenizer for plain and Babel/JSX scripts (strings, template pieces, JSX text, numbers with a content/setting role). `findScriptStrings` returns ranked candidates (whole literal, visible text of a string with markup, part of a string, `data-*` attribute, text of an element a library redrew); `stringPatches` encodes for each kind.
- `src/canvas`: `inject.ts` builds the iframe `srcdoc` by pure insertion of `data-wysiwyg-id` attributes plus `injected.js`, which runs inside the edited page (plain ES5-style script, no imports, loaded with `?raw`). Nothing injected is ever saved. `canvas-host.ts` owns the sandboxed iframe (`sandbox="allow-scripts"`, opaque origin) and the token handshake -> private `MessageChannel`. New messages from the canvas must be added to `FromCanvas` and `parseFromCanvas` in `core/protocol.ts`, or they are dropped.
- `src/shell`: `editor.ts` is the controller (document, selection, canvas events, undo, Play/Pause, script values); `main.ts` wires toolbar and panels; `layers`, `props`, `slides`, `codeview` (CodeMirror with a CRLF offset map) are views over the editor's events.
- `src/core/cssscan.ts`/`stylesheets.ts`: scanner for the file's `<style>` blocks and one-declaration rule edits. The canvas reports the cascade (`get-cascade`); `src/shell/rules.ts` matches each live rule to its source rule by content fingerprint (never by index) and refuses when the match is ambiguous.
- `src/platform`: `fileio.ts` (File System Access API with download fallback), `electron.ts` (desktop bridge), `assets.ts` (source of the document's relative files). `src/canvas/assetrefs.ts` adds a preview-only `<base>` (desktop) or data: URLs (browser "Connect folder"); apart from these insertions/replacements in the copy, everything in `src/canvas` must stay byte-exact against the source.
- `desktop`: Electron shell (`main.cjs`, `preload.cjs`) and `assetserver.cjs`, which is Electron-free and unit-tested. The UI is served from `wysiwyg://app`; the document's folder from a loopback server under a per-document token.
- `PW_PORT` changes the e2e port, so several checkouts can run their suites side by side. `e2e/desktop.spec.ts` needs `ELECTRON_EXE` or the `electron` package, otherwise it is skipped.

### How edits flow

Canvas event -> message over the port -> `Editor.onCanvasMessage` -> an `op` builds patches against the current text -> `EditorDocument.apply` re-parses and verifies -> either a "soft" update posted to the live DOM (style/attr/text already applied) or `renderNow()`, which rebuilds the iframe. Text edits are refused unless the live DOM tokens match the source tokens (`onTextBegin`), which is why script-written text/numbers need the script-value dialog. One exception: text a script only re-arranged (headline split into word spans, icon placeholder replaced, highlighted code) is recognised by `core/textmatch.ts` (`alignLoose`: same characters modulo whitespace); the canvas then edits and serialises it in "flat" form (script wrappers unwrapped) and `rebaseEdit` carries only the changed hunks over to the source tokens, followed by a reload.

### Selection and text roots

`pick()` and `resolveTextRoot()` in `injected.js` decide by computed `display`, not by tag: an inline-tag element that is a box of its own (`inline-block`/flex item/`display:block`, or next to block siblings) is selected and edited itself; only a real inline run inside a text container climbs to its parent. The token model (`core/tokens.ts`, mirrored by `serialize()`) still classifies children by tag, so both sides stay in step. Whitespace the page does not render is recorded when editing starts and put back at commit (`collectQuietSpace`/`restoreQuietSpace`), because the browser's editing drops it. Escape finishes and keeps a text edit everywhere (HTML and SVG text); undo takes it back.

### Snapping

Grid and alignment snapping for move/resize lives entirely in `injected.js` (`moveWithSnap`, `applyMove`/`applyResize` grid argument). The grid counts in the element's own CSS coordinates (its `left`/`top`/`right`/`bottom`/`translate` values), so it survives scaled slides; alignment compares viewport rects of other elements. Ctrl/Cmd during a drag bypasses it. Settings (`Editor.snap`, persisted in localStorage `wysiwyg.snap`) reach the canvas through `BootConfig.restore.snap` and the `snap` message. E2E tests that assert exact free-drag values must disable snapping first (`setSnapPrefs` in `e2e/editing.spec.ts`).

### Canvas modes

- Edit (default): the page runs on the same virtual clock as live mode. From load it is fast-forwarded through its timers and frames until 15 s of virtual time or 1.5 s of real time (`FF_HORIZON`/`FF_BUDGET`, `fastForward()` in `injected.js`), then stays frozen; CSS animations and gsap are additionally forced to their end state. Document events are swallowed so clicks select instead of acting.
- Live (Play/Pause): `BootConfig.live`. The page runs on a virtual clock (`performance.now`, `Date`, `document.timeline`, timers and rAF are re-implemented in `injected.js`; while the clock runs they are backed by native timers) that Pause stops, together with animations, media, SMIL and Web Audio; every editor handler is registered through `onWin()` and is inert while playing. Any change that needs `renderNow()` ends the live view.
- Interact: lets clicks reach the page (tabs, accordions); clicked element ids are replayed after reloads and never saved.
- Preview: the document exactly as written, plain sandboxed iframe.

### Sandbox compatibility

- `src/canvas/sandbox-shim.js` (plain ES5, `?raw`) runs first in every canvas copy, Preview included: `history.pushState/replaceState` and `localStorage`/`sessionStorage` behave as in a tab instead of throwing in the opaque origin. In Preview it removes its own `<script>`.
- Edit mode after the load fast-forward: a scroll or resize of the canvas runs `settleAfterScroll()` in `injected.js`, a bounded fast-forward (`SCROLL_HORIZON`/`SCROLL_BUDGET`) of the timers created from then on (`ffMinId`) plus frames. With GSAP ScrollTrigger present, `neutralizeLibraries()` leaves scroll-linked tweens and the ticker alone.
- One source element can be several live elements (x-for / v-for / cloned templates): `allById()` for soft updates, `byId()` prefers the selected copy, `SelectionInfo.copies` tells the shell. `BOOT.alias` (`wrapperAliases()` in `inject.ts`) lets `idOf()` correct the id of what a Vue `<transition>`/`<keep-alive>`/`<suspense>` rendered.
- `src/core/scripted.ts`: `repeatInfo()` (template directives; guards Delete/Duplicate in `Editor`) and `attrEditNeedsReload()` (data-* and directive attributes re-render the canvas instead of a soft update).

## Windows notes

Development happens on Windows (PowerShell/Git Bash). Heredocs in Bash mangle backslashes in regexes and string escapes; write such code with the file tools.
