# Slidefreeze

Edit HTML presentations the way you see them. Open a deck an AI or a colleague built (reveal.js, Swiper, GSAP, Tailwind, Vue, charts, counters, animations), click on a text, a number or an image and change it. Slidefreeze stops the deck's clock, so animated slides stand still while you edit, and writes every change back into the original file as a minimal patch: nothing else in the file changes.

Free and open source (MIT).

## Use it

- **In the browser, nothing to install:** <https://slidefreeze.pages.dev>. Works best in Chrome or Edge (they save straight back into the file; other browsers download the edited copy). Your file never leaves your computer: there is no server, everything runs in the page.
- **Desktop app for Windows:** download `Slidefreeze-win32-x64.zip` from [Releases](https://github.com/nizzelgit/slidefreeze/releases), unzip, run `Slidefreeze.exe`. It also shows images, fonts and scripts that sit next to the HTML file. The app is not code-signed, so Windows SmartScreen asks once ("More info" → "Run anyway").
- **From source:** see below.

What you can do: edit text and numbers in place (also on animated slides), change the target of a counting number, replace images, move and resize elements, change colours and styles, step through the slides, play and pause the deck at any moment, undo everything. What it does not do: [Known limitations](#known-limitations).

## Run from source

```
npm install
npm run dev            # editor on http://localhost:5173 (Open a file, drop one in, or use the sample)
npm test               # Vitest unit + property tests
npm run test:e2e       # Playwright (builds, serves on :4173, or on PW_PORT; needs `npx playwright install chromium` once)
npm run build          # type-check + production build
npm run gen:corpus     # regenerate the binary/huge corpus files
node scripts/build-desktop.mjs       # build + pack the desktop app into release/
npx electron desktop [file.html]     # run the desktop shell from the repository (after `npm run build`)
```

Drop your own decks into `corpus/user/*.html`; the invariant tests pick them up automatically.

The Electron tests in `e2e/desktop.spec.ts` are skipped unless an Electron binary is available: set `ELECTRON_EXE` to an `electron.exe` (e.g. an unpacked `electron-v45` zip) or install the `electron` package.

## Architecture

- `src/core` (no DOM, runs in Node): `codec` (bytes <-> text: UTF-8/BOM/UTF-16/meta-charset legacy encodings, EOL detection), `sourcemap` (parse5 with `sourceCodeLocationInfo`; stable id -> start tag / end tag / inner / attribute ranges), `entities` (raw range <-> decoded character units), `css` (in-place style attribute editor), `cssscan`/`stylesheets` (tolerant scanner for the file's `<style>` blocks with exact ranges; one-declaration rule edits; CSS variables), `tokens`/`diff` (text edits patch only changed hunks), `ops` (setAttr, setStyle, setText, delete, duplicate, insert, move, reorder; each returns patches plus a `verify` run on the re-parsed result), `patch` (apply/invert/map), `document` (apply, rollback on failed verify, patch-level undo/redo with fingerprint checks).
- `src/canvas`: builds the preview `srcdoc` by pure insertion of `data-wysiwyg-id` attributes, one injected script and, when the document's folder is known, a `<base>` or data: URLs for its relative assets (`assetrefs`). None of this is ever saved. The iframe is `sandbox="allow-scripts"` (opaque origin). Handshake with a random token, then a private `MessageChannel`; all inbound messages pass a strict schema.
- `src/shell`: editor controller, layers tree, properties panel (with rule targets and CSS variables: `rules`, `cssom`), slides panel, CodeMirror 6 code view (offset map for CRLF).
- `src/platform`: `fileio` (File System Access API with download fallback), `electron` (file I/O through the desktop bridge), `assets` (where the canvas gets the document's relative files from).
- `desktop`: Electron shell. `main.cjs` (window, IPC, single instance), `preload.cjs` (small validated bridge, context isolation, no Node in the page), `assetserver.cjs` (Electron-free: path checks, loopback asset server, command-line parsing; unit-tested).

## Status (what was actually run)

- Vitest: 1230 tests pass (JSX-aware script scanner, script values/strings, text matching for re-arranged text, deck detection, parser mapping, all patch types, inversion, EOL, entities, inline script/style preservation, open->save byte-identical for all corpus files incl. user deck, CSS scanner and rule ops, asset reference rewriting, asset server path traversal cases, fast-check property tests).
- Playwright (Chromium): 176 tests pass (offline fixtures for reveal/impress/Swiper/Marp API stubs, data-driven decks, clones, scroll-driven pages, history shim), including two Electron tests run with Electron 45.0.0: byte-identical save in the browser, selection, text edit (entities, Ctrl+B, Shift+Enter, plain paste, windows-1252 and CRLF files), colour via panel, drag/resize/nudge (px, %, right/bottom), undo/redo, duplicate/delete/add/image replace, layer reorder, runtime DOM read-only, preview mode, code view sync, sandbox isolation, forged-message rejection, user deck, page clock and Pause/Resume, stylesheet rules and CSS variables, relative assets (browser and desktop), desktop open/edit/save/second launch.
- Real-deck test: 20 AI-style decks in `corpus/ai-decks/` (reveal.js, Marp export, impress.js, pandoc, Swiper, vanilla, scroll-snap, Tailwind CDN, data-array, counters, GSAP + ScrollTrigger, anime.js, Lottie + three.js, AOS, React + Babel, Alpine, Vue, Chart.js + D3, Mermaid + KaTeX; libraries from CDNs, so not part of the e2e suite) were edited through the UI by independent testers, fixed and re-tested: every slide shows its end state, Pause/Resume holds GSAP, anime.js, Lottie, three.js and AOS without a jump, saves stay byte-exact.
- Not verified: the packed exe beyond starting it, native file dialogs and a real drag from Explorer, any browser other than Chromium, real GPU WebGL (tests ran with software rendering).

## Play / Pause and Interact

- **Play** runs the page for real (animations, counters, typing effects, its own keyboard navigation) on a clock the editor controls. **Pause** freezes it; the page is then editable (text, style, attributes, stylesheet rules) at exactly that moment. **Resume** continues from the same moment with no jump, **Stop** returns to the frozen edit view. Changes that need a reload (add/delete/undo...) end the live view; text, style, attribute and rule edits do not.
- **Page clock.** The edited page runs on a virtual clock: `performance.now`, `Date`, `new Date()`, `document.timeline`, timers and rAF. In edit mode the page runs normally until it has loaded. The editor then fast-forwards it through its timers and frames: at most 15 s of page time, within 1.5 s of real time. Counters and typing effects reach their real end value, and then the page stands still. With Interact on, the page's reaction to a click is fast-forwarded the same way. Pause stops the clock, timers, rAF, CSS/Web Animations, `<video>`/`<audio>`, SVG SMIL and Web Audio, including anything the page starts while paused.
- Numbers or text that a script writes (e.g. `data-count` counters) cannot be edited as text while they are script-generated; edit the attribute in the Properties panel instead.
- **Script values (`# Value`)**: a number a script writes (0 -> 57 %) is changed at its source. Double-click it (best after Play + Pause at the end value, so the dialog is prefilled) or press `# Value` and type the number as shown. The editor lists every matching literal in inline scripts (`57`, and `.57` as a share) and `data-*` attributes; you pick which to change and enter the new value. One undo step; works for any HTML, no markup changes needed.
- The same dialog handles **script-written text** (e.g. a typed prompt): when the text shown on the page equals a string literal in an inline script, double-clicking it offers to rewrite that literal (quotes and backslashes are escaped for you).
- The dialog looks in plain and Babel/JSX inline scripts (string literals, pieces of template literals, text between JSX tags), in code attributes such as `x-data`, in `data-*` attributes (typewriter texts) and, for elements a library redraws from their own text (Mermaid diagrams, highlighted code), in that text. A string with inline markup (`'Welcome to <span>Halcyon</span>'`) is edited through its visible text, one formatted part at a time; a word or phrase inside a longer string can be changed on its own. `# Value` has a Number and a Text mode (labels painted on a `<canvas>` are found by typing them). Numbers are read as shown (`4,2`, `1.240`, `11,8 %`). Numbers that by their position are settings of the script (a `parseInt` radix, an index, a duration) are listed last and never ticked; of several equal texts only the one that belongs to the texts shown next to the clicked one is ticked, otherwise none.
- **Interact** lets clicks reach the page's own handlers (module tabs, accordions) so hidden states can be edited. Clicked elements are replayed after a reload, never saved. Controls a script made (dots, buttons) are found again by their position under the nearest element of the file.

## Slides

- Slides are found in the file: reveal.js sections (vertical stacks included), impress.js steps, Marp exports (`svg > foreignObject > section`), `.slide` / `.swiper-slide`, `data-slide`, sibling `<section>`s.
- A slide is shown through the deck itself, so the deck's own code runs for it (counters, charts, page number): `Reveal.slide(h, v)`, `impress().goto()`, `swiper.slideTo()`, otherwise the deck's own arrow keys, pressed one step at a time with the page clock fast-forwarded past its transition lock. After the change the page is fast-forwarded again and stands still at the slide's end state. reveal fragments, impress substeps and Marp fragments of the slide are all shown.
- If the deck follows neither an API nor keys, the editor switches the active class itself (the deck's own counter and script-drawn content then stay as they were).
- The current slide survives reloads, Play starts on it and Stop returns to where the page was. With Interact on, the deck's own controls move the editor along; a scrolling page moves the slides panel as it scrolls.
- A deck whose slides exist only while its script runs (drawn from data, React, Vue) has no slides panel. PageDown / PageUp press its arrow keys instead; these and Interact clicks are replayed after a reload.

## Selecting and editing text

- A click selects what looks like one object: a badge, a button-like link or a counter is selected itself, also when it is written as a `<span>` or `<a>`; a bold word or a link inside a sentence selects the sentence. Alt+click always takes the exact element.
- Double-click edits the text under the pointer, also in a `<span>` or `<time>` that stands next to block elements, in a short one-line text (the resize handles of a short box lie around it) and in a drawing label that a line is painted over.
- **Escape finishes a text edit and keeps the change**, for page text and for text in drawings alike (Enter also finishes a drawing text). Ctrl+Z takes it back.
- Text that a script only re-arranges stays editable: a headline split into word spans, text next to an icon a script swaps in (lucide), code coloured by a highlighter. The change is written to the file's own text and the page reloads so the script re-arranges it again. When the script changed more than the arrangement, the edit is refused with a pointer to the code view.
- A counter that starts at a placeholder (`<span data-target="48.6">0</span>`) is not typed over, because the script would overwrite it: the number is selected and the message names the attribute to change. Text that a script types from an attribute (`data-typewriter`) points to that attribute the same way.
- Hidden text (speaker notes) opens in a note box while it is edited; text an animation has not faded in yet is made visible for the edit.
- Whitespace the page does not show (line breaks and indentation of the file, a space in front of a block) survives an edit next to it. Enter inside `<pre>` or `white-space: pre-wrap` writes a newline character.
- An element that fills the whole view (background canvas, slide) is not moved by dragging; use the arrow keys or the position fields.

## Stylesheet rules and CSS variables

- The properties panel shows where each value comes from: the element's own style attribute, a rule in the file's `<style>` (with its selector and how many elements it matches), or an external or default source.
- Choose "This element only" (default) to write an inline style, or pick a rule to change every element it styles. The edit replaces exactly one declaration in the source and keeps the file's formatting. An inline edit that would lose against an `!important` rule says so.
- Values that come through `var(--x)` offer "change --x (used in n places)". With no selection, the panel lists the file's CSS variables (`:root`, theme classes and `@media` variants as separate entries).
- Rules are matched between the page and the source by content, not by index; when the match is not unambiguous the edit is refused. Rules from linked or imported sheets, script-made rules and CSS nesting are shown read-only, with the reason.
- Changes apply without reloading the page, also while it is paused; when that cannot be proven equivalent, the canvas re-renders.

## Desktop app and relative assets

- The desktop app serves the opened document's folder read-only on 127.0.0.1 under a random per-document URL. Images, stylesheets, fonts, scripts and files that scripts request at runtime load as they would next to the file; the canvas gets a preview-only `<base>` that is never saved.
- The UI runs on the fixed origin `wysiwyg://app`, so settings persist between launches.
- `Slidefreeze.exe deck.html` opens a file; a second launch hands its file to the running window after asking about unsaved changes. Files open and save through native dialogs with their real path.
- In the browser, **Connect folder…** (Chrome/Edge) shows relative images, CSS, fonts and scripts written in the HTML/CSS by embedding them as data: URLs in the canvas copy only. Files that scripts request while running, module imports of relative files and `image-set()` are not covered there. Without a connected folder, one notice says which files are missing and what to do.

## Pages that depend on their environment

- **History and storage.** The canvas (Edit, Play and Preview) is a sandboxed frame with an opaque origin, where `history.pushState/replaceState` with a URL and `localStorage`/`sessionStorage` throw. A small compatibility script in the canvas copy makes them behave as in a tab: the hash is kept (`location.hash` reads it back), the state object is kept, storage lives in memory. It is never saved; in Preview it removes its own `<script>` element.
- **Scroll-driven pages** (AOS, reveal-on-scroll, charts started by an IntersectionObserver): the edit view stands still after loading, so every scroll or resize of the canvas lets the page run what the scroll set off (at most 2.5 s of page time within 0.5 s) and then stops it again. Timers that were already waiting do not run on.
- **GSAP ScrollTrigger**: animations tied to the scroll position show what belongs to the current scroll position, as on the real page (a pinned horizontal track follows the scrolling); only time-based tweens are forced to their end state. Scrubbed counters therefore show the value for where the canvas is scrolled to.
- **Repeated elements** (Alpine `x-for`, Vue `v-for`, cloned templates): all copies are one element in the file. A style or attribute edit shows on every copy and the panel says so. Deleting or duplicating the single element of a `<template x-for>` is refused (the page would break); duplicating a `v-for` element is refused; deleting one says that every copy is gone.
- **Vue `<transition>`, `<keep-alive>`, `<suspense>`** hand their attributes to the element they render. The canvas maps that element back to its own source element, so edits do not go to the wrapper.
- **Attributes a script reads** (`data-*`, `x-…`, `v-…`, `:prop`, `@event`): when the file has scripts, an edit re-runs the page in the canvas so the result is visible (scroll position and slide are kept). While the page plays or is paused, the attribute is only set.
- **Replace image** writes the lazy-load attribute (`data-src`...) when the image has one, so the page's loader shows the new picture, and removes stale `srcset`/`data-srcset`. An image whose source a framework binds (`:src`, `v-bind:src`, `x-bind:src`, `:data-src`...) gets the new URL in the string literal that holds the bound value (`data() { return { cover: '...' } }`, an `x-data` object, a `const`), as one undo step; a computed value, a field of a `v-for`/`x-for` entry or a name set in several places is not guessed: nothing is written and a message says where the picture comes from (`core/boundsrc.ts`).
- **Move/resize of positioned elements** keeps the sides the element is anchored by, also when a stylesheet sets them: a box placed with `left`/`bottom` is moved with `left`/`bottom` (never `top` next to `bottom`, which would stretch it). A resize by the edge opposite to the anchor (e.g. the south-east handle of a `right`/`bottom` box) moves that inset too, so the dragged edge follows the mouse; with the grid on, that edge lands on the grid of the inset.
- A move or resize released outside the canvas (where the canvas sees no button release) ends as soon as the shell sees the release, the pointer comes back without a pressed button, or the canvas loses the pointer capture or the focus. It is committed exactly as the preview shows it, like a normal release (one undo step).
- A resize the layout ignores (flex or grid item) writes nothing and says why; `flex-grow`/`flex-basis` are in the Layout section. A colour declared as `background: <colour>` is changed in that declaration.

## Known limitations

- In-DOM templates (Vue, Alpine) are compiled when the page starts: a text edit is in the file at once, but the running page may show the old text again when the framework re-renders, until the canvas reloads.

- Animation authoring is out of scope. An endless animation shows the state it reached when the fast-forward ended; a page with a "timed out" fallback may show that fallback, because the page clock can run ahead of network loads.
- Out of reach of the page clock: Web Worker timers, iframes inside the page, animated images (GIF/APNG/WebP, SVG as `<img>`), `<marquee>`, `Intl` formatting without a date, `event.timeStamp`.
- Slide changes through the deck's keys need one press per slide (and per step inside a slide), each followed by a short fast-forward; after 3.5 s the editor gives up and switches the class itself. Steps a hand-written deck reveals inside a slide with its own logic are shown as far as the deck shows them on arrival. A reveal.js deck loaded as an ES module without `window.Reveal` is switched by class only.
- Elements created by scripts at runtime have no source and are read-only (a note explains why).
- Text edits are refused (nothing changes) when the mapping is not provably safe: script-generated text, misnested/unterminated markup, shadow DOM, conflicting inline content. Malformed regions are marked read-only with a warning.
- Rule edits write the longhand property shown in the panel; a shorthand in the rule is never rewritten. `var()` is resolved one level deep. Values containing comments and quirks-mode documents are refused.
- Assets outside the document's folder (`../shared/x.css`) and root-relative URLs (`/x.png`) do not resolve, as when the file is opened directly. The packager does not register a Windows file association. The opt-in CSP build blocks the asset server.
- Preview mode runs the document's scripts normally (still in the sandboxed iframe), editing is disabled there.
- File System Access save-in-place is Chromium-only; other browsers download.
- Replaced images are embedded as data URIs.
- The CSP for the shell is opt-in (`WYSIWYG_CSP=1 npm run build`): srcdoc iframes inherit the parent's CSP, which would break the edited document. The sandbox is the boundary.
- The bundle is large (CodeMirror, parse5) and not code-split.
- Tested only in Chromium.
