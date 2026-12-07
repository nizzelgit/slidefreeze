/* Editor script injected (preview copy only) as the FIRST script of the edited document.
 * Runs inside a sandboxed iframe (opaque origin). Never part of the saved file.
 * All communication with the shell goes through a MessagePort handed over after a token handshake. */
(function () {
  'use strict';
  var BOOT = __WYSIWYG_BOOT__;
  var XHTML = 'http://www.w3.org/1999/xhtml';
  var SVGNS = 'http://www.w3.org/2000/svg';
  /** parts of an inline SVG drawing that can be selected and moved (via the CSS translate property, in user units) */
  var SVG_GFX = /^(g|rect|circle|ellipse|path|line|polyline|polygon|text|image|use)$/;
  var RUNTIME_MOVE = /^(text|circle|ellipse|rect)$/;
  function isSvgPart(el) { return el.namespaceURI === SVGNS && SVG_GFX.test(el.localName); }
  var ATOM = new Set(BOOT.spec.atom);
  var INLINE = new Set(BOOT.spec.inline);
  var NOT_ROOT = new Set(BOOT.spec.notTextRoot);
  var VOID = new Set(BOOT.spec.voidTags);
  var NEW_OK = new Set(['b', 'i', 'u', 's', 'strong', 'em', 'a', 'code', 'sub', 'sup', 'mark', 'small', 'kbd', 'q', 'cite', 'abbr', 'time', 'del', 'ins']);

  // ---- save natives before the document can touch them
  var rSetTimeout = window.setTimeout.bind(window);
  var rClearTimeout = window.clearTimeout.bind(window);
  var rSetInterval = window.setInterval.bind(window);
  var rRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  var rGetComputedStyle = window.getComputedStyle.bind(window);
  var parentWin = window.parent;
  var port = null;
  var queue = [];

  function send(msg) {
    if (port) port.postMessage(msg);
    else queue.push(msg);
  }

  // ---- handshake
  window.addEventListener('message', function (e) {
    if (e.source !== parentWin) return;
    var d = e.data;
    if (!d || d.type !== 'init' || d.token !== BOOT.token || !e.ports || !e.ports[0] || port) return;
    e.stopImmediatePropagation();
    port = e.ports[0];
    port.onmessage = onShellMessage;
    var q = queue; queue = [];
    q.forEach(function (m) { port.postMessage(m); });
  });
  try { parentWin.postMessage({ type: 'hello', token: BOOT.token }, '*'); } catch (err) { /* ignore */ }

  // ---- page clock (edit mode "end state" and Play/Pause)
  // performance.now, Date, document.timeline, timers and rAF of the page run on a virtual clock that only the editor moves.
  // Edit mode: the clock follows real time until load, then it is stopped and fast-forwarded through the page's timers and
  // frames (counters and typing effects reach their real end value) until a horizon of virtual time or a real-time budget is
  // used up; then it stands still ("end state"). Live: the clock follows real time; Pause stops it, Resume continues without a jump.
  // Out of reach: Web Workers' own timers, other frames (iframes), animated images (GIF/APNG/SVG-as-image).
  var CLOCK = !!(BOOT.live || BOOT.neutralize);
  var FF_HORIZON = 15000;        // edit mode: virtual ms the page may run after load before it is frozen
  var FF_BUDGET = 1500;          // edit mode: real ms the fast-forward may take
  var INTERACT_HORIZON = 5000;   // edit mode + Interact: the page's reaction to a click is fast-forwarded this far
  var INTERACT_BUDGET = 600;
  var settled = false;           // edit mode: fast-forward finished, the page stands still
  var rNow = performance.now.bind(performance);
  var rDate = Date.now.bind(Date);
  var RDate = Date;
  var rEval = window.eval;
  var rCancelRaf = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;
  var rReportError = typeof window.reportError === 'function' ? window.reportError.bind(window) : null;
  var RMessageChannel = window.MessageChannel;
  var RPromise = window.Promise;
  var RCSSTransition = window.CSSTransition || null;
  var rMediaPlay = window.HTMLMediaElement ? HTMLMediaElement.prototype.play : null;
  var rMediaPause = window.HTMLMediaElement ? HTMLMediaElement.prototype.pause : null;
  var rAnimate = window.Element && Element.prototype.animate ? Element.prototype.animate : null;
  var vOff = 0;          // while the clock runs: virtual time = real time - vOff
  var frozenAt = -1;     // >= 0: the clock stands still at this virtual time
  var dateBase = rDate() - rNow();
  var spin = 0, spinReal = 0;
  function vnow() {
    if (frozenAt < 0) return rNow() - vOff;
    // a script busy-waiting on the stopped clock would hang the editor: after very many reads in one task, let time pass
    if (++spin < 50000) return frozenAt;
    if (spin === 50000) spinReal = rNow();
    return frozenAt + (rNow() - spinReal);
  }
  function vDateNow() { return Math.floor(dateBase + vnow()); }
  /** real minus virtual time right now (converts Web Animations start times) */
  function clockOffset() { return frozenAt >= 0 ? rNow() - frozenAt : vOff; }

  var timers = new Map();   // id -> { fn, args, due (virtual ms), iv (repeat ms or 0), nest, h (native handle while armed) }
  var rafs = new Map();     // id -> { fn, h (native handle while armed) }
  var nextId = 1, nesting = 0, lastFrame = 0;
  var FRAME = 1000 / 60;

  /** A page error inside a callback: reported like an uncaught error (window.onerror, console), the other callbacks still run. */
  function pageError(err) {
    if (rReportError) { try { rReportError(err); return; } catch (e) { /* fall through */ } }
    report('script error: ' + err);
  }
  function runTimer(id, v) {
    if (v.iv) {
      v.due += v.iv;
      var n = vnow();
      if (v.due < n - 1000) v.due = n + v.iv; // far behind (e.g. a throttled tab): no burst of catch-up runs
    } else timers.delete(id);
    var prev = nesting;
    nesting = v.nest; spin = 0;
    try { v.fn.apply(window, v.args); } catch (err) { pageError(err); }
    nesting = prev;
  }
  /** While the clock runs, every virtual timer is backed by a native one, so tasks, microtasks and clamping behave as usual. */
  function armTimer(id, v) {
    if (v.h || frozenAt >= 0) return;
    v.h = rSetTimeout(function () {
      v.h = 0;
      if (frozenAt >= 0 || timers.get(id) !== v) return;
      runTimer(id, v);
      if (v.iv && timers.get(id) === v) armTimer(id, v);
    }, Math.max(0, v.due - vnow()));
  }
  function addTimer(fn, d, args, iv) {
    var code = typeof fn === 'function' ? null : String(fn); // a string is evaluated in global scope, as browsers do
    var ms = +d;
    if (!(ms >= 0) || ms > 2147483647) ms = 0;
    var nest = nesting + 1;
    if (nest > 5 && ms < 4) ms = 4;
    var id = nextId++;
    var v = { fn: code === null ? fn : function () { rEval(code); }, args: args, due: vnow() + ms, iv: iv ? Math.max(4, ms) : 0, nest: nest, h: 0 };
    timers.set(id, v);
    armTimer(id, v);
    return id;
  }
  function clearTimer(id) {
    var v = timers.get(+id);
    if (!v) return;
    if (v.h) rClearTimeout(v.h);
    timers.delete(+id);
  }
  function runRaf(id, r, t) {
    rafs.delete(id);
    lastFrame = t; spin = 0;
    try { r.fn.call(window, t); } catch (err) { pageError(err); }
  }
  function armRaf(id, r) {
    if (r.h || frozenAt >= 0 || !rRaf) return;
    r.h = rRaf(function (ts) {
      r.h = 0;
      if (frozenAt >= 0 || rafs.get(id) !== r) return;
      runRaf(id, r, ts - vOff);
    });
  }
  function freezeClock() {
    if (frozenAt >= 0) return;
    frozenAt = rNow() - vOff;
    timers.forEach(function (v) { if (v.h) { rClearTimeout(v.h); v.h = 0; } });
    rafs.forEach(function (r) { if (r.h) { if (rCancelRaf) rCancelRaf(r.h); r.h = 0; } });
  }
  function thawClock() {
    if (frozenAt < 0) return;
    vOff = rNow() - frozenAt;
    frozenAt = -1;
    timers.forEach(function (v, id) { armTimer(id, v); });
    rafs.forEach(function (r, id) { armRaf(id, r); });
  }

  // fast-forward (edit mode): the stopped clock jumps from one timer or frame to the next; one step per task, so the page's
  // promise continuations and events run in between, as they would between real timers
  var ffUntil = -1, ffDeadline = 0, ffBusy = false, ffDone = [], ffIdle = 0, ffQuick = false;
  var ffChan = null;
  var ffMinId = 0; // > 0: only timers created from this id on run (the page's reaction to a scroll, not what was waiting before)
  function ffQueue(delay) {
    if (!delay && ffChan) ffChan.port2.postMessage(0);
    else rSetTimeout(ffPump, delay);
  }
  /** Runs the next timer or frame due before the horizon; false when there is none. */
  function ffStep() {
    var e = null;
    timers.forEach(function (v, id) { if (id >= ffMinId && (!e || v.due < e.v.due)) e = { id: id, v: v }; });
    var nt = e ? e.v.due : Infinity;
    var nf = rafs.size ? Math.max(lastFrame + FRAME, frozenAt) : Infinity;
    var next = Math.min(nt, nf);
    if (!(next <= ffUntil)) return false;
    if (next > frozenAt) frozenAt = next;
    if (nt <= nf) { runTimer(e.id, e.v); return true; }
    var t = frozenAt, batch = [];
    rafs.forEach(function (r, id) { batch.push([id, r]); });
    // callbacks requested during this frame belong to the next one; cancelled ones are skipped
    batch.forEach(function (p) { if (rafs.get(p[0]) === p[1]) runRaf(p[0], p[1], t); });
    lastFrame = t;
    return true;
  }
  function ffFinish() {
    ffBusy = false;
    var d = ffDone; ffDone = [];
    d.forEach(function (f) { try { f(); } catch (err) { report('clock: ' + err); } });
  }
  function ffPump() {
    spin = 0;
    if (!ffBusy) return;
    if (rNow() >= ffDeadline) { ffFinish(); return; }
    var worked = false;
    try { worked = ffStep(); } catch (err) { report('clock: ' + err); }
    if (worked) { ffIdle = 0; ffQueue(0); }
    else if (ffIdle++ < 3) ffQueue(0); // give promise continuations and events a chance to schedule follow-up work
    else if (ffQuick) ffFinish();      // a short settle (slide change, replayed click): nothing left to run
    else ffQueue(50);                  // quiet: look again now and then until the budget is used up
  }
  /**
   * Moves the stopped clock through the page's timers and frames: at most `horizon` virtual ms from now, within `budget` real ms.
   * `quick`: stop as soon as nothing is due any more instead of waiting for late work until the budget is used up.
   */
  function fastForward(horizon, budget, done, quick) {
    if (!CLOCK) { if (done) done(); return; }
    ffMinId = 0;
    freezeClock();
    if (ffBusy) {
      ffUntil = Math.max(ffUntil, frozenAt + horizon);
      ffDeadline = Math.max(ffDeadline, rNow() + budget);
      if (!quick) ffQuick = false;
    } else {
      ffUntil = frozenAt + horizon;
      ffDeadline = rNow() + budget;
      ffQuick = !!quick;
    }
    if (done) ffDone.push(done);
    ffIdle = 0;
    if (!ffBusy) { ffBusy = true; ffQueue(0); }
  }

  if (CLOCK) {
    try {
      if (RMessageChannel) { ffChan = new RMessageChannel(); ffChan.port1.onmessage = ffPump; }
    } catch (err) { ffChan = null; }
    try {
      var perfNow = function now() { return vnow(); };
      performance.now = perfNow;
      RDate.now = function now() { return vDateNow(); };
      // new Date() / Date() without arguments read the virtual clock; everything else is the native Date
      var VDate = new Proxy(RDate, {
        construct: function (T, args, nt) { return Reflect.construct(T, args.length ? args : [vDateNow()], nt === VDate ? T : nt); },
        apply: function () { return new RDate(vDateNow()).toString(); },
      });
      Object.defineProperty(RDate.prototype, 'constructor', { value: VDate, writable: true, enumerable: false, configurable: true });
      window.Date = VDate;
    } catch (err) { report('clock: ' + err); }
    try {
      // document.timeline.currentTime and Animation.startTime in virtual time, so pages that sync animations stay consistent
      var tlDesc = window.AnimationTimeline && Object.getOwnPropertyDescriptor(AnimationTimeline.prototype, 'currentTime');
      if (tlDesc && tlDesc.get) {
        Object.defineProperty(AnimationTimeline.prototype, 'currentTime', {
          configurable: true, enumerable: tlDesc.enumerable,
          get: function () {
            var t = tlDesc.get.call(this);
            if (typeof t !== 'number' || this !== document.timeline) return t;
            return frozenAt >= 0 ? frozenAt : t - vOff;
          },
        });
      }
      var stDesc = window.Animation && Object.getOwnPropertyDescriptor(Animation.prototype, 'startTime');
      if (stDesc && stDesc.get && stDesc.set) {
        Object.defineProperty(Animation.prototype, 'startTime', {
          configurable: true, enumerable: stDesc.enumerable,
          get: function () { var t = stDesc.get.call(this); return typeof t === 'number' && this.timeline === document.timeline ? t - clockOffset() : t; },
          set: function (v) { stDesc.set.call(this, typeof v === 'number' && this.timeline === document.timeline ? v + clockOffset() : v); },
        });
      }
    } catch (err) { report('clock: ' + err); }
    window.setTimeout = function setTimeout(fn, d) { return addTimer(fn, d, Array.prototype.slice.call(arguments, 2), false); };
    window.setInterval = function setInterval(fn, d) { return addTimer(fn, d, Array.prototype.slice.call(arguments, 2), true); };
    window.clearTimeout = function clearTimeout(id) { clearTimer(id); };
    window.clearInterval = function clearInterval(id) { clearTimer(id); };
    window.requestAnimationFrame = function requestAnimationFrame(fn) {
      if (typeof fn !== 'function') return 0;
      var id = nextId++, r = { fn: fn, h: 0 };
      rafs.set(id, r);
      armRaf(id, r);
      return id;
    };
    window.cancelAnimationFrame = function cancelAnimationFrame(id) {
      var r = rafs.get(+id);
      if (!r) return;
      if (r.h && rCancelRaf) rCancelRaf(r.h);
      rafs.delete(+id);
    };
    if (window.webkitRequestAnimationFrame) window.webkitRequestAnimationFrame = window.requestAnimationFrame;
    if (window.webkitCancelAnimationFrame) window.webkitCancelAnimationFrame = window.cancelAnimationFrame;
    window.requestIdleCallback = function requestIdleCallback(fn) { return addTimer(function () { fn({ didTimeout: true, timeRemaining: function () { return 10; } }); }, 1, [], false); };
    window.cancelIdleCallback = function cancelIdleCallback(id) { clearTimer(id); };
  }

  function report(msg) { send({ type: 'log', level: 'warn', msg: String(msg).slice(0, 500) }); }

  // ---- live playback (Play/Pause): the document runs for real on a clock the editor can stop.
  // While playing, every editor handler steps aside (liveOn) so the page gets clicks, hover and keys itself;
  // while paused, the clock, timers, rAF and CSS animations stand still and normal editing applies.
  var liveOn = !!BOOT.live;
  var livePaused = false;
  // what Pause stopped and Resume restarts (only these: things the page itself had paused stay paused)
  var pausedAnims = [], pausedMedia = [], pausedSvgs = [], pausedAudio = [];
  var mediaSeen = new Set();   // media elements the page played, also those not in the document (new Audio())
  var audioCtxs = [];          // Web Audio contexts the page created
  if (BOOT.live) {
    try {
      if (rAnimate) {
        // an animation the page starts while paused stays at its first frame until Resume
        Element.prototype.animate = function animate() {
          var a = rAnimate.apply(this, arguments);
          if (livePaused) { try { a.pause(); pausedAnims.push(a); } catch (err) { /* ignore */ } }
          return a;
        };
      }
      if (rMediaPlay) {
        HTMLMediaElement.prototype.play = function play() {
          mediaSeen.add(this);
          if (!livePaused) return rMediaPlay.apply(this, arguments);
          if (pausedMedia.indexOf(this) < 0) pausedMedia.push(this); // starts on Resume
          return RPromise.resolve();
        };
      }
      var RAudioContext = window.AudioContext;
      if (typeof RAudioContext === 'function') {
        var VAudioContext = new Proxy(RAudioContext, {
          construct: function (T, args, nt) { var c = Reflect.construct(T, args, nt === VAudioContext ? T : nt); audioCtxs.push(c); return c; },
        });
        window.AudioContext = VAudioContext;
      }
    } catch (err) { report('clock: ' + err); }
  }
  function eachMedia(fn) {
    var all = new Set();
    try { document.querySelectorAll('video,audio').forEach(function (m) { all.add(m); }); } catch (err) { /* ignore */ }
    mediaSeen.forEach(function (m) { all.add(m); });
    all.forEach(fn);
  }
  /** Stops everything that runs on its own clock. `first`: the moment of Pause; later calls catch what started while paused. */
  function holdStill(first) {
    try {
      document.getAnimations().forEach(function (a) {
        if (a.playState !== 'running') return;
        // a transition that starts while paused is usually the result of an edit: show where it ends
        if (!first && RCSSTransition && a instanceof RCSSTransition) { a.finish(); return; }
        a.pause(); pausedAnims.push(a);
      });
    } catch (err) { /* ignore */ }
    if (rMediaPause) eachMedia(function (m) {
      try { if (!m.paused && !m.ended) { rMediaPause.call(m); if (pausedMedia.indexOf(m) < 0) pausedMedia.push(m); } } catch (err) { /* ignore */ }
    });
    try {
      document.querySelectorAll('svg').forEach(function (s) {
        if (s.ownerSVGElement || typeof s.pauseAnimations !== 'function' || s.animationsPaused()) return;
        s.pauseAnimations(); pausedSvgs.push(s);
      });
    } catch (err) { /* ignore */ }
    audioCtxs.forEach(function (c) {
      try { if (c.state === 'running' && pausedAudio.indexOf(c) < 0) { c.suspend(); pausedAudio.push(c); } } catch (err) { /* ignore */ }
    });
  }
  function resumeHeld() {
    pausedAnims.forEach(function (a) { try { if (a.playState === 'paused') a.play(); } catch (err) { /* ignore */ } });
    pausedMedia.forEach(function (m) {
      try { if (m.paused) { var pr = rMediaPlay.call(m); if (pr && pr.catch) pr.catch(function () { /* autoplay refused */ }); } } catch (err) { /* ignore */ }
    });
    pausedSvgs.forEach(function (s) { try { s.unpauseAnimations(); } catch (err) { /* ignore */ } });
    pausedAudio.forEach(function (c) { try { if (c.state === 'suspended') c.resume(); } catch (err) { /* ignore */ } });
    pausedAnims = []; pausedMedia = []; pausedSvgs = []; pausedAudio = [];
  }
  /** Edit mode: SMIL animations stand still at the time the stopped clock shows. */
  function settleSmil() {
    try {
      var ahead = (frozenAt >= 0 ? frozenAt : rNow()) - rNow();
      document.querySelectorAll('svg').forEach(function (s) {
        if (s.ownerSVGElement || typeof s.pauseAnimations !== 'function' || s.animationsPaused()) return;
        s.pauseAnimations();
        s.setCurrentTime(Math.max(0, s.getCurrentTime() + ahead / 1000));
      });
    } catch (err) { /* ignore */ }
  }
  // housekeeping: resets the busy-wait guard and, while paused, stops (every frame) whatever the page started meanwhile;
  // otherwise it only ticks slowly, so the canvas does not render frames for nothing
  var houseTimer = 0;
  function house() {
    houseTimer = 0;
    spin = 0;
    if (livePaused) holdStill(false);
    if (livePaused && rRaf) rRaf(house); else houseTimer = rSetTimeout(house, 250);
  }
  if (CLOCK) house();
  function setLivePaused(p) {
    if (!BOOT.live || p === livePaused) return;
    if (p) {
      freezeClock(); livePaused = true;
      pausedAnims = []; pausedMedia = []; pausedSvgs = []; pausedAudio = [];
      holdStill(true);
      if (houseTimer) { rClearTimeout(houseTimer); house(); } // from now on every frame
      send({ type: 'runtime-count', count: scanRuntime() });
    } else {
      thawClock(); livePaused = false;
      resumeHeld();
      if (editing) commitEditing();
      setSelection(null, { silent: true });
    }
    liveOn = !livePaused;
    if (liveOn) host.style.setProperty('display', 'none'); else host.style.removeProperty('display');
    updateOverlay(true);
  }
  /** Every editor handler goes through here so it is inert while the page is playing. */
  function onWin(name, fn, opt) {
    window.addEventListener(name, function (e) { if (!liveOn && !replaying) fn(e); }, opt);
  }
  var interactOn = false;
  var replaying = false;
  // grid + alignment snapping while moving/resizing; Ctrl/Cmd held during a drag bypasses it
  var snapCfg = { grid: true, size: 8, objects: true };
  function setSnapCfg(c) {
    if (!c) return;
    if (typeof c.grid === 'boolean') snapCfg.grid = c.grid;
    if (typeof c.objects === 'boolean') snapCfg.objects = c.objects;
    if (typeof c.size === 'number' && isFinite(c.size) && c.size >= 1 && c.size <= 500) snapCfg.size = c.size;
  }

  // ---- styles
  var style = document.createElement('style');
  style.setAttribute('data-wysiwyg-ui', '');
  var css = '';
  if (BOOT.neutralize) {
    css += '*,*::before,*::after{animation-duration:.001s!important;animation-delay:0s!important;animation-iteration-count:1!important;animation-fill-mode:both!important;transition:none!important;scroll-behavior:auto!important;}';
  }
  css += '[data-wysiwyg-current]{opacity:1!important;visibility:visible!important;}';
  css += '[data-wysiwyg-hide]{visibility:hidden!important;pointer-events:none!important;}';
  css += '[data-wysiwyg-editing]{cursor:text;}';
  // edit view = end state of a slide: steps a Marp deck reveals one by one are all shown
  if (!BOOT.live) css += '[data-bespoke-marp-fragment=inactive]{visibility:visible!important;}';
  style.textContent = css;
  document.documentElement.appendChild(style);

  // ---- overlay (shadow DOM so page CSS cannot touch it)
  var host = document.createElement('div');
  host.setAttribute('data-wysiwyg-ui', '');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  var shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML =
    '<style>*{box-sizing:border-box}.box{position:fixed;pointer-events:none;border:1px solid #2f7bff}' +
    '.hover{border-color:#7aa8ff;background:rgba(47,123,255,.06)}' +
    '.sel{border:2px solid #2f7bff}.sel.runtime{border:2px dashed #e5484d}.sel.editing{border-style:dashed;border-color:#22a559}' +
    '.chip{position:absolute;left:-2px;top:-22px;background:#2f7bff;color:#fff;font:600 11px/18px system-ui,sans-serif;padding:0 6px;border-radius:3px;white-space:nowrap}' +
    '.sel.runtime .chip{background:#e5484d}.sel.editing .chip{background:#22a559}' +
    '.h{position:absolute;width:10px;height:10px;background:#fff;border:1.5px solid #2f7bff;border-radius:2px;pointer-events:auto}' +
    '.guide{position:fixed;background:#ff4fa3;pointer-events:none}' +
    '.svgin{position:fixed;box-sizing:border-box;border:2px solid #22a559;border-radius:3px;background:#fff;color:#222;padding:0 6px;outline:none;pointer-events:auto}' +
    '.grid{position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none}</style>' +
    '<div class="grid" id="grid" style="display:none"></div>' +
    '<div id="guides"></div>' +
    '<div class="box hover" id="hover" style="display:none"></div>' +
    '<div class="box sel" id="sel" style="display:none"><div class="chip" id="chip"></div></div>';
  var gridBox = shadow.getElementById('grid');
  var guideBox = shadow.getElementById('guides');
  var hoverBox = shadow.getElementById('hover');
  var selBox = shadow.getElementById('sel');
  var chip = shadow.getElementById('chip');
  var HANDLES = [['nw', 0, 0, 'nwse-resize'], ['n', .5, 0, 'ns-resize'], ['ne', 1, 0, 'nesw-resize'], ['e', 1, .5, 'ew-resize'], ['se', 1, 1, 'nwse-resize'], ['s', .5, 1, 'ns-resize'], ['sw', 0, 1, 'nesw-resize'], ['w', 0, .5, 'ew-resize']];
  /**
   * Offset of a 10px handle along one axis (f: 0 start, .5 middle, 1 end), relative to the padding box of the selection frame
   * (2px inside the element's edge). A handle lies on the outside of the frame, so the element's own area stays free for moving
   * it; around a short or narrow box (`tight`) it keeps a gap, so it does not cover the text either.
   */
  function handlePos(f, tight) {
    if (f === 0) return tight ? '-14px' : '-9px';
    if (f === 1) return tight ? 'calc(100% + 4px)' : 'calc(100% - 1px)';
    return 'calc(50% - 5px)';
  }
  var handleEls = HANDLES.map(function (h) {
    var d = document.createElement('div');
    d.className = 'h';
    d.setAttribute('data-h', h[0]);
    d.style.left = handlePos(h[1], false);
    d.style.top = handlePos(h[2], false);
    d.style.cursor = h[3];
    selBox.appendChild(d);
    return d;
  });
  document.documentElement.appendChild(host);
  if (liveOn) host.style.setProperty('display', 'none');

  function isUi(n) { return n === host || (n && n.nodeType === 1 && n.hasAttribute && n.hasAttribute('data-wysiwyg-ui')); }

  // ---- runtime element tracking
  var IMPLICIT_OK = { html: 1, head: 1, body: 1, tbody: 1, thead: 1, tfoot: 1, colgroup: 1 };
  var createdDuringEdit = new WeakSet();
  var editing = null;

  // Renderless wrapper components of in-DOM templates (Vue <transition>, <keep-alive>, <suspense>) hand their attributes
  // down to the element they render, so that element carries the wrapper's data-wysiwyg-id instead of its own. Such
  // an element is given the id of the wrapper's child it was made from, or none when that is not clear.
  var ALIAS = BOOT.alias || {};
  var ALIAS_IDS = Object.keys(ALIAS);
  function aliasTarget(el, al) {
    var c = al.kids.filter(function (k) { return k[1] === el.localName; });
    if (c.length > 1) c = c.filter(function (k) { return k[2].every(function (t) { return el.classList.contains(t); }); });
    return c.length === 1 ? c[0][0] : null;
  }
  function idOf(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return null;
    var v = el.getAttribute('data-wysiwyg-id');
    if (v === null) return null;
    if (ALIAS_IDS.length && Object.prototype.hasOwnProperty.call(ALIAS, v) && el.localName !== ALIAS[v].tag) {
      var t = aliasTarget(el, ALIAS[v]);
      if (t === null) { el.removeAttribute('data-wysiwyg-id'); return null; }
      v = String(t);
      el.setAttribute('data-wysiwyg-id', v);
    }
    var n = parseInt(v, 10);
    return isFinite(n) ? n : null;
  }
  /** Corrects the ids of everything a wrapper component rendered so far; true when there was something to look at. */
  function fixAliases() {
    var any = false;
    for (var i = 0; i < ALIAS_IDS.length; i++) {
      var l = document.querySelectorAll('[data-wysiwyg-id="' + ALIAS_IDS[i] + '"]');
      for (var j = 0; j < l.length; j++) { any = true; idOf(l[j]); }
    }
    return any;
  }
  function isRuntime(el) {
    if (!el || el.nodeType !== 1 || isUi(el)) return false;
    if (idOf(el) !== null) return false;
    if (el.namespaceURI === XHTML && IMPLICIT_OK[el.localName]) return false;
    if (createdDuringEdit.has(el)) return false;
    if (el.closest && el.closest('[data-wysiwyg-ui]')) return false;
    return true;
  }
  /** Every live element made from source element `id`: x-for / v-for and cloneNode() give all copies the same id. */
  function allById(id) {
    var l = document.querySelectorAll('[data-wysiwyg-id="' + id + '"]');
    if (!l.length && ALIAS_IDS.length && fixAliases()) l = document.querySelectorAll('[data-wysiwyg-id="' + id + '"]');
    return l;
  }
  /** The live element of source element `id`; of several copies the selected one, else the first. */
  function byId(id) {
    if (sel && sel.id === id && sel.el.isConnected && idOf(sel.el) === id) return sel.el;
    var l = allById(id);
    return l.length ? l[0] : null;
  }

  // ---- inline serialization (must mirror src/core/tokens.ts)
  function hasBlockDesc(el) {
    var all = el.getElementsByTagName('*');
    for (var i = 0; i < all.length; i++) {
      var d = all[i];
      if (isUi(d)) continue;
      if (d.namespaceURI !== XHTML) return true;
      var t = d.localName;
      if (!(INLINE.has(t) || t === 'br' || t === 'wbr')) return true;
    }
    return false;
  }
  function isAtomEl(el) {
    if (el.namespaceURI !== XHTML) return true;
    var t = el.localName;
    if (ATOM.has(t) || !INLINE.has(t)) return true;
    return hasBlockDesc(el);
  }
  function attrsOf(el) {
    var out = [];
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (a.name.indexOf('data-wysiwyg') === 0 || a.name === 'contenteditable' || a.name === 'spellcheck') continue;
      out.push([a.name, a.value]);
    }
    return out;
  }
  /** A script-made wrapper around text of the page (a word <span> of a split headline, a highlighter's <span>): in the flat form its text counts, the wrapper does not. */
  function flatThrough(n) {
    return n.namespaceURI === XHTML && !ATOM.has(n.localName) && n.localName !== 'br' && !n.shadowRoot && /\S/.test(n.textContent || '');
  }
  function isDeepLast(n, root) {
    for (; n && n !== root; n = n.parentNode) {
      for (var s = n.nextSibling; s; s = s.nextSibling) { if (!(s.nodeType === 3 && s.data === '') && !isUi(s)) return false; }
    }
    return true;
  }
  /**
   * `stop` ({node, offset}, a DOM position) ends the walk there: the items are what lies before that position.
   * `flat`: script-made wrappers are unwrapped (see flatThrough), so text a script only re-arranged reads like the file's.
   */
  function serialize(root, stop, flat) {
    var items = [];
    var run = '';
    var done = false;
    // where line breaks are kept as typed (<pre>, white-space: pre-wrap), Enter means a newline character, not a <br>
    var keepsNewlines = /^(pre|break-spaces)/.test(rGetComputedStyle(root).whiteSpace);
    function flush() { if (run) { items.push({ t: 's', v: run }); run = ''; } }
    /** flat form: a block-level wrapper separates its text from the text around it */
    function sep() {
      var last = items[items.length - 1];
      if (run ? /\S$/.test(run) : !!last && last.t === 's' && /\S$/.test(last.v)) run += ' ';
    }
    function walk(parent) {
      var kids = parent.childNodes;
      for (var i = 0; i < kids.length && !done; i++) {
        if (stop && stop.node === parent && stop.offset === i) { done = true; return; }
        var n = kids[i];
        if (n.nodeType === 3) {
          if (stop && stop.node === n) { run += n.data.replace(/\r/g, '').slice(0, stop.offset); done = true; return; }
          run += n.data.replace(/\r/g, '');
          continue;
        }
        if (n.nodeType === 8) { flush(); items.push({ t: 'm', v: n.data }); continue; }
        if (n.nodeType !== 1 || isUi(n)) continue;
        var tag = n.localName;
        var id = idOf(n);
        // a formula a script drew (KaTeX): an opaque piece whose source is its TeX between delimiters
        var fx = id === null ? mathNodeOf(n) : null;
        if (fx) {
          var ftex = texOf(fx);
          if (ftex !== null) { flush(); items.push({ t: 'f', tex: ftex, display: fx.classList.contains('katex-display') }); continue; }
        }
        if (id === null && isRuntime(n)) {
          if (flat && flatThrough(n)) {
            var blk = !/^inline/.test(rGetComputedStyle(n).display);
            if (blk) sep();
            walk(n);
            if (blk && !done) sep();
            continue;
          }
          if (flat && tag === 'br') { sep(); continue; }
          flush(); items.push({ t: 'r' }); continue;
        }
        if (tag === 'br' && id === null && keepsNewlines && createdDuringEdit.has(n)) {
          // the last one only makes the new empty line visible while typing
          if (!isDeepLast(n, root)) run += '\n';
          continue;
        }
        if (tag === 'br') { flush(); items.push({ t: 'a', id: id, tag: 'br' }); continue; }
        if (id !== null) {
          if (isAtomEl(n)) { flush(); items.push({ t: 'a', id: id, tag: tag }); }
          else { flush(); items.push({ t: 'o', id: id, tag: tag }); walk(n); flush(); if (!done) items.push({ t: 'x', id: id, tag: tag }); }
          continue;
        }
        // element created by the browser while editing
        var nt = tag === 'strike' ? 's' : tag;
        if (n.namespaceURI === XHTML && NEW_OK.has(nt)) {
          flush();
          items.push({ t: 'o', id: null, tag: nt, attrs: nt === 'a' ? attrsOf(n) : [] });
          walk(n); flush();
          if (!done) items.push({ t: 'x', id: null, tag: nt });
        } else if (tag === 'div' || tag === 'p') {
          // block created by Enter: becomes a line break, content unwrapped
          flush();
          var last = items[items.length - 1];
          if (items.length && !(last.t === 'a' && last.tag === 'br')) items.push({ t: 'a', id: null, tag: 'br' });
          walk(n); flush();
          if (!done && n.nextSibling) items.push({ t: 'a', id: null, tag: 'br' });
        } else {
          walk(n); // unwrap span/font/other junk
        }
      }
    }
    walk(root);
    flush();
    return items;
  }

  // ---- text root resolution
  // Whether an element is part of a sentence or a box of its own is decided by how the page lays it out (computed
  // display), not by its tag: a <span> badge with display:inline-flex, a <span> that is a flex item or display:block
  // and an <a> button are boxes; a <b> or a link inside a paragraph runs along in the text.
  function hasDirectText(p) {
    for (var i = 0; i < p.childNodes.length; i++) { var c = p.childNodes[i]; if (c.nodeType === 3 && /\S/.test(c.data)) return true; }
    return false;
  }
  /** Can text be typed directly into `p`: it holds text itself, or everything in it sits in a line (no block children). */
  function holdsText(p) {
    if (p.namespaceURI !== XHTML || NOT_ROOT.has(p.localName)) return false;
    if (hasDirectText(p)) return true;
    for (var i = 0; i < p.children.length; i++) {
      var c = p.children[i];
      if (isUi(c) || c.localName === 'br' || c.localName === 'wbr') continue;
      var d = rGetComputedStyle(c).display;
      if (d !== 'none' && d !== 'contents' && d.indexOf('inline') !== 0) return false;
    }
    return true;
  }
  /** `el` runs along in the text of its parent (which then is what gets edited or selected). */
  function inFlow(el) {
    var p = el.parentElement;
    if (!p || el.namespaceURI !== XHTML || !INLINE.has(el.localName) || idOf(el) === null || idOf(p) === null) return false;
    if (rGetComputedStyle(el).display !== 'inline') return false;
    return holdsText(p);
  }
  function resolveTextRoot(target) {
    var el = target;
    while (el && el.nodeType === 1 && (isUi(el) || (idOf(el) === null && !(el.namespaceURI === XHTML && IMPLICIT_OK[el.localName])))) el = el.parentElement;
    if (!el) return null;
    // climb out of inline wrappers, as long as the parent is a text container itself
    while (inFlow(el)) el = el.parentElement;
    if (el.namespaceURI !== XHTML || NOT_ROOT.has(el.localName) || idOf(el) === null) return null;
    if (el.shadowRoot) return null;
    var hasEl = false, tagInline = true, wrappers = true;
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (isUi(c)) continue;
      hasEl = true;
      if (!(INLINE.has(c.localName) || c.localName === 'br')) tagInline = false;
      if (!(isRuntime(c) && flatThrough(c))) wrappers = false;
    }
    if (!hasEl || hasDirectText(el)) return el;
    // only element children: text can be typed when they sit in a line or are a script's wrappers around the text; a container of blocks is not a text
    return tagInline || wrappers || holdsText(el) ? el : null;
  }
  /** Text that is not on screen at the point (x, y) through `first`: the selected element when the pointer is on it, then whatever lies below (a label under a line of a drawing). */
  function textAt(x, y) {
    function ok(c) {
      if (!c || c.nodeType !== 1 || isUi(c) || isRuntime(c)) return null;
      var st = svgTextOf(c);
      if (st) return isRuntime(st) ? null : st;
      if (c.namespaceURI !== XHTML) return null;
      var r = resolveTextRoot(c);
      return r && hasDirectText(r) ? r : null;
    }
    if (sel && sel.el.isConnected) {
      var sr = sel.el.getBoundingClientRect();
      if (x >= sr.left && x <= sr.right && y >= sr.top && y <= sr.bottom) { var a = ok(sel.el); if (a) return a; }
    }
    var list = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
    for (var i = 0; i < list.length && i < 16; i++) { var b = ok(list[i]); if (b) return b; }
    return null;
  }
  /** The page element at a point, looking through the editor's own overlay (resize handles). */
  function pageElementAt(x, y) {
    var list = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
    for (var i = 0; i < list.length; i++) { if (!isUi(list[i]) && !(list[i].closest && list[i].closest('[data-wysiwyg-ui]'))) return list[i]; }
    return null;
  }

  // ---- selection + overlay
  var sel = null; // {el, id, runtime}
  var hoverEl = null;
  var lastRectKey = '';

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  function selectable(el) { return el && el.nodeType === 1 && !isUi(el) && el !== document.documentElement; }

  function describe(el, light) {
    var cs = rGetComputedStyle(el);
    var runtime = isRuntime(el);
    var svgPart = isSvgPart(el);
    var foreignInner = el.namespaceURI !== XHTML && el.localName !== 'svg' && !svgPart;
    var display = cs.display;
    // a script-made drawing part can be dragged too: the move is written into the data the script draws it from
    var runtimeSvg = runtime && svgPart && RUNTIME_MOVE.test(el.localName);
    var movable = (!runtime || runtimeSvg) && !foreignInner && (svgPart || display !== 'inline') && el !== document.body;
    var inlineStatic = !svgPart && display === 'inline' && cs.position === 'static';
    var tr = !runtime && !foreignInner ? resolveTextRoot(el) : null;
    return {
      id: idOf(el),
      tag: el.localName,
      copies: light || idOf(el) === null ? 1 : allById(idOf(el)).length,
      runtime: runtime,
      rect: rectOf(el),
      movable: movable && !inlineStatic,
      resizable: movable && !inlineStatic && !svgPart,
      moveBlockedReason: inlineStatic ? 'inline element: set display to block/inline-block to move it' : foreignInner ? 'This SVG part cannot be moved here' : null,
      textEditable: !!tr || !!svgTextOf(el),
      textRootId: tr ? idOf(tr) : null,
      isImage: el.localName === 'img',
      position: cs.position,
      display: display,
    };
  }

  function setSelection(el, opts) {
    opts = opts || {};
    if (!el || !selectable(el)) { sel = null; selBox.style.display = 'none'; send({ type: 'select', info: null }); return; }
    sel = { el: el, id: idOf(el), runtime: isRuntime(el) };
    var info = describe(el);
    updateOverlay(true);
    if (!opts.silent) send({ type: 'select', info: info });
  }

  function updateOverlay(force) {
    if (hoverEl && hoverEl.isConnected && !editing) {
      var hr = rectOf(hoverEl);
      hoverBox.style.cssText = 'display:block;left:' + hr.x + 'px;top:' + hr.y + 'px;width:' + hr.w + 'px;height:' + hr.h + 'px';
    } else hoverBox.style.display = 'none';
    if (!sel || !sel.el.isConnected) { selBox.style.display = 'none'; return; }
    var r = rectOf(sel.el);
    var key = [r.x, r.y, r.w, r.h, !!editing, sel.runtime].join(',');
    if (!force && key === lastRectKey) return;
    lastRectKey = key;
    selBox.style.cssText = 'display:block;left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.w + 'px;height:' + r.h + 'px';
    selBox.className = 'box sel' + (sel.runtime ? ' runtime' : '') + (editing ? ' editing' : '');
    var d = sel.runtime ? 'script-generated · edited at its source' : '&lt;' + sel.el.localName + '&gt; ' + Math.round(r.w) + '×' + Math.round(r.h);
    chip.innerHTML = editing ? 'editing text · Esc to finish' : d;
    chip.style.top = r.y < 26 ? (r.h + 4) + 'px' : '-22px';
    var showH = !sel.runtime && !editing && !interactOn && describe(sel.el, true).resizable; // Interact: handles would cover small page controls
    // on a short or narrow box the handles would lie over its text and take the double-click: put them around it instead
    var tight = r.h < 30 || r.w < 30;
    handleEls.forEach(function (h, i) {
      h.style.display = showH ? 'block' : 'none';
      var fx = HANDLES[i][1], fy = HANDLES[i][2];
      h.style.left = handlePos(fx, tight);
      h.style.top = handlePos(fy, tight);
    });
  }
  rSetInterval(function () { updateOverlay(false); }, 200);
  window.addEventListener('scroll', function () { updateOverlay(true); }, true);
  window.addEventListener('resize', function () { updateOverlay(true); });

  // pick the element a click should select
  function pick(target, alt) {
    var el = target;
    if (el && el.nodeType === 3) el = el.parentElement;
    while (el && isUi(el)) el = el.parentElement;
    if (!el) return null;
    if (el === document.documentElement) return document.body || null;
    if (alt) return el;
    if (el.namespaceURI === SVGNS && el.localName !== 'svg') {
      // drawings: a click on text selects the text, a click on a shape selects its card (the <g transform=...> around it)
      var st = svgTextOf(el);
      if (st) return st;
      var g = el.parentElement;
      if (el.localName !== 'g' && g && g.localName === 'g' && g.hasAttribute('transform') && idOf(g) !== null) return g;
      return el;
    }
    // climb out of inline text wrappers (b/i/span/a in a sentence) to the paragraph-like parent; a badge, a button-like
    // link or a counter is a thing of its own and stays selected itself
    while (el.parentElement !== document.body && (inFlow(el) || lineOfText(el)) && !standsAlone(el)) el = el.parentElement;
    return el;
  }
  /**
   * An inline tag laid out as a line of its own inside a text (`<div class="badge"><strong>4.9</strong>from 12,480 reviews</div>`
   * with strong{display:block}): one click means the box that holds the text, a double-click still edits the line itself.
   */
  function lineOfText(el) {
    var p = el.parentElement;
    if (!p || el.namespaceURI !== XHTML || !INLINE.has(el.localName) || idOf(el) === null || idOf(p) === null) return false;
    if (!hasDirectText(p) || NOT_ROOT.has(p.localName)) return false;
    var cs = rGetComputedStyle(el);
    return /^(block|flow-root|list-item)$/.test(cs.display) && (cs.position === 'static' || cs.position === 'relative') && cs.float === 'none';
  }
  /** An inline element the user sees as its own object: it has a box look (background, border, padding) without sitting in a sentence, or a script reads a number from it. */
  function standsAlone(el) {
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (a.name.indexOf('data-') === 0 && a.name.indexOf('data-wysiwyg') !== 0 && /^\s*-?\d+([.,]\d+)?\s*$/.test(a.value)) return true;
    }
    if (hasDirectText(el.parentElement)) return false;
    var cs = rGetComputedStyle(el);
    if (cs.backgroundImage !== 'none' || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(cs.backgroundColor)) return true;
    var sides = ['Top', 'Right', 'Bottom', 'Left'];
    for (var k = 0; k < 4; k++) {
      if (cs['border' + sides[k] + 'Style'] !== 'none' && parseFloat(cs['border' + sides[k] + 'Width']) > 0) return true;
      if (parseFloat(cs['padding' + sides[k]]) > 0) return true;
    }
    return false;
  }

  // ---- pointer handling
  var drag = null;
  var downInfo = null;

  function toLocalScale(el) {
    if (el.namespaceURI === SVGNS && el.localName !== 'svg' && el.parentNode && el.parentNode.getScreenCTM) {
      // inside a drawing one user unit is not one screen pixel: use the scale of the parent coordinate system
      var m = el.parentNode.getScreenCTM();
      if (m) {
        var kx = Math.hypot(m.a, m.b), ky = Math.hypot(m.c, m.d);
        return { sx: isFinite(kx) && kx > 0 ? kx : 1, sy: isFinite(ky) && ky > 0 ? ky : 1 };
      }
    }
    var r = el.getBoundingClientRect();
    var sx = el.offsetWidth ? r.width / el.offsetWidth : 1;
    var sy = el.offsetHeight ? r.height / el.offsetHeight : 1;
    if (!isFinite(sx) || sx === 0) sx = 1;
    if (!isFinite(sy) || sy === 0) sy = 1;
    // use ancestor-scale only (ignore own rotation): compare with parent
    return { sx: sx, sy: sy };
  }

  function unitOf(v) {
    var m = /^(-?[\d.]+)(px|%|vw|vh|em|rem)$/.exec((v || '').trim());
    return m ? m[2] : null;
  }
  function pxToUnit(px, unit, axisSize, el) {
    switch (unit) {
      case '%': return round(px / axisSize * 100) + '%';
      case 'vw': return round(px / window.innerWidth * 100) + 'vw';
      case 'vh': return round(px / window.innerHeight * 100) + 'vh';
      case 'em': return round(px / (parseFloat(rGetComputedStyle(el).fontSize) || 16)) + 'em';
      case 'rem': return round(px / (parseFloat(rGetComputedStyle(document.documentElement).fontSize) || 16)) + 'rem';
      default: return round(px) + 'px';
    }
  }
  function round(n) { return Math.round(n * 100) / 100; }

  function containingSize(el, axis) {
    var p = el.offsetParent || document.documentElement;
    var cs = rGetComputedStyle(el);
    if (cs.position === 'fixed') return axis === 'x' ? window.innerWidth : window.innerHeight;
    if (el.offsetParent === null || p === document.body) {
      var b = p === document.body ? document.documentElement : p;
      return axis === 'x' ? b.clientWidth : b.clientHeight;
    }
    return axis === 'x' ? p.clientWidth : p.clientHeight;
  }

  /**
   * Is the inset property (left/top/right/bottom) `auto`? getComputedStyle cannot tell: for a positioned element it
   * returns the resolved px value, also for an inset the stylesheet left at auto. The Typed OM keeps the computed value
   * (the keyword stays `auto`); without it the resolved value is all there is.
   */
  var rComputedStyleMap = Element.prototype.computedStyleMap;
  function insetAuto(el, cs, p) {
    if (rComputedStyleMap) {
      try {
        var v = rComputedStyleMap.call(el).get(p);
        if (v) return String(v) === 'auto';
      } catch (err) { /* fall back */ }
    }
    return cs[p] === 'auto';
  }

  function planMove(el) {
    var cs = rGetComputedStyle(el);
    var pos = cs.position;
    var plan = { el: el, mode: 'static', start: {} };
    if (pos === 'absolute' || pos === 'fixed') {
      plan.mode = 'abs';
      var st = el.style;
      // which insets anchor the element: the specified/computed keyword decides, the resolved px are the start values
      var aL = insetAuto(el, cs, 'left'), aR = insetAuto(el, cs, 'right'), aT = insetAuto(el, cs, 'top'), aB = insetAuto(el, cs, 'bottom');
      var useRight = (aL && !aR) || (st.right !== '' && st.left === '');
      var useBottom = (aT && !aB) || (st.bottom !== '' && st.top === '');
      plan.hx = useRight ? 'right' : 'left';
      plan.vy = useBottom ? 'bottom' : 'top';
      plan.start.x = parseFloat(useRight ? cs.right : cs.left) || 0;
      plan.start.y = parseFloat(useBottom ? cs.bottom : cs.top) || 0;
      // both insets auto (static position): left/top, starting from the resolved value, which is that static position
    } else if (pos === 'relative' || pos === 'sticky') {
      plan.mode = 'rel';
      plan.hx = 'left'; plan.vy = 'top';
      plan.start.x = parseFloat(cs.left) || 0;
      plan.start.y = parseFloat(cs.top) || 0;
    } else {
      plan.mode = 'static';
      var t = (cs.translate || 'none');
      var m = t === 'none' ? [] : t.split(/\s+/).map(parseFloat);
      plan.start.x = m[0] || 0;
      plan.start.y = m[1] || 0;
    }
    plan.unitX = unitOf(el.style.getPropertyValue(plan.hx || 'translate'));
    plan.unitY = unitOf(el.style.getPropertyValue(plan.vy || 'translate'));
    plan.orig = {};
    ['left', 'top', 'right', 'bottom', 'width', 'height', 'translate'].forEach(function (p) { plan.orig[p] = el.style.getPropertyValue(p); plan.orig[p + '!'] = el.style.getPropertyPriority(p); });
    plan.scale = toLocalScale(el);
    plan.csz = { x: containingSize(el, 'x'), y: containingSize(el, 'y') };
    // viewport position of the coordinate origin the left/top/right/bottom/translate values count from, so the grid lines up with them
    var r0 = el.getBoundingClientRect();
    plan.rect0 = { x: r0.left, y: r0.top, w: r0.width, h: r0.height };
    var mg = function (p) { return plan.mode === 'abs' ? parseFloat(cs[p]) || 0 : 0; };
    var kx = plan.scale.sx, ky = plan.scale.sy;
    plan.origin = {
      x: plan.hx === 'right' ? r0.right + (plan.start.x + mg('marginRight')) * kx : r0.left - (plan.start.x + mg('marginLeft')) * kx,
      y: plan.vy === 'bottom' ? r0.bottom + (plan.start.y + mg('marginBottom')) * ky : r0.top - (plan.start.y + mg('marginTop')) * ky,
    };
    return plan;
  }

  function snapTo(v, grid) { return Math.round(v / grid) * grid; }

  /** grid: 0 = off, else the cell size in local px; fixX/fixY: axis already positioned by an object alignment */
  function applyMove(plan, dx, dy, grid, fixX, fixY) {
    var el = plan.el;
    var ldx = dx / plan.scale.sx, ldy = dy / plan.scale.sy;
    var out = {};
    if (plan.mode === 'static') {
      var x = plan.start.x + ldx, y = plan.start.y + ldy;
      if (grid && !fixX) x = snapTo(x, grid);
      if (grid && !fixY) y = snapTo(y, grid);
      out['translate'] = round(x) + 'px ' + round(y) + 'px';
    } else {
      var sx = plan.hx === 'right' ? -1 : 1, sy = plan.vy === 'bottom' ? -1 : 1;
      var nx = plan.start.x + sx * ldx, ny = plan.start.y + sy * ldy;
      if (grid && !fixX) nx = snapTo(nx, grid);
      if (grid && !fixY) ny = snapTo(ny, grid);
      out[plan.hx] = pxToUnit(nx, plan.unitX, plan.csz.x, el);
      out[plan.vy] = pxToUnit(ny, plan.unitY, plan.csz.y, el);
    }
    Object.keys(out).forEach(function (k) { el.style.setProperty(k, out[k]); });
    return out;
  }

  function planResize(el, handle) {
    var plan = planMove(el);
    var cs = rGetComputedStyle(el);
    plan.handle = handle;
    plan.w0 = parseFloat(cs.width) || el.offsetWidth;
    plan.h0 = parseFloat(cs.height) || el.offsetHeight;
    plan.unitW = unitOf(el.style.getPropertyValue('width'));
    plan.unitH = unitOf(el.style.getPropertyValue('height'));
    plan.canPos = plan.mode !== 'static' || /n|w/.test(handle);
    return plan;
  }
  function applyResize(plan, dx, dy, keepAspect, grid) {
    var el = plan.el, h = plan.handle;
    var ldx = dx / plan.scale.sx, ldy = dy / plan.scale.sy;
    var w = plan.w0, hh = plan.h0, mx = 0, my = 0;
    if (h.indexOf('e') >= 0) w = plan.w0 + ldx;
    if (h.indexOf('w') >= 0) { w = plan.w0 - ldx; mx = ldx; }
    if (h.indexOf('s') >= 0) hh = plan.h0 + ldy;
    if (h.indexOf('n') >= 0) { hh = plan.h0 - ldy; my = ldy; }
    if (keepAspect && plan.w0 && plan.h0) {
      var ar = plan.w0 / plan.h0;
      if (h.length === 2 || h === 'e' || h === 'w') { hh = w / ar; } else { w = hh * ar; }
      if (h.indexOf('n') >= 0) my = plan.h0 - hh;
      if (h.indexOf('w') >= 0) mx = plan.w0 - w;
    } else if (grid) {
      // put the dragged edge on the grid when the element is positioned from that side (left/top for the e/s edge too,
      // right/bottom for the e/s edge only), otherwise snap the size
      var posX = plan.mode !== 'static' && plan.hx === 'left', posY = plan.mode !== 'static' && plan.vy === 'top';
      var negX = plan.mode !== 'static' && plan.hx === 'right', negY = plan.mode !== 'static' && plan.vy === 'bottom';
      if (h.indexOf('e') >= 0) w = posX ? snapTo(plan.start.x + w, grid) - plan.start.x : negX ? plan.w0 + plan.start.x - snapTo(plan.start.x - (w - plan.w0), grid) : snapTo(w, grid);
      if (h.indexOf('w') >= 0) { if (posX) mx = snapTo(plan.start.x + mx, grid) - plan.start.x; else mx = plan.w0 - snapTo(w, grid); w = plan.w0 - mx; }
      if (h.indexOf('s') >= 0) hh = posY ? snapTo(plan.start.y + hh, grid) - plan.start.y : negY ? plan.h0 + plan.start.y - snapTo(plan.start.y - (hh - plan.h0), grid) : snapTo(hh, grid);
      if (h.indexOf('n') >= 0) { if (posY) my = snapTo(plan.start.y + my, grid) - plan.start.y; else my = plan.h0 - snapTo(hh, grid); hh = plan.h0 - my; }
    }
    w = Math.max(4, w); hh = Math.max(4, hh);
    // the edge opposite to the dragged one stays where it is
    if (h.indexOf('w') >= 0) mx = plan.w0 - w;
    if (h.indexOf('n') >= 0) my = plan.h0 - hh;
    var out = {};
    if (h !== 'n' && h !== 's') out.width = pxToUnit(w, plan.unitW, plan.csz.x, el);
    if (h !== 'e' && h !== 'w') out.height = pxToUnit(hh, plan.unitH, plan.csz.y, el);
    if (plan.mode === 'static') {
      if (mx || my) out.translate = round(plan.start.x + mx) + 'px ' + round(plan.start.y + my) + 'px';
    } else {
      // an element anchored at its left/top edge moves that inset for a w/n drag; one anchored at its right/bottom edge
      // moves that inset for an e/s drag (otherwise the box would grow away from the mouse); a w/n drag of a
      // right/bottom-anchored element needs only the new size
      if (mx && plan.hx === 'left') out.left = pxToUnit(plan.start.x + mx, plan.unitX, plan.csz.x, el);
      if (my && plan.vy === 'top') out.top = pxToUnit(plan.start.y + my, plan.unitY, plan.csz.y, el);
      if (h.indexOf('e') >= 0 && plan.hx === 'right' && w !== plan.w0) out.right = pxToUnit(plan.start.x - (w - plan.w0), plan.unitX, plan.csz.x, el);
      if (h.indexOf('s') >= 0 && plan.vy === 'bottom' && hh !== plan.h0) out.bottom = pxToUnit(plan.start.y - (hh - plan.h0), plan.unitY, plan.csz.y, el);
    }
    Object.keys(out).forEach(function (k) { el.style.setProperty(k, out[k]); });
    return out;
  }
  function restoreStyles(plan) {
    ['left', 'top', 'right', 'bottom', 'width', 'height', 'translate'].forEach(function (p) {
      if (plan.orig[p]) plan.el.style.setProperty(p, plan.orig[p], plan.orig[p + '!']); else plan.el.style.removeProperty(p);
    });
  }

  // ---- text inside SVG drawings: contenteditable does not work on <text>, so an input box is laid over it
  var svgEdit = null;
  function svgTextOf(el) {
    while (el && el.nodeType === 1 && el.localName === 'tspan' && el.namespaceURI === SVGNS) el = el.parentElement;
    return el && el.nodeType === 1 && el.namespaceURI === SVGNS && el.localName === 'text' ? el : null;
  }
  function beginSvgText(el) {
    if (svgEdit) endSvgText(true);
    if (idOf(el) === null || isRuntime(el)) { send({ type: 'notice', level: 'info', msg: 'This text was created by a script and has no source. It is read-only.' }); return; }
    if (el.children.length) { send({ type: 'notice', level: 'info', msg: 'This text is split into <tspan> parts: edit it in the code view.' }); return; }
    var cs = rGetComputedStyle(el), k = toLocalScale(el), r = el.getBoundingClientRect();
    var inp = document.createElement('input');
    inp.className = 'svgin';
    inp.value = el.textContent;
    inp.setAttribute('spellcheck', 'false');
    var w = Math.max(r.width + 32, 180);
    var left = cs.textAnchor === 'middle' ? r.left + r.width / 2 - w / 2 : cs.textAnchor === 'end' ? r.right - w + 8 : r.left - 8;
    inp.style.cssText = 'left:' + Math.max(0, left) + 'px;top:' + (r.top - 4) + 'px;width:' + w + 'px;height:' + (r.height + 8) + 'px;' +
      'font:' + (cs.fontWeight || 400) + ' ' + Math.max(11, (parseFloat(cs.fontSize) || 12) * k.sx) + 'px ' + cs.fontFamily + ';text-align:' + (cs.textAnchor === 'middle' ? 'center' : cs.textAnchor === 'end' ? 'right' : 'left');
    shadow.appendChild(inp);
    svgEdit = { el: el, id: idOf(el), inp: inp, orig: el.textContent };
    // the page's own key handlers (Space/arrows move through a deck) must not see what is typed here
    ['keydown', 'keyup', 'keypress'].forEach(function (n) { inp.addEventListener(n, function (e) { e.stopPropagation(); }); });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); endSvgText(true); }
      else if (e.key === 'Escape') { e.preventDefault(); endSvgText(true); } // Esc finishes and keeps the text, as in every other text (Ctrl+Z takes it back)
    });
    inp.addEventListener('blur', function () { endSvgText(true); });
    inp.focus();
    inp.select();
  }
  function endSvgText(commit) {
    var s = svgEdit;
    if (!s) return;
    svgEdit = null;
    var v = s.inp.value.replace(/[\r\n]+/g, ' ');
    s.inp.remove();
    if (commit && v !== s.orig && v.length <= 5000) {
      s.el.textContent = v;
      send({ type: 'svg-text', id: s.id, text: v });
    }
    updateOverlay(true);
  }

  // ---- grid + alignment snapping
  var SNAP_PX = 6;
  function showGrid(plan) {
    var g = snapCfg.size;
    var cx = g * plan.scale.sx, cy = g * plan.scale.sy;
    if (!snapCfg.grid || cx < 4 || cy < 4) { gridBox.style.display = 'none'; return; }
    var line = 'rgba(47,123,255,.22)';
    gridBox.style.cssText = 'display:block;background-image:linear-gradient(to right,' + line + ' 1px,transparent 1px),linear-gradient(to bottom,' + line + ' 1px,transparent 1px);' +
      'background-size:' + cx + 'px ' + cy + 'px;background-position:' + plan.origin.x + 'px ' + plan.origin.y + 'px';
  }
  function hideSnapUi() { gridBox.style.display = 'none'; guideBox.innerHTML = ''; }

  /** edges/centres of the other visible elements, as snap targets in viewport px */
  function collectTargets(el) {
    var xs = [], ys = [];
    var all = document.querySelectorAll('[data-wysiwyg-id]');
    var vw = window.innerWidth, vh = window.innerHeight;
    var n = 0;
    for (var i = 0; i < all.length && n < 800; i++) {
      var o = all[i];
      if (o === el || el.contains(o) || o === document.body || o === document.documentElement || isUi(o)) continue;
      var r = o.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) continue;
      if (o.closest('[data-wysiwyg-hide]')) continue;
      n++;
      var box = { x: r.left, y: r.top, w: r.width, h: r.height };
      xs.push({ v: r.left, r: box, c: false }, { v: r.left + r.width / 2, r: box, c: true }, { v: r.right, r: box, c: false });
      ys.push({ v: r.top, r: box, c: false }, { v: r.top + r.height / 2, r: box, c: true }, { v: r.bottom, r: box, c: false });
    }
    return { xs: xs, ys: ys };
  }
  function nearest(mine, targets) {
    var best = null;
    for (var i = 0; i < mine.length; i++) for (var j = 0; j < targets.length; j++) {
      var d = targets[j].v - mine[i];
      if (Math.abs(d) <= SNAP_PX && (!best || Math.abs(d) < Math.abs(best))) best = d;
    }
    return best;
  }
  function drawGuides(el, tg) {
    var r = el.getBoundingClientRect();
    var mx = [r.left, r.left + r.width / 2, r.right], my = [r.top, r.top + r.height / 2, r.bottom];
    var html = '', seen = {};
    function add(key, css) { if (!seen[key]) { seen[key] = 1; html += '<div class="guide" style="' + css + '"></div>'; } }
    tg.xs.forEach(function (t) {
      if (!mx.some(function (m) { return Math.abs(m - t.v) < 0.75; })) return;
      var y0 = Math.min(r.top, t.r.y), y1 = Math.max(r.bottom, t.r.y + t.r.h);
      add('x' + Math.round(t.v * 2) + ':' + Math.round(t.r.y), 'left:' + t.v + 'px;top:' + y0 + 'px;width:1px;height:' + (y1 - y0) + 'px');
    });
    tg.ys.forEach(function (t) {
      if (!my.some(function (m) { return Math.abs(m - t.v) < 0.75; })) return;
      var x0 = Math.min(r.left, t.r.x), x1 = Math.max(r.right, t.r.x + t.r.w);
      add('y' + Math.round(t.v * 2) + ':' + Math.round(t.r.x), 'left:' + x0 + 'px;top:' + t.v + 'px;width:' + (x1 - x0) + 'px;height:1px');
    });
    guideBox.innerHTML = html;
  }
  function moveWithSnap(plan, dx, dy, bypass) {
    if (bypass || (!snapCfg.grid && !snapCfg.objects)) { guideBox.innerHTML = ''; return applyMove(plan, dx, dy, 0); }
    var tg = null, sdx = dx, sdy = dy, fixX = false, fixY = false;
    if (snapCfg.objects) {
      tg = plan.targets || (plan.targets = collectTargets(plan.el));
      var r = plan.rect0;
      var ax = nearest([r.x + dx, r.x + r.w / 2 + dx, r.x + r.w + dx], tg.xs);
      var ay = nearest([r.y + dy, r.y + r.h / 2 + dy, r.y + r.h + dy], tg.ys);
      if (ax !== null) { sdx = dx + ax; fixX = true; }
      if (ay !== null) { sdy = dy + ay; fixY = true; }
    }
    var out = applyMove(plan, sdx, sdy, snapCfg.grid ? snapCfg.size : 0, fixX, fixY);
    if (tg) drawGuides(plan.el, tg); else guideBox.innerHTML = '';
    return out;
  }

  // playing: a page that cancels mousedown (Swiper's drag) would otherwise never get keyboard focus
  window.addEventListener('pointerdown', function () { if (liveOn) { try { window.focus(); } catch (_) {} } }, true);
  onWin('pointerdown', function (e) {
    if (e.button !== 0) return;
    try { window.focus(); } catch (_) {} // pointerdown is default-prevented later, which would otherwise leave keyboard focus in the shell
    var path = e.composedPath ? e.composedPath() : [];
    var inUi = path.indexOf(host) >= 0;
    if (svgEdit && !inUi) endSvgText(true);
    var target = e.target;
    if (inUi) {
      var h = path[0] && path[0].getAttribute && path[0].getAttribute('data-h');
      if (!h || !sel || sel.runtime) return;
      // a press inside the element's own box moves it, also where a handle reaches in: only the part of a handle on or
      // outside the frame resizes
      var sr = sel.el.getBoundingClientRect();
      var within = e.clientX > sr.left + 2 && e.clientX < sr.right - 2 && e.clientY > sr.top + 2 && e.clientY < sr.bottom - 2;
      target = within ? pageElementAt(e.clientX, e.clientY) : null;
      if (!target) {
        e.preventDefault();
        var plan = planResize(sel.el, h);
        drag = { kind: 'resize', plan: plan, x0: e.clientX, y0: e.clientY, moved: false, id: sel.id };
        try { document.documentElement.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        return;
      }
    }
    if (editing) {
      if (editing.root.contains(target)) return; // native caret placement
      commitEditing();
    }
    var el = pick(target, e.altKey);
    if (!el) return;
    e.preventDefault();
    if (!sel || sel.el !== el) setSelection(el);
    var info = describe(el);
    if (info.movable) {
      downInfo = { x: e.clientX, y: e.clientY, el: el, pid: e.pointerId, big: fillsView(el), told: false };
    } else downInfo = null;
  }, true);

  onWin('pointermove', function (e) {
    if (drag && e.pointerType === 'mouse' && !(e.buttons & 1)) {
      // the button was released where the canvas did not see it (outside the frame): end the drag like a release
      e.stopImmediatePropagation();
      endDrag(true);
      return;
    }
    if (drag) {
      var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      if (!drag.moved) showGrid(drag.plan);
      drag.moved = true;
      var bypass = e.ctrlKey || e.metaKey;
      if (e.shiftKey && drag.kind === 'move') { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      drag.out = drag.kind === 'move' ? moveWithSnap(drag.plan, dx, dy, bypass) : applyResize(drag.plan, dx, dy, e.shiftKey || drag.plan.el.localName === 'img' && !e.altKey, snapCfg.grid && !bypass ? snapCfg.size : 0);
      updateOverlay(true);
      e.stopImmediatePropagation();
      return;
    }
    if (downInfo && e.buttons & 1) {
      var ddx = e.clientX - downInfo.x, ddy = e.clientY - downInfo.y;
      if (downInfo.big) {
        // a background or a whole slide: a drag that starts on it is almost always meant for something else
        if (!downInfo.told && Math.abs(ddx) + Math.abs(ddy) >= 12) {
          downInfo.told = true;
          send({ type: 'notice', level: 'info', msg: 'This element fills the whole view, so dragging does not move it (it would happen by accident too easily). To move it, use the arrow keys or the position fields on the right.' });
        }
        return;
      }
      if (Math.abs(ddx) + Math.abs(ddy) >= 4 && sel && sel.el === downInfo.el) {
        drag = { kind: 'move', plan: planMove(downInfo.el), x0: downInfo.x, y0: downInfo.y, moved: false, id: sel.id, runtime: isRuntime(downInfo.el) };
        try { document.documentElement.setPointerCapture(downInfo.pid); } catch (err) { /* ignore */ }
      }
      return;
    }
    // hover
    if (!(e.buttons & 1) && !editing) {
      var t = e.target;
      var path = e.composedPath ? e.composedPath() : [];
      if (path.indexOf(host) >= 0) return;
      var h = pick(t, e.altKey);
      if (h !== hoverEl) { hoverEl = h; updateOverlay(true); send({ type: 'hover', id: h ? idOf(h) : null }); }
    }
  }, true);

  /** Does the element cover (nearly) everything that is visible? */
  function fillsView(el) {
    var r = el.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
    var w = Math.min(r.right, vw) - Math.max(r.left, 0), h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    return w >= vw * 0.9 && h >= vh * 0.9;
  }
  function restoreProp(plan, p) {
    if (plan.orig[p]) plan.el.style.setProperty(p, plan.orig[p], plan.orig[p + '!']); else plan.el.style.removeProperty(p);
  }
  /**
   * A resize the layout ignores (a flex or grid item, min-/max-width...) is not written: the width/height that did not
   * change the element's box is taken back, together with the position shift that belonged to it.
   */
  function dropIneffectiveResize(d) {
    if (d.kind !== 'resize' || !d.out || !BOOT.neutralize) return;
    var p = d.plan, el = p.el, r = el.getBoundingClientRect(), bad = [];
    if ('width' in d.out && Math.abs(r.width - p.rect0.w) < 0.25) bad.push('width');
    if ('height' in d.out && Math.abs(r.height - p.rect0.h) < 0.25) bad.push('height');
    if (!bad.length) return;
    bad.forEach(function (prop) {
      // the inset that moved together with this size (left/right for the width, top/bottom for the height)
      var pos = prop === 'width' ? ['left', 'right'] : ['top', 'bottom'];
      [prop].concat(pos).forEach(function (q) { if (q in d.out) { delete d.out[q]; restoreProp(p, q); } });
    });
    if ('translate' in d.out) { delete d.out.translate; restoreProp(p, 'translate'); }
    var why = 'the layout';
    try {
      var pd = el.parentElement ? rGetComputedStyle(el.parentElement).display : '';
      var cs = rGetComputedStyle(el);
      if (/flex/.test(pd)) why = 'its flex container (flex: ' + cs.flexGrow + ' ' + cs.flexShrink + ' ' + cs.flexBasis + ')';
      else if (/grid/.test(pd)) why = 'the grid it sits in';
    } catch (err) { /* keep */ }
    send({ type: 'notice', level: 'info', msg: 'The ' + bad.join(' and ') + ' of this element ' + (bad.length > 1 ? 'are' : 'is') + ' set by ' + why + ', so resizing has no effect here and nothing was written. Change the flex/grid values instead (Layout section or code view).' });
    if (!Object.keys(d.out).length) d.out = null;
  }

  function endDrag(commit) {
    if (!drag) return;
    var d = drag; drag = null; downInfo = null;
    hideSnapUi();
    if (d.moved && commit) dropIneffectiveResize(d);
    if (d.moved && commit && d.runtime && d.out) {
      // nothing in the file to patch: report the offset and let the shell find the data row; the page redraws from it
      var el = d.plan.el, tr = /^(-?[\d.]+)px (-?[\d.]+)px$/.exec(d.out.translate || '');
      var isC = el.localName === 'circle' || el.localName === 'ellipse';
      var ex = parseFloat(el.getAttribute(isC ? 'cx' : 'x')), ey = parseFloat(el.getAttribute(isC ? 'cy' : 'y'));
      restoreStyles(d.plan);
      if (tr && isFinite(ex) && isFinite(ey)) send({ type: 'runtime-move', tag: el.localName, x: ex, y: ey, text: el.localName === 'text' ? (el.textContent || '') : '', dx: round(parseFloat(tr[1]) - d.plan.start.x), dy: round(parseFloat(tr[2]) - d.plan.start.y) });
    } else if (d.moved && commit && d.out && d.id !== null) {
      send({ type: 'style', id: d.id, props: d.out, label: d.kind === 'move' ? 'Move' : 'Resize', coalesce: '' });
    } else if (d.moved) { restoreStyles(d.plan); }
    updateOverlay(true);
    if (sel) send({ type: 'select', info: describe(sel.el) });
  }
  onWin('pointerup', function (e) {
    if (drag) { e.stopImmediatePropagation(); endDrag(true); }
    downInfo = null;
  }, true);
  onWin('pointercancel', function () { endDrag(false); }, true);
  // A release outside the frame can get lost (no pointerup here, see the 'end-drag' message from the shell). Every way a
  // drag can end without a pointerup commits what the preview shows, exactly like a normal release: the capture is
  // lost, the frame loses the focus, the next move arrives without a pressed button, or the shell saw the release.
  onWin('lostpointercapture', function (e) { if (drag && e.target === document.documentElement) endDrag(true); }, true);
  window.addEventListener('blur', function () { if (drag) endDrag(true); });

  // KaTeX formulas carry their TeX in <annotation encoding="application/x-tex">
  function texOf(k) {
    var a = k.querySelector('annotation[encoding="application/x-tex"]');
    return a ? a.textContent : null;
  }
  function isMathClass(n) { return n.classList.contains('katex') || n.classList.contains('katex-display'); }
  /** The rendered formula that `n` is or wraps (auto-render draws into a class-less <span> that holds only the formula). */
  function mathNodeOf(n) {
    if (isMathClass(n)) return n;
    var c = n.children.length === 1 ? n.children[0] : null;
    return c && isMathClass(c) && n.textContent === c.textContent ? c : null;
  }
  function sendMathEdit(target) {
    var k = target && target.nodeType === 1 && target.closest ? target.closest('.katex') : null;
    if (!k) return false;
    var tex = texOf(k);
    if (tex === null || !tex.trim()) return false;
    var outer = k.parentElement && k.parentElement.classList.contains('katex-display') ? k.parentElement : k;
    var same = [], all = document.querySelectorAll('.katex'), nth = 0;
    for (var i = 0; i < all.length; i++) {
      if (texOf(all[i]) !== tex) continue;
      if (all[i] === k) nth = same.length;
      same.push(all[i]);
    }
    send({ type: 'math-edit', tex: tex, display: outer !== k, id: idOf(outer), nth: nth, count: same.length });
    return true;
  }

  // ---- script-made text (runtime-text): where it hangs in the file and what stands next to it
  // nearest ancestor that exists in the file (a library may have redrawn it from its own text: Mermaid, highlight.js)
  function runtimeHostId(el) {
    for (var p = el.parentElement; p; p = p.parentElement) { var hid = idOf(p); if (hid !== null) return hid; }
    return null;
  }
  // other short texts shown near the element; the shell uses them to tell equal script strings apart
  function textsAround(el) {
    var box = el.parentElement;
    while (box && box.parentElement && box !== document.body && (box.textContent || '').length < 400) box = box.parentElement;
    if (!box) return [];
    var out = [], w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), n;
    while ((n = w.nextNode()) && out.length < 24) {
      if (el.contains(n) || !n.parentElement || isUi(n.parentElement) || /^(script|style)$/i.test(n.parentElement.localName)) continue;
      var t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (t.length >= 3 && t.length <= 200) out.push(t);
    }
    return out;
  }

  // which element of the file a double-click hit: a paragraph can hold several script-filled parts, the shell looks up this one
  // (registered before the handler below, so the shell knows it when `text-begin` arrives)
  onWin('dblclick', function (e) {
    var path = e.composedPath ? e.composedPath() : [];
    if (path.indexOf(host) >= 0 || editing) return;
    var dt = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
    while (dt && idOf(dt) === null) dt = dt.parentElement;
    if (dt) send({ type: 'dbl-target', id: idOf(dt) });
  }, true);

  // double click: edit text / replace image
  onWin('dblclick', function (e) {
    var path = e.composedPath ? e.composedPath() : [];
    if (editing) return;
    var target = e.target;
    if (path.indexOf(host) >= 0) {
      // on a resize handle of the selection: what counts is the text below it; anything else of the overlay is not the page
      if (!(path[0] && path[0].getAttribute && path[0].getAttribute('data-h'))) return;
      target = null;
    }
    // (the first click may have captured the pointer for a resize, which retargets the double-click to <html>)
    if (!target || target === document.documentElement) target = pageElementAt(e.clientX, e.clientY);
    if (!target) return;
    if (sendMathEdit(target)) return;
    var el = pick(target, true);
    if (!el) return;
    if (isRuntime(el)) {
      // created by a script: its text may still be a plain string in the script, which the shell can offer to change
      var rtx = svgTextOf(el) || el, rts = (rtx.textContent || '').trim();
      var rt = rts && rts.length <= 2000 ? rts : '';
      // ... or the script only re-arranged text of the file (split into word spans, coloured code): then the file's element is edited
      var home = el.namespaceURI === XHTML ? resolveTextRoot(el) : null;
      if (home) { requestTextEdit(home, e.clientX, e.clientY, rt, el, rtx); return; }
      if (rt) send({ type: 'runtime-text', text: rt, host: runtimeHostId(rtx), around: textsAround(rtx) });
      else send({ type: 'notice', level: 'info', msg: 'A script created this element, so it is not in the file. Double-click a single text in it to change that text.' });
      return;
    }
    var svgT = svgTextOf(el);
    if (svgT) { beginSvgText(svgT); return; }
    if (el.localName === 'img') { send({ type: 'replace-image', id: idOf(el) }); return; }
    var root = resolveTextRoot(el) || textAt(e.clientX, e.clientY);
    if (!root) { send({ type: 'notice', level: 'info', msg: NO_TEXT }); return; }
    if (svgTextOf(root)) { beginSvgText(root); return; }
    requestTextEdit(root, e.clientX, e.clientY, undefined, el);
  }, true);
  var NO_TEXT = 'There is no text to edit at this spot. Double-click directly on a text.';

  // ---- text editing
  var NO_TEXT_IN = 'This element is a container without text of its own. Select one of the texts inside it (double-click the text on the page).';
  var pendingBegin = null;
  function requestTextEdit(root, x, y, rt, hitEl, rtEl) {
    if (pendingBegin) return;
    if (root.shadowRoot) { send({ type: 'notice', level: 'warn', msg: 'Shadow DOM content is read-only.' }); return; }
    var items = serialize(root);
    pendingBegin = { root: root, x: x, y: y, id: idOf(root) };
    var msg = { type: 'text-begin', id: idOf(root), items: items };
    // script-made parts inside: the shell also gets the text with their wrappers removed, to see whether it still is the file's text
    if (items.some(function (it) { return it.t === 'r'; })) msg.flat = serialize(root, null, true);
    if (rt !== undefined) msg.rt = String(rt).slice(0, 5000);
    // should the shell look the script-made text up in the scripts: where it hangs in the file and what stands next to it
    if (rt && rtEl) { var rh = runtimeHostId(rtEl); if (rh !== null) msg.rtHost = rh; msg.around = textsAround(rtEl); }
    // which source element inside the text was hit (a counter in a sentence is not typed over, it gets its own message)
    while (hitEl && hitEl !== root && idOf(hitEl) === null) hitEl = hitEl.parentElement;
    if (hitEl && hitEl !== root && root.contains(hitEl)) msg.hit = idOf(hitEl);
    send(msg);
  }

  // ---- text that cannot be seen where it is: shown while it is edited, put back afterwards
  /** Speaker notes and other display:none text come up in a note box, text an animation has not faded in yet is made visible. Returns what to undo. */
  function revealForEdit(root) {
    var saved = [];
    function force(el, prop, val) {
      saved.push({ el: el, prop: prop, old: el.style.getPropertyValue(prop), pri: el.style.getPropertyPriority(prop) });
      el.style.setProperty(prop, val, 'important');
    }
    var top = null, n;
    for (n = root; n && n !== document.documentElement; n = n.parentElement) {
      if (rGetComputedStyle(n).display === 'none') { force(n, 'display', 'block'); top = n; }
    }
    if (top) {
      var box = { position: 'fixed', left: '24px', right: '24px', bottom: '24px', top: 'auto', width: 'auto', height: 'auto', 'max-height': '45vh', overflow: 'auto', 'z-index': '2147483000',
        background: '#fffbe6', color: '#1d1d1f', padding: '14px 18px', margin: '0', border: '2px solid #22a559', 'border-radius': '8px', 'box-shadow': '0 8px 30px rgba(0,0,0,.35)',
        'text-align': 'left', transform: 'none', opacity: '1', visibility: 'visible', 'font-size': '18px', 'line-height': '1.5' };
      Object.keys(box).forEach(function (k) { force(top, k, box[k]); });
    }
    var faint = false;
    if (rGetComputedStyle(root).visibility !== 'visible') { force(root, 'visibility', 'visible'); faint = true; }
    for (n = root; n && n !== document.documentElement; n = n.parentElement) {
      if (parseFloat(rGetComputedStyle(n).opacity) < 0.15) { force(n, 'opacity', '1'); faint = true; }
    }
    if (top) {
      var tr = top.getBoundingClientRect();
      if (tr.bottom < 0 || tr.top > window.innerHeight || tr.right < 0 || tr.left > window.innerWidth) top.scrollIntoView({ block: 'center' });
      send({ type: 'notice', level: 'info', msg: 'This text is hidden on the page (speaker notes, for example). It is shown in the yellow box only while you edit it. Press Esc when you are done.' });
    } else if (faint) {
      send({ type: 'notice', level: 'info', msg: 'This text is invisible at this moment of the page (an animation shows it later). It is made visible while you edit it.' });
    }
    return saved;
  }
  function unreveal(saved) {
    for (var i = saved.length - 1; i >= 0; i--) {
      var s = saved[i];
      if (s.old) s.el.style.setProperty(s.prop, s.old, s.pri); else s.el.style.removeProperty(s.prop);
    }
  }

  // ---- whitespace the page does not show (the file's line breaks and indentation, a space in front of a block):
  // the browser's editing drops it as a side effect of typing next to it. The user never saw or touched it, so it is put back.
  function inkWidth(node, a, b) {
    try {
      var r = document.createRange();
      r.setStart(node, a); r.setEnd(node, b);
      var cr = r.getClientRects(), w = 0;
      for (var i = 0; i < cr.length; i++) w += cr[i].width;
      return w;
    } catch (err) { return 1; }
  }
  function collectQuietSpace(root) {
    var out = [], n, count = 0;
    var tw = document.createTreeWalker(root, 4 /* SHOW_TEXT */);
    while ((n = tw.nextNode()) && count++ < 4000) {
      var d = n.data;
      if (!d || !n.parentElement || /^(pre|break-spaces)/.test(rGetComputedStyle(n.parentElement).whiteSpace)) continue;
      var m = /^(\s*)[\s\S]*?(\s*)$/.exec(d);
      if (m[1].length === d.length) {
        if (inkWidth(n, 0, d.length) === 0) out.push({ n: n, all: d, parent: n.parentNode, next: n.nextSibling, prev: n.previousSibling });
        continue;
      }
      var lead = m[1] && inkWidth(n, 0, m[1].length) === 0 ? m[1] : '';
      var trail = m[2] && inkWidth(n, d.length - m[2].length, d.length) === 0 ? m[2] : '';
      if (lead || trail) out.push({ n: n, lead: lead, trail: trail });
    }
    return out;
  }
  function restoreQuietSpace(ed) {
    var root = ed.root;
    ed.quiet.forEach(function (q) {
      var n = q.n, here = n.parentNode && root.contains(n);
      if (q.all === undefined) {
        if (!here) return;
        if (q.lead && !/^\s/.test(n.data)) n.data = q.lead + n.data;
        if (q.trail && !/\s$/.test(n.data)) n.data = n.data + q.trail;
        return;
      }
      if (here) {
        if (!/\S/.test(n.data)) { if (n.data !== q.all) n.data = q.all; }
        else if (!q.next && !/\s$/.test(n.data)) n.data = n.data + q.all;   // typed into the indentation in front of the end tag
        else if (!q.prev && !/^\s/.test(n.data)) n.data = q.all + n.data;
        return;
      }
      var p = q.parent;
      if (!p || !(p === root || root.contains(p))) return;
      if (q.next && q.next.parentNode === p) p.insertBefore(n, q.next);
      else if (q.prev && q.prev.parentNode === p) p.insertBefore(n, q.prev.nextSibling);
      else if (!q.next) p.appendChild(n);
      else if (!q.prev) p.insertBefore(n, p.firstChild);
      else return;
      n.data = q.all;
    });
  }

  function caretAt(x, y, root) {
    var range = null;
    try {
      if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, y);
      else if (document.caretPositionFromPoint) {
        var p = document.caretPositionFromPoint(x, y);
        if (p) { range = document.createRange(); range.setStart(p.offsetNode, p.offset); range.collapse(true); }
      }
    } catch (err) { range = null; }
    var s = window.getSelection();
    s.removeAllRanges();
    if (range && root.contains(range.startContainer)) s.addRange(range);
    else { var r = document.createRange(); r.selectNodeContents(root); r.collapse(false); s.addRange(r); }
  }

  /** Elements the browser's editing made (a <b>, the <br> of Enter) are new content, not script-made parts. */
  function noteCreated(muts) {
    muts.forEach(function (m) { m.addedNodes.forEach(function (n) { if (n.nodeType === 1) { createdDuringEdit.add(n); var d = n.getElementsByTagName('*'); for (var k = 0; k < d.length; k++) createdDuringEdit.add(d[k]); } }); });
  }
  function enterEditing(root, x, y, flat, lock) {
    if (editing) commitEditing();
    var prevCE = root.getAttribute('contenteditable');
    var shown = revealForEdit(root);
    var pre = /^pre/.test(rGetComputedStyle(root).whiteSpace);
    editing = { root: root, id: idOf(root), prevCE: prevCE, snap: JSON.stringify(serialize(root, null, flat)), off: [], pre: pre, obs: null, flat: !!flat, shown: shown, quiet: collectQuietSpace(root) };
    root.setAttribute('contenteditable', 'true');
    root.setAttribute('spellcheck', 'false');
    root.setAttribute('data-wysiwyg-editing', '');
    // atoms inside must not be editable (their edits would be lost)
    var all = root.getElementsByTagName('*');
    for (var i = 0; i < all.length; i++) {
      var c = all[i];
      if (isUi(c)) continue;
      // (flat: a script's wrappers around the text stay typeable, its other parts do not)
      var a = isRuntime(c) ? !(flat && flatThrough(c)) : isAtomEl(c);
      if (a && !(c.closest('[contenteditable=false]') && c.closest('[contenteditable=false]') !== c && root.contains(c.closest('[contenteditable=false]')))) {
        c.setAttribute('contenteditable', 'false');
        editing.off.push(c);
      }
    }
    (lock || []).forEach(function (lid) {
      var le = byId(lid);
      if (le && le !== root && root.contains(le) && editing.off.indexOf(le) < 0) { le.setAttribute('contenteditable', 'false'); editing.off.push(le); }
    });
    editing.obs = new MutationObserver(noteCreated);
    editing.obs.observe(root, { childList: true, subtree: true });
    root.focus({ preventScroll: true });
    if (x !== undefined) caretAt(x, y, root);
    sel = { el: root, id: editing.id, runtime: false };
    updateOverlay(true);
    send({ type: 'editing', id: editing.id, on: true });
  }

  function commitEditing() {
    if (!editing) return;
    var ed = editing; editing = null;
    noteCreated(ed.obs.takeRecords()); // what was typed in this very task
    restoreQuietSpace(ed);
    var items = serialize(ed.root, null, ed.flat);
    var changed = JSON.stringify(items) !== ed.snap;
    ed.obs.disconnect();
    ed.off.forEach(function (c) { c.removeAttribute('contenteditable'); });
    if (ed.prevCE === null) ed.root.removeAttribute('contenteditable'); else ed.root.setAttribute('contenteditable', ed.prevCE);
    ed.root.removeAttribute('spellcheck');
    ed.root.removeAttribute('data-wysiwyg-editing');
    try { window.getSelection().removeAllRanges(); } catch (err) { /* ignore */ }
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    unreveal(ed.shown);
    send({ type: 'editing', id: ed.id, on: false });
    if (changed) send(ed.flat ? { type: 'text-commit', id: ed.id, items: items, flat: true } : { type: 'text-commit', id: ed.id, items: items });
    updateOverlay(true);
  }

  function insertPlain(text) {
    var lines = text.replace(/\r\n?/g, '\n').split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0) lineBreak();
      if (lines[i]) document.execCommand('insertText', false, lines[i]);
    }
  }
  function lineBreak() {
    if (editing && editing.pre) document.execCommand('insertText', false, '\n');
    else document.execCommand('insertLineBreak');
  }

  onWin('beforeinput', function (e) {
    if (!editing || !editing.root.contains(e.target)) return;
    var t = e.inputType;
    if (t === 'insertParagraph' || t === 'insertLineBreak') { e.preventDefault(); lineBreak(); return; }
    if (t === 'insertFromPaste' || t === 'insertFromPasteAsQuotation' || t === 'insertFromDrop' || t === 'insertFromYank') {
      e.preventDefault();
      var txt = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
      if (txt) insertPlain(txt);
      return;
    }
    if (t.indexOf('format') === 0 && t !== 'formatBold' && t !== 'formatItalic' && t !== 'formatUnderline' && t !== 'formatStrikeThrough') e.preventDefault();
  }, true);
  onWin('paste', function (e) {
    if (!editing) return;
    e.preventDefault();
    var txt = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    if (txt) insertPlain(txt);
  }, true);
  ['drop', 'dragover'].forEach(function (n) { onWin(n, function (e) { if (editing) e.preventDefault(); }, true); });

  // ---- keyboard
  var nudgeProps = null, nudgeTimer = 0, nudgeNid = null;
  function flushNudge() {
    rClearTimeout(nudgeTimer);
    if (!nudgeProps) return;
    var pr = nudgeProps; nudgeProps = null;
    send({ type: 'style', id: nudgeNid, props: pr, label: 'Nudge', coalesce: 'nudge:' + nudgeNid });
  }
  onWin('keydown', function (e) {
    var mod = e.ctrlKey || e.metaKey;
    var k = e.key;
    if (svgEdit) return; // the input box handles its own keys
    if (nudgeProps && k.indexOf('Arrow') !== 0) flushNudge();
    if (editing) {
      if (k === 'Escape') { e.preventDefault(); commitEditing(); return; }
      if (mod && (k === 's' || k === 'S')) { e.preventDefault(); commitEditing(); send({ type: 'key', key: 's', ctrl: true, shift: e.shiftKey, alt: false }); return; }
      if (k === 'Tab') { e.preventDefault(); return; }
      if (mod && (k === 'b' || k === 'i' || k === 'u' || k === 'z' || k === 'y' || k === 'a' || k === 'c' || k === 'x' || k === 'v' || k === 'B' || k === 'I' || k === 'U' || k === 'Z' || k === 'Y')) return; // native editing
      return;
    }
    if (mod && (k === 'z' || k === 'Z' || k === 'y' || k === 'Y' || k === 's' || k === 'S' || k === 'd' || k === 'D')) {
      e.preventDefault();
      send({ type: 'key', key: k.toLowerCase(), ctrl: true, shift: e.shiftKey, alt: e.altKey });
      return;
    }
    if (!sel) {
      if (k === 'PageDown' || k === 'PageUp') send({ type: 'key', key: k, ctrl: false, shift: false, alt: false });
      return;
    }
    if (k === 'Escape') {
      e.preventDefault();
      var p = sel.el.parentElement;
      while (p && idOf(p) === null && p !== document.body) p = p.parentElement;
      if (p && p !== document.documentElement && idOf(p) !== null) setSelection(p); else setSelection(null);
      return;
    }
    if (k === 'Delete' || k === 'Backspace') {
      e.preventDefault();
      if (!sel.runtime && sel.id !== null) send({ type: 'key', key: 'Delete', ctrl: false, shift: false, alt: false });
      return;
    }
    if ((k === 'Enter' || k === 'F2') && !sel.runtime) {
      e.preventDefault();
      var selSvgT = svgTextOf(sel.el);
      if (selSvgT) { beginSvgText(selSvgT); return; }
      var r = resolveTextRoot(sel.el);
      if (r) requestTextEdit(r, undefined, undefined, undefined, sel.el); else send({ type: 'notice', level: 'info', msg: NO_TEXT_IN });
      return;
    }
    if (k.indexOf('Arrow') === 0 && !sel.runtime) {
      e.preventDefault();
      var info = describe(sel.el);
      if (!info.movable) { send({ type: 'notice', level: 'info', msg: info.moveBlockedReason || 'Element cannot be moved' }); return; }
      var step = e.shiftKey ? (snapCfg.grid ? snapCfg.size : 10) : 1;
      var dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0;
      var dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0;
      var plan = planMove(sel.el);
      var out = applyMove(plan, dx * plan.scale.sx, dy * plan.scale.sy, e.shiftKey && snapCfg.grid ? snapCfg.size : 0);
      updateOverlay(true);
      // apply locally at once, but send only the final absolute values after a short quiet period, so a stale soft-update cannot overwrite later key presses
      var nid = sel.id;
      nudgeProps = out;
      rClearTimeout(nudgeTimer);
      nudgeNid = nid;
      nudgeTimer = rSetTimeout(flushNudge, 120);
      return;
    }
    if (k === 'PageDown' || k === 'PageUp') send({ type: 'key', key: k, ctrl: false, shift: false, alt: false });
  }, true);

  // focus loss while editing -> commit
  window.addEventListener('blur', function () { if (editing) commitEditing(); });

  // ---- deck handling
  // Slides are switched through the deck itself wherever possible, so its own code runs (counters, charts, page number):
  // a framework API (reveal.js, impress.js, Swiper), otherwise the deck's own keyboard navigation, pressed step by step with
  // the page clock fast-forwarded in between. Only when neither moves the deck does the editor switch the active class itself.
  var slideEls = [];
  var wrapEls = [];        // per slide: the outermost element that holds this slide only (Marp: the <svg> around the <section>)
  var activeClass = null;
  var activeOn = [];       // the elements that carry activeClass (slideEls or wrapEls)
  var deckMode = BOOT.deckMode || 'auto';
  var forced = [];
  var pinnedAt = -1;
  var driver = null;       // { kind, go(i), cur() } for a framework with an API
  var keyNav = 0;          // 0 untried, 1 the deck follows keys, -1 it does not
  var keyVariant = 0;
  var navSeq = 0, navBusy = false;
  var currentSlide = 0;
  var NAV_BUDGET = 3500;   // real ms a slide change may take before the editor switches the slide itself
  var NAV_SETTLE = 700;    // real ms the fast-forward after a slide change may take
  var KEYS_FWD = ['ArrowRight', 'ArrowDown', 'PageDown'];
  var KEYS_BACK = ['ArrowLeft', 'ArrowUp', 'PageUp'];
  var KEY_CODES = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PageUp: 33, PageDown: 34, Home: 36, End: 35, ' ': 32, Enter: 13 };

  function deckMsg() { send({ type: 'deck', count: slideEls.length, mode: deckMode, current: slideEls.length ? currentSlide : -1 }); }
  function clampSlide(k) { return Math.min(Math.max(k || 0, 0), Math.max(slideEls.length - 1, 0)); }

  /** The element the user can scroll to bring `el` into view (the page itself: its scrolling element); null when nothing scrolls. */
  function scrollerOf(el) {
    var re = /auto|scroll|overlay/;
    for (var n = el.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      var cs = rGetComputedStyle(n);
      if ((re.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1) || (re.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1)) return n;
    }
    var se = document.scrollingElement || document.documentElement;
    var hs = rGetComputedStyle(document.documentElement), bs = document.body ? rGetComputedStyle(document.body) : hs;
    var oy = hs.overflowY !== 'visible' ? hs.overflowY : bs.overflowY, ox = hs.overflowX !== 'visible' ? hs.overflowX : bs.overflowX;
    var off = /hidden|clip/;
    if ((!off.test(oy) && se.scrollHeight > window.innerHeight + 1) || (!off.test(ox) && se.scrollWidth > window.innerWidth + 1)) return se;
    return null;
  }
  function pinSpacerOf(el) {
    var p = el.parentElement;
    return p && p.classList.contains('pin-spacer') ? p : null;
  }
  /** Scrolls only what the user could scroll too: never an overflow:hidden box (a Swiper track, an impress or reveal viewport). */
  function scrollToEl(el, center) {
    var sc = scrollerOf(el);
    if (!sc) return;
    // GSAP ScrollTrigger wraps a pinned section in div.pin-spacer and moves the section inside it by the scroll distance
    // of the pin; where the section "is" depends on how far the pin has run. The spacer's top is where the pin starts.
    var ps = pinSpacerOf(el);
    if (ps) center = false;
    var r = (ps || el).getBoundingClientRect();
    var page = sc === (document.scrollingElement || document.documentElement);
    var cr = page ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight } : sc.getBoundingClientRect();
    var dx = r.left - cr.left - (page ? 0 : sc.clientLeft), dy = r.top - cr.top - (page ? 0 : sc.clientTop);
    if (center) { dx -= (cr.width - r.width) / 2; dy -= (cr.height - r.height) / 2; }
    if (sc.scrollHeight <= sc.clientHeight + 1 && !page) dy = 0;
    if (sc.scrollWidth <= (page ? window.innerWidth : sc.clientWidth) + 1) dx = 0;
    if (page) window.scrollBy(dx, dy); else { sc.scrollLeft += dx; sc.scrollTop += dy; }
  }

  function initDeck() {
    slideEls = (BOOT.slides || []).map(byId).filter(Boolean);
    currentSlide = clampSlide((BOOT.restore || {}).slide);
    if (slideEls.length < 1) { send({ type: 'deck', count: 0, mode: 'none', current: -1 }); return; }
    wrapEls = slideEls.map(function (s) {
      if (slideEls.length < 2 || slideEls.length > 400) return s;
      var w = s;
      for (var p = s.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        var shared = false;
        for (var k = 0; k < slideEls.length && !shared; k++) if (slideEls[k] !== s && p.contains(slideEls[k])) shared = true;
        if (shared) break;
        w = p;
      }
      return w;
    });
    var prefs = ['present', 'swiper-slide-active', 'bespoke-marp-active', 'is-active', 'active', 'current', 'is-current', 'show', 'is-visible', 'visible', 'selected', 'on'];
    [slideEls, wrapEls].forEach(function (els) {
      if (activeClass) return;
      var counts = {};
      els.forEach(function (s) { s.classList.forEach(function (c) { counts[c] = (counts[c] || 0) + 1; }); });
      for (var i = 0; i < prefs.length; i++) {
        var c = prefs[i];
        if (counts[c] && counts[c] <= Math.max(1, Math.floor(els.length / 2)) && els.length > 1) { activeClass = c; activeOn = els; break; }
      }
    });
    findDriver();
    if (deckMode === 'auto') {
      deckMode = 'all';
      if (slideEls.length > 1) {
        var r0 = slideEls[0].getBoundingClientRect(), r1 = slideEls[1].getBoundingClientRect();
        var zero = slideEls.some(function (s) { var r = s.getBoundingClientRect(); return r.width === 0 || r.height === 0; });
        var ix = Math.max(0, Math.min(r0.right, r1.right) - Math.max(r0.left, r1.left));
        var iy = Math.max(0, Math.min(r0.bottom, r1.bottom) - Math.max(r0.top, r1.top));
        var overl = ix * iy > 0.5 * Math.min(r0.width * r0.height, r1.width * r1.height);
        if (zero || overl || driver || frameworkDeck()) deckMode = 'single';
        else if (!scrollerOf(slideEls[0]) && !scrollerOf(slideEls[slideEls.length - 1])) {
          // slides side by side or below each other that cannot be scrolled to (a track the deck moves itself): one at a time
          var vw = window.innerWidth, vh = window.innerHeight;
          var outside = slideEls.some(function (s) { var r = s.getBoundingClientRect(); return r.left >= vw - 1 || r.top >= vh - 1 || r.right <= 1 || r.bottom <= 1; });
          if (outside) deckMode = 'single';
        }
      } else deckMode = 'single';
    }
    deckMsg();
  }

  // ---- framework adapters
  function sectionIndex(el) {
    var n = 0;
    for (var s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === 'section') n++;
    return n;
  }
  function frameworkDeck() {
    var s = slideEls[0];
    if (!s || !s.closest) return null;
    if (window.Reveal && s.closest('.reveal')) return 'reveal';
    if (typeof window.impress === 'function' && s.closest('#impress')) return 'impress';
    if (s.closest('.swiper, .swiper-container') && (window.Swiper || s.closest('.swiper, .swiper-container').swiper)) return 'swiper';
    return null;
  }
  function findDriver() {
    if (driver || !slideEls.length) return driver;
    var kind = frameworkDeck();
    try {
      if (kind === 'reveal') {
        var R = window.Reveal;
        if (typeof R.slide === 'function' && typeof R.getIndices === 'function' && (typeof R.isReady !== 'function' || R.isReady())) {
          driver = {
            kind: 'reveal',
            go: function (i) {
              var el = slideEls[i], p = el.parentElement;
              // a slide inside a vertical stack is addressed as (stack, position in the stack)
              if (p && p.localName === 'section') R.slide(sectionIndex(p), sectionIndex(el));
              else R.slide(sectionIndex(el), 0);
            },
            cur: function () {
              var c = typeof R.getCurrentSlide === 'function' ? R.getCurrentSlide() : null;
              if (!c) return -1;
              var k = slideEls.indexOf(c);
              if (k < 0) for (var j = 0; j < slideEls.length; j++) if (c.contains(slideEls[j])) return j;
              return k;
            },
          };
        }
      } else if (kind === 'impress') {
        var api = document.body.classList.contains('impress-enabled') ? window.impress() : null;
        if (api && typeof api.goto === 'function') {
          driver = {
            kind: 'impress',
            go: function (i) { api.goto(slideEls[i], 0); },
            cur: function () { for (var j = 0; j < slideEls.length; j++) if (slideEls[j].classList.contains('active')) return j; return -1; },
          };
        }
      } else if (kind === 'swiper') {
        var root = slideEls[0].closest('.swiper, .swiper-container');
        var sw = root && root.swiper;
        if (sw && typeof sw.slideTo === 'function' && sw.slides) {
          driver = {
            kind: 'swiper',
            go: function (i) {
              var el = slideEls[i], real = el.getAttribute('data-swiper-slide-index');
              if (sw.params && sw.params.loop && typeof sw.slideToLoop === 'function') sw.slideToLoop(real === null ? i : parseInt(real, 10) || 0, 0, true);
              else { var k = Array.prototype.indexOf.call(sw.slides, el); if (k >= 0) sw.slideTo(k, 0, true); }
            },
            cur: function () { var el = sw.slides[sw.activeIndex]; return el ? slideEls.indexOf(el) : -1; },
          };
        }
      }
    } catch (err) { driver = null; }
    return driver;
  }
  /** A framework that is still starting (reveal.js initialises asynchronously): wait for it, at most `ms`. */
  function whenDeckReady(ms, cb) {
    var t0 = rNow();
    (function look() {
      if (!frameworkDeck() || findDriver() || rNow() - t0 >= ms) { cb(); return; }
      rSetTimeout(look, 50);
    })();
  }

  // ---- which slide the page shows
  function geoCurrent() {
    var vw = window.innerWidth, vh = window.innerHeight, best = -1, bestA = 0, second = 0;
    for (var i = 0; i < slideEls.length; i++) {
      var r = slideEls[i].getBoundingClientRect();
      var w = Math.min(r.right, vw) - Math.max(r.left, 0), h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (r.width < 1 || r.height < 1 || w <= 0 || h <= 0) continue;
      var cs = rGetComputedStyle(slideEls[i]);
      if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
      var a = w * h;
      if (a > bestA) { second = bestA; bestA = a; best = i; } else if (a > second) second = a;
    }
    if (best >= 0 && deckMode === 'single' && second > bestA * 0.9) return -1; // stacked and all visible: cannot tell
    return best;
  }
  /** Index of the slide the page itself shows right now; -1 when that cannot be told. */
  function pageCurrent() {
    if (!slideEls.length) return -1;
    if (deckMode === 'all') return geoCurrent(); // a scrolling page: classes such as "visible" mark what was seen, not where the page is
    if (driver) { try { var c = driver.cur(); if (c >= 0) return c; } catch (err) { /* fall through */ } }
    if (activeClass) {
      var hit = -1;
      for (var i = 0; i < activeOn.length; i++) {
        if (!activeOn[i].classList.contains(activeClass)) continue;
        if (hit >= 0) return activeOn[currentSlide] && activeOn[currentSlide].classList.contains(activeClass) ? currentSlide : hit; // mid-transition
        hit = i;
      }
      return hit;
    }
    if (pinnedAt < 0) return geoCurrent();
    // the editor's own pins decide what is visible: measure without them
    var p = pinnedAt;
    unpin();
    var g = geoCurrent();
    pin(p);
    return g;
  }

  // ---- pins: in one-slide mode the current slide is forced visible and the others hidden, whatever the deck's CSS says
  function unpin() {
    forced.forEach(function (f) { if (f.old) f.el.style.setProperty('display', f.old, f.pri); else f.el.style.removeProperty('display'); });
    forced = [];
    if (pinnedAt < 0) return;
    pinnedAt = -1;
    wrapEls.forEach(function (s) { s.removeAttribute('data-wysiwyg-current'); s.removeAttribute('data-wysiwyg-hide'); });
  }
  function pin(i) {
    unpin();
    var el = slideEls[i];
    if (!el || deckMode !== 'single' || driver || BOOT.live) return; // a framework shows its slide itself
    pinnedAt = i;
    wrapEls.forEach(function (s, k) { if (k !== i) s.setAttribute('data-wysiwyg-hide', ''); });
    wrapEls[i].setAttribute('data-wysiwyg-current', '');
    for (var n = el; n && n !== document.documentElement; n = n.parentElement) {
      if (rGetComputedStyle(n).display === 'none') {
        forced.push({ el: n, old: n.style.getPropertyValue('display'), pri: n.style.getPropertyPriority('display') });
        n.style.setProperty('display', 'block', 'important');
      }
    }
  }
  /** Last resort: the editor moves the active class itself. The deck's own code does not notice (its counter, charts stay as they were). */
  function forceSlide(i) {
    if (driver) { try { driver.go(i); } catch (err) { /* ignore */ } return; }
    if (activeClass) activeOn.forEach(function (s, k) { s.classList.toggle(activeClass, k === i); });
  }
  /** Edit view shows the end state of a slide: what the deck reveals step by step (reveal fragments, impress substeps) is all there. */
  function showAllSteps(i) {
    var el = slideEls[i];
    if (!el || BOOT.live || !el.closest) return;
    try {
      if (el.closest('.reveal')) {
        el.querySelectorAll('.fragment').forEach(function (f) {
          var c = f.classList;
          if (c.contains('fade-out') || c.contains('semi-fade-out')) return; // their end state is "gone": leave them readable
          c.add('visible');
          if (c.contains('fade-in-then-out') || c.contains('fade-in-then-semi-out') || c.contains('current-visible')) c.add('current-fragment');
        });
      }
      if (el.closest('#impress')) el.querySelectorAll('.substep').forEach(function (f) { f.classList.add('substep-visible'); });
    } catch (err) { /* ignore */ }
  }

  // impress.js hides the substeps of a step again when it has entered it (its substep plugin listens on document; this
  // listener on window runs after it), which happens a timer later than goto(): show them again right then
  window.addEventListener('impress:stepenter', function (e) {
    if (BOOT.live) return;
    var k = slideEls.indexOf(e.target);
    if (k >= 0) showAllSteps(k);
  });

  // ---- the deck's own keyboard navigation
  function pressKey(key) {
    var kc = KEY_CODES[key] || 0;
    var t = document.body || document.documentElement;
    var was = replaying;
    replaying = true; // not an editor shortcut, and not swallowed like a real key in edit mode
    try {
      ['keydown', 'keyup'].forEach(function (type) {
        var ev = new KeyboardEvent(type, { key: key, code: key === ' ' ? 'Space' : key, keyCode: kc, which: kc, bubbles: true, cancelable: true, composed: true, view: window });
        if (ev.keyCode !== kc) { try { Object.defineProperty(ev, 'keyCode', { get: function () { return kc; } }); Object.defineProperty(ev, 'which', { get: function () { return kc; } }); } catch (err) { /* ignore */ } }
        t.dispatchEvent(ev);
      });
    } catch (err) { /* ignore */ }
    replaying = was;
  }
  /** Lets the page finish its reaction (transition lock, timers) before the next step. */
  function settle(cb, slow) {
    if (CLOCK) {
      // a lock the page holds in real time (transitionend, a paused animation) needs a real pause as well
      if (slow) rSetTimeout(function () { fastForward(1200, 250, cb, true); }, 120);
      else fastForward(1200, 250, cb, true);
    } else rSetTimeout(cb, 250); // "Freeze animations" off: the page runs in real time, so does its lock
  }
  /**
   * Walks the deck to slide `target` with its own keys, one press at a time, until the page shows that slide.
   * A press that does not change the slide may be a step inside it (fragment) or have hit the deck's transition lock, so it is repeated.
   * `live`: the last press runs on the real clock, so the slide's entrance plays for the viewer.
   */
  function keySteps(target, seq, cb, live) {
    var t0 = rNow(), presses = 0, stale = 0, last = -2, variant = keyVariant;
    function hop() {
      if (seq !== navSeq) { cb(false); return; }
      var idx = pageCurrent();
      if (idx === target) { cb(true); return; }
      if (idx < 0 || presses >= 80 || rNow() - t0 > (CLOCK ? NAV_BUDGET : NAV_BUDGET * 2)) { cb(false); return; }
      if (presses) {
        if (idx !== last) { stale = 0; keyNav = 1; keyVariant = variant; }
        else {
          stale++;
          if (keyNav !== 1) {
            if (stale >= 6) { keyNav = -1; cb(false); return; }
            variant = (stale >> 1) % KEYS_FWD.length;
          } else if (stale >= 16) { cb(false); return; }
        }
      }
      last = idx;
      var keys = target > idx ? KEYS_FWD : KEYS_BACK;
      if (live && Math.abs(target - idx) === 1) { lastHop(keys); return; }
      pressKey(keys[variant]);
      presses++;
      settle(hop, stale > 0);
    }
    function lastHop(keys) {
      var tries = 0, done = 0, t1 = rNow(), changed = false, mo = null;
      // a press that changes the page without leaving the slide is a step inside it (a fragment): the next press follows at
      // once. A press that changes nothing may have hit the deck's transition lock, which runs in real time: wait for it.
      try {
        mo = new MutationObserver(function () { changed = true; });
        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      } catch (err) { mo = null; }
      function fin(ok) { if (mo) mo.disconnect(); cb(ok); }
      thawClock();
      (function again() {
        if (seq !== navSeq) { fin(false); return; }
        var at = pageCurrent() === target;
        if (at && done) { keyNav = 1; keyVariant = variant; }
        if (at || tries >= 8 || done >= 60 || rNow() - t1 > 6000) { fin(at); return; }
        if (keyNav !== 1) variant = (tries >> 1) % keys.length;
        if (mo) mo.takeRecords();
        changed = false;
        pressKey(keys[variant]);
        done++;
        rSetTimeout(function () {
          if (mo && mo.takeRecords().length) changed = true;
          if (seq !== navSeq || pageCurrent() === target || changed) { again(); return; }
          tries++;
          rSetTimeout(again, 400);
        }, 50);
      })();
    }
    settle(hop, false); // first let a start-up animation release the deck's lock
  }

  /**
   * Shows slide i. `quiet`: do not report it to the shell; `done`: called when the slide stands;
   * `noSettle`: the caller fast-forwards the page itself (load).
   */
  function showSlide(i, quiet, done, noSettle) {
    var el = slideEls[i];
    if (!el) { if (done) done(); return; }
    var seq = ++navSeq;
    currentSlide = i;
    navBusy = true;
    function end() {
      if (seq !== navSeq) { if (done) done(); return; } // a newer slide change took over
      navBusy = false;
      updateOverlay(true);
      if (!quiet) deckMsg();
      if (done) done();
    }
    if (deckMode !== 'single') { unpin(); scrollToEl(el, false); end(); return; }
    function arrived(ok) {
      if (seq !== navSeq) { end(); return; }
      if (!ok) forceSlide(i);
      pin(i);
      showAllSteps(i);
      updateOverlay(true);
      if (noSettle && BOOT.neutralize && driver && driver.kind === 'impress') {
        // impress enters the step a timer later (and resets its substeps then): the slide stands before the page is reported ready
        settle(function () { if (seq === navSeq) showAllSteps(i); end(); }, false);
        return;
      }
      if (noSettle || !BOOT.neutralize) { end(); return; }
      // the slide's entrance (counters, charts, staggered reveals) runs to its end, then the page stands still again
      fastForward(FF_HORIZON, NAV_SETTLE, function () {
        if (seq !== navSeq) { end(); return; }
        neutralizeLibraries();
        settleSmil();
        holdSlide();
        end();
      }, true);
    }
    findDriver();
    if (driver) { try { driver.go(i); } catch (err) { report('deck: ' + err); } arrived(true); return; }
    if (pageCurrent() === i) { arrived(true); return; }
    if (keyNav < 0 || pageCurrent() < 0) { arrived(false); return; }
    keySteps(i, seq, arrived, false);
  }
  /** After a fast-forward: a deck that moved on by itself meanwhile (autoplay) is put back on the editor's slide. */
  function holdSlide() {
    if (!slideEls.length || deckMode !== 'single') return;
    if (pageActed) { syncFromPage(); return; } // the user moved the deck with its own controls meanwhile: that is not autoplay
    var c = pageCurrent();
    if (c >= 0 && c !== currentSlide) forceSlide(currentSlide);
    pin(currentSlide);
    showAllSteps(currentSlide);
  }
  /** The page changed slides itself (Interact click, its own keys while playing, scrolling): follow it. */
  function syncFromPage() {
    if (!slideEls.length) return;
    if (navBusy || ffBusy || (!BOOT.live && BOOT.neutralize && !settled)) { syncSoon(); return; } // not standing still yet: look again
    pageActed = false;
    var idx = pageCurrent();
    if (idx < 0 || idx === currentSlide) return;
    currentSlide = idx;
    if (!BOOT.live) { pin(idx); showAllSteps(idx); updateOverlay(true); }
    deckMsg();
  }
  var syncTimer = 0;
  var pageActed = false; // the user used the page's own controls (Interact) since the editor last looked
  function syncSoon() {
    rClearTimeout(syncTimer);
    syncTimer = rSetTimeout(syncFromPage, 120);
  }
  window.addEventListener('scroll', function () { if (deckMode === 'all' && slideEls.length) syncSoon(); }, true);
  function slideOf(el) {
    for (var n = el; n; n = n.parentElement) { var k = slideEls.indexOf(n); if (k >= 0) return k; }
    return -1;
  }

  // ---- replaying what the user did to the page (Interact clicks, navigation keys) after a reload
  /** A click target as something that can be found again: its nearest source element, which copy of it, and the way down to a script-made child. */
  function clickStep(target) {
    var anc = target.closest ? target.closest('[data-wysiwyg-id]') : null;
    var id = idOf(anc);
    if (id === null) return null;
    var path = [];
    for (var n = target; n && n !== anc; n = n.parentElement) {
      if (!n.parentElement || path.length > 40) return null;
      path.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
    }
    var same = document.querySelectorAll('[data-wysiwyg-id="' + id + '"]');
    var nth = Math.max(0, Array.prototype.indexOf.call(same, anc));
    return { type: 'interact-click', id: id, nth: nth, path: path };
  }
  function replayOne(s) {
    if (s && typeof s === 'object' && typeof s.key === 'string') {
      if (!(s.key in KEY_CODES)) return false;
      pressKey(s.key);
      return true;
    }
    var id = typeof s === 'number' ? s : s && s.id;
    if (typeof id !== 'number') return false;
    var el = typeof s === 'number' ? byId(id) : document.querySelectorAll('[data-wysiwyg-id="' + id + '"]')[s.nth || 0];
    var path = (s && s.path) || [];
    for (var i = 0; el && i < path.length; i++) el = el.children[path[i]];
    if (!el || typeof el.click !== 'function') return false;
    var was = replaying;
    replaying = true;
    try { el.click(); } catch (err) { /* ignore */ }
    replaying = was;
    return true;
  }
  var pageKeyQueue = [];
  function nextPageKey() {
    var m = pageKeyQueue[0];
    if (!m) return;
    var sid = m.sid, fpBefore = typeof sid === 'number' ? pageFingerprint() : '';
    var told = function () {
      if (typeof sid === 'number') send({ type: 'page-state', sid: sid, before: fpBefore, after: pageFingerprint() });
      pageKeyQueue.shift();
      nextPageKey();
    };
    pressKey(m.key);
    if (BOOT.neutralize) fastForward(INTERACT_HORIZON, INTERACT_BUDGET, function () { neutralizeLibraries(); updateOverlay(true); told(); }, true);
    else rSetTimeout(told, 300);
  }
  /** What the page looks like right now, as a short key: equal keys mean the same place in a deck that a script draws. */
  function pageFingerprint() {
    // (a class or style a script emptied again leaves `class=""` behind: the page looks as it did without the attribute)
    try { return cssFp((document.body ? document.body.outerHTML : '').replace(/ (class|style)=""/g, '') + '\u0001' + location.hash); } catch (err) { return ''; }
  }
  /** One step after the other, each followed by a short fast-forward: a deck ignores its Next button while its transition runs. */
  function replaySteps(list, done) {
    var i = 0, t0 = rNow();
    if (!list.length) { done(); return; }
    (function next() {
      while (i < list.length && rNow() - t0 < 4000) {
        var ok = false;
        try { ok = replayOne(list[i++]); } catch (err) { ok = false; }
        if (ok) { settle(next, false); return; }
      }
      done();
    })();
  }

  // ---- stylesheet rules (properties panel: where a value comes from; soft rule edits)
  // A rule is never identified by CSSOM index (browsers drop invalid rules): the shell gets the data-wysiwyg-id of
  // its <style>, the keys of the grouping rules around it, a fingerprint of its cssText and which of the rules with
  // the same path and fingerprint in that sheet it is (k of n). Must match src/core/stylesheets.ts + shell/cssom.ts.
  var CSS_BIG = 1e9;
  function cssFp(s) {
    var h1 = 0x811c9dc5, h2 = 5381;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = (Math.imul(h2, 33) + c) | 0; }
    return s.length + ':' + (h1 >>> 0).toString(16) + ':' + (h2 >>> 0).toString(16);
  }
  function hasCls(name) { return typeof window[name] === 'function'; }
  function isStyleRule(r) { return hasCls('CSSStyleRule') && r instanceof CSSStyleRule; }
  function groupKey(r) {
    if (hasCls('CSSMediaRule') && r instanceof CSSMediaRule) return '@media ' + r.media.mediaText;
    if (hasCls('CSSSupportsRule') && r instanceof CSSSupportsRule) return '@supports ' + r.conditionText;
    if (hasCls('CSSLayerBlockRule') && r instanceof CSSLayerBlockRule) return '@layer ' + r.name;
    if (hasCls('CSSContainerRule') && r instanceof CSSContainerRule) return '@container ' + r.conditionText;
    return null;
  }
  function sheetSource(sh) {
    var o = sh.ownerNode;
    if (o && o.nodeType === 1) {
      if (o.hasAttribute('data-wysiwyg-ui')) return null;
      if (o.localName === 'style') { var sid = idOf(o); return sid === null ? { src: 'runtime', styleId: null } : { src: 'style', styleId: sid }; }
      return { src: 'link', styleId: null };
    }
    return { src: sh.ownerRule ? 'import' : 'constructed', styleId: null };
  }
  function nestSel(s, parent) { return s.indexOf('&') >= 0 ? s.split('&').join(':is(' + parent + ')') : ':is(' + parent + ') ' + s; }
  /** Every style rule of the page in cascade order of appearance, with its context. */
  function collectCssRules() {
    var out = [];
    var unreadable = 0;
    var layerIdx = {}, layerCount = {}, anon = 0;
    function regLayer(full) {
      var parts = full.split('.'), pre = '';
      for (var i = 0; i < parts.length; i++) {
        var f = pre ? pre + '.' + parts[i] : parts[i];
        if (!(f in layerIdx)) { layerCount[pre] = (layerCount[pre] || 0) + 1; layerIdx[f] = layerCount[pre]; }
        pre = f;
      }
    }
    function layerKey(full) {
      if (full === null) return [CSS_BIG];
      var parts = full.split('.'), pre = '', key = [];
      for (var i = 0; i < parts.length; i++) { pre = pre ? pre + '.' + parts[i] : parts[i]; key.push(layerIdx[pre] || 0); }
      key.push(CSS_BIG);
      return key;
    }
    function walk(list, c) {
      for (var i = 0; i < list.length; i++) {
        var r = list[i];
        if (isStyleRule(r)) {
          var nested = r.cssRules && r.cssRules.length > 0;
          var s = c.parentSel === null ? r.selectorText : nestSel(r.selectorText, c.parentSel);
          out.push({ r: r, sel: s, info: c.info, sheet: c.sheet, path: c.path, layer: layerKey(c.layer), applies: c.applies, ro: c.ro || (c.parentSel !== null || nested ? 'uses CSS nesting' : null) });
          if (nested) walk(r.cssRules, { info: c.info, sheet: c.sheet, path: c.path, layer: c.layer, applies: c.applies, ro: 'uses CSS nesting', parentSel: s });
        } else if (hasCls('CSSNestedDeclarations') && r instanceof CSSNestedDeclarations && c.parentSel !== null) {
          out.push({ r: r, sel: c.parentSel, info: c.info, sheet: c.sheet, path: c.path, layer: layerKey(c.layer), applies: c.applies, ro: 'uses CSS nesting' });
        } else if (hasCls('CSSImportRule') && r instanceof CSSImportRule) {
          try { if (r.styleSheet) walkSheet(r.styleSheet, { src: 'import', styleId: null }, c.applies && (!r.media.mediaText || matchMedia(r.media.mediaText).matches)); } catch (err) { unreadable++; }
        } else if (hasCls('CSSLayerStatementRule') && r instanceof CSSLayerStatementRule) {
          for (var j = 0; j < r.nameList.length; j++) regLayer(c.layer ? c.layer + '.' + r.nameList[j] : r.nameList[j]);
        } else if (hasCls('CSSKeyframesRule') && r instanceof CSSKeyframesRule) {
          /* keyframe selectors are not style rules */
        } else if (hasCls('CSSGroupingRule') && r instanceof CSSGroupingRule) {
          var k = groupKey(r);
          var applies = c.applies;
          try {
            if (hasCls('CSSMediaRule') && r instanceof CSSMediaRule) applies = applies && matchMedia(r.media.mediaText).matches;
            else if (hasCls('CSSSupportsRule') && r instanceof CSSSupportsRule) applies = applies && CSS.supports(r.conditionText);
          } catch (err) { /* keep */ }
          var layer = c.layer;
          if (hasCls('CSSLayerBlockRule') && r instanceof CSSLayerBlockRule) {
            var nm = r.name || ('\u0000' + (anon++));
            layer = layer ? layer + '.' + nm : nm;
            regLayer(layer);
          }
          var ro = c.ro;
          if (k === null) ro = ro || 'inside an at-rule that is not edited';
          else if (k.length > 2000) ro = ro || 'inside a very long at-rule';
          walk(r.cssRules, { info: c.info, sheet: c.sheet, path: c.path.concat([k === null ? '?' : k]), layer: layer, applies: applies, ro: ro, parentSel: c.parentSel });
        }
      }
    }
    function walkSheet(sh, info, applies) {
      if (sh.disabled) return;
      var rules;
      try { rules = sh.cssRules; } catch (err) { unreadable++; return; }
      var a = applies;
      try { if (sh.media && sh.media.mediaText && !matchMedia(sh.media.mediaText).matches) a = false; } catch (err) { /* keep */ }
      walk(rules, { info: info, sheet: sh, path: [], layer: null, applies: a, ro: info.src === 'style' ? null : 'not in an inline <style> of the file', parentSel: null });
    }
    var sheets = document.styleSheets;
    for (var i = 0; i < sheets.length; i++) {
      var info = sheetSource(sheets[i]);
      if (info) walkSheet(sheets[i], info, true);
    }
    var adopted = document.adoptedStyleSheets || [];
    for (var j = 0; j < adopted.length; j++) walkSheet(adopted[j], { src: 'constructed', styleId: null }, true);
    return { rules: out, unreadable: unreadable };
  }
  function readIdent(s, i) {
    while (i < s.length) {
      var c = s.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95 || c >= 128) { i++; continue; }
      break;
    }
    return i;
  }
  function skipSelBlock(s, i, open, close) {
    var d = 0;
    for (; i < s.length; i++) {
      var ch = s[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '"' || ch === "'") { var q = ch; i++; while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; } continue; }
      if (ch === open) d++;
      else if (ch === close) { d--; if (d === 0) return i + 1; }
    }
    return s.length;
  }
  function splitSelList(s) {
    var out = [], d = 0, st = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '"' || ch === "'") { var q = ch; i++; while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; } continue; }
      if (ch === '(' || ch === '[') d++;
      else if (ch === ')' || ch === ']') d--;
      else if (ch === ',' && d === 0) { out.push(s.slice(st, i)); st = i + 1; }
    }
    out.push(s.slice(st));
    return out;
  }
  function cmpSpec(a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; }
  function maxSpec(list) {
    var best = [0, 0, 0], parts = splitSelList(list);
    for (var i = 0; i < parts.length; i++) { var sp = specOf(parts[i]); if (cmpSpec(sp, best) > 0) best = sp; }
    return best;
  }
  var LEGACY_PE = { before: 1, after: 1, 'first-line': 1, 'first-letter': 1 };
  /** Specificity [ids, classes, types] of one complex selector. */
  function specOf(s) {
    var sp = [0, 0, 0], i = 0;
    function add(x) { sp[0] += x[0]; sp[1] += x[1]; sp[2] += x[2]; }
    while (i < s.length) {
      var ch = s[i];
      if (ch === '#') { i = readIdent(s, i + 1); sp[0]++; }
      else if (ch === '.') { i = readIdent(s, i + 1); sp[1]++; }
      else if (ch === '[') { i = skipSelBlock(s, i, '[', ']'); sp[1]++; }
      else if (ch === ':') {
        var pe = s[i + 1] === ':';
        var st = i + (pe ? 2 : 1);
        var e = readIdent(s, st);
        var name = s.slice(st, e).toLowerCase();
        var args = null;
        if (s[e] === '(') { var e2 = skipSelBlock(s, e, '(', ')'); args = s.slice(e + 1, e2 - 1); e = e2; }
        i = e;
        if (pe || LEGACY_PE[name]) { sp[2]++; if (args !== null && name === 'slotted') add(maxSpec(args)); continue; }
        if (name === 'where') continue;
        if (name === 'is' || name === 'not' || name === 'has' || name === 'matches' || name === '-webkit-any') { if (args !== null) add(maxSpec(args)); continue; }
        sp[1]++;
        if ((name === 'nth-child' || name === 'nth-last-child') && args !== null) { var mo = /\sof\s/i.exec(args); if (mo) add(maxSpec(args.slice(mo.index + mo[0].length))); }
        if ((name === 'host' || name === 'host-context') && args !== null) add(maxSpec(args));
      }
      else if (ch === '*' || ch === '&') i++;
      else if (/[A-Za-z_\\\u0080-￿]/.test(ch)) { i = readIdent(s, i); sp[2]++; }
      else i++;
    }
    return sp;
  }
  function shorthandsOf(p) {
    var parts = p.split('-'), out = [];
    for (var i = parts.length - 1; i >= 1; i--) out.push(parts.slice(0, i).join('-'));
    if (parts[0] === 'border' && parts.length === 3) out.splice(1, 0, 'border-' + parts[2]);
    if (/^(top|right|bottom|left)$/.test(p)) out.push('inset');
    return out;
  }
  /** The declaration of `p` in a style declaration block (a longhand set through a shorthand with var() reads ''). */
  function declOfStyle(style, p) {
    if (!style) return null;
    var v = style.getPropertyValue(p);
    if (v !== '') return { v: v, imp: style.getPropertyPriority(p) === 'important', via: '' };
    if (p.indexOf('--') === 0) return null;
    var listed = false;
    for (var i = 0; i < style.length; i++) if (style[i] === p) { listed = true; break; }
    if (!listed) return null;
    var shs = shorthandsOf(p);
    for (var j = 0; j < shs.length; j++) {
      var sv = style.getPropertyValue(shs[j]);
      if (sv !== '') return { v: sv, imp: style.getPropertyPriority(shs[j]) === 'important', via: shs[j] };
    }
    return null;
  }
  function cmpArr(a, b) {
    for (var i = 0; i < Math.max(a.length, b.length); i++) { var x = a[i] === undefined ? -1 : a[i], y = b[i] === undefined ? -1 : b[i]; if (x !== y) return x - y; }
    return 0;
  }
  /** > 0 when declaration x wins over y in the cascade (author origin; animations ignored). */
  function cascadeWins(x, y) {
    if (x.imp !== y.imp) return x.imp ? 1 : -1;
    if (!!x.inline !== !!y.inline) return x.inline ? 1 : -1;
    if (x.inline) return 0;
    var lc = cmpArr(x.layer, y.layer);
    if (lc !== 0) return x.imp ? -lc : lc;
    var sc = cmpSpec(x.spec, y.spec);
    if (sc !== 0) return sc;
    return x.order - y.order;
  }
  function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n) : s; }
  function countMatching(sel) {
    try {
      var l = document.querySelectorAll(sel), n = 0;
      for (var i = 0; i < l.length; i++) if (!(l[i].closest && l[i].closest('[data-wysiwyg-ui]'))) n++;
      return n;
    } catch (err) { return 0; }
  }
  /** Answer to get-cascade: for each property, the declarations that apply to the element, winner first. */
  function cascadeReport(el, props, reqId) {
    var col = collectCssRules();
    var all = col.rules;
    var specCache = new Map();
    function specFor(i, e) {
      var m = specCache.get(e);
      if (!m) { m = {}; specCache.set(e, m); }
      if (i in m) return m[i];
      var en = all[i], res = null;
      if (en.applies) {
        try {
          if (e.matches(en.sel)) {
            var parts = splitSelList(en.sel);
            for (var j = 0; j < parts.length; j++) {
              var ok = false;
              try { ok = e.matches(parts[j]); } catch (err) { ok = false; }
              if (ok) { var sp = specOf(parts[j]); if (!res || cmpSpec(sp, res) > 0) res = sp; }
            }
            if (!res) res = maxSpec(en.sel);
          }
        } catch (err) { res = null; }
      }
      m[i] = res;
      return res;
    }
    function cascadeOn(e, p) {
      var list = [];
      var inl = declOfStyle(e.style, p);
      if (inl) list.push({ ei: -1, v: inl.v, imp: inl.imp, via: inl.via, inline: true });
      for (var i = 0; i < all.length; i++) {
        var d = declOfStyle(all[i].r.style, p);
        if (!d) continue;
        var sp = specFor(i, e);
        if (!sp) continue;
        list.push({ ei: i, v: d.v, imp: d.imp, via: d.via, spec: sp, layer: all[i].layer, order: i });
      }
      list.sort(function (x, y) { return cascadeWins(y, x); });
      return list;
    }
    // identity of rules in inline <style> sheets: k of n among rules with the same path + fingerprint
    var pops = new Map();
    function identity(en) {
      var pop = pops.get(en.sheet);
      if (!pop) {
        pop = {};
        for (var i = 0; i < all.length; i++) {
          var o = all[i];
          if (o.sheet !== en.sheet || o.ro) continue;
          var key = o.path.join('\u0001') + '\u0002' + cssFp(o.r.cssText);
          (pop[key] = pop[key] || []).push(o);
        }
        pops.set(en.sheet, pop);
      }
      var fp = cssFp(en.r.cssText);
      var l = pop[en.path.join('\u0001') + '\u0002' + fp] || [];
      return { fp: fp, k: l.indexOf(en), n: l.length };
    }
    var outRules = [], outIdx = new Map();
    function ref(i) {
      if (outIdx.has(i)) return outIdx.get(i);
      if (outRules.length >= 400) return -2;
      var en = all[i];
      var o = { src: en.info.src, styleId: en.info.styleId, path: en.path.map(function (p) { return trunc(p, 2000); }), sel: trunc(en.sel, 2000), fp: null, k: 0, n: 0, count: 0, ro: en.ro, m: false };
      if (en.info.src === 'style' && !en.ro) { var id = identity(en); if (id.k >= 0) { o.fp = id.fp; o.k = id.k; o.n = id.n; } }
      outIdx.set(i, outRules.length);
      outRules.push(o);
      return outRules.length - 1;
    }
    var outProps = {}, varNames = [];
    for (var pi = 0; pi < props.length && pi < 100; pi++) {
      var p = props[pi];
      var list = cascadeOn(el, p);
      var decls = [];
      for (var di = 0; di < list.length && decls.length < 50; di++) {
        var x = list[di];
        var r = x.inline ? -1 : ref(x.ei);
        if (r === -2) break;
        decls.push({ r: r, v: trunc(x.v, 4000), imp: x.imp, via: x.via });
      }
      outProps[p] = { computed: trunc(rGetComputedStyle(el).getPropertyValue(p), 4000), decls: decls };
      if (list.length) {
        var re = /var\(\s*(--[A-Za-z0-9_-]+)/g, mv;
        while ((mv = re.exec(list[0].v)) && varNames.length < 30) if (varNames.indexOf(mv[1]) < 0) varNames.push(mv[1]);
      }
    }
    var outVars = {};
    for (var vi = 0; vi < varNames.length; vi++) {
      var name = varNames[vi], found = { r: -2, v: '', imp: false, on: null };
      for (var e = el; e && e.nodeType === 1; e = e.parentElement) {
        var vl = cascadeOn(e, name);
        if (!vl.length) continue;
        var w = vl[0];
        var wr = w.inline ? -1 : ref(w.ei);
        if (wr === -2) break;
        found = { r: wr, v: trunc(w.v, 4000), imp: w.imp, on: e === el ? null : idOf(e) };
        break;
      }
      outVars[name] = found;
    }
    // the rules that style this element at all (edit targets), most specific / latest first
    var mine = [];
    for (var ri = 0; ri < all.length; ri++) { var spm = specFor(ri, el); if (spm) mine.push({ i: ri, spec: spm, layer: all[ri].layer, order: ri, imp: false }); }
    mine.sort(function (x, y) { return cascadeWins(y, x); });
    for (var mi = 0; mi < mine.length && mi < 100; mi++) {
      var oi = ref(mine[mi].i);
      if (oi < 0) break;
      outRules[oi].m = true;
      outRules[oi].count = countMatching(all[mine[mi].i].sel);
    }
    return { type: 'cascade', reqId: reqId, ok: true, rules: outRules, props: outProps, vars: outVars, unreadable: col.unreadable };
  }
  /** Soft rule edit: change the same rule in the live CSSOM; ok only when its cssText then equals the file's. */
  function applyRuleEdit(m) {
    var col = collectCssRules();
    var hits = [];
    var bySheet = new Map();
    for (var i = 0; i < col.rules.length; i++) {
      var en = col.rules[i];
      if (en.info.src !== 'style' || en.info.styleId !== m.styleId || en.ro) continue;
      if (en.path.join('\u0001') !== m.path.join('\u0001') || cssFp(en.r.cssText) !== m.fp) continue;
      if (!bySheet.has(en.sheet)) bySheet.set(en.sheet, []);
      bySheet.get(en.sheet).push(en.r);
    }
    var bad = false;
    bySheet.forEach(function (l) { if (l.length !== m.n || !l[m.k]) bad = true; else hits.push(l[m.k]); });
    if (bad || !hits.length) return false;
    for (var j = 0; j < hits.length; j++) {
      var r = hits[j];
      if (m.value === null) r.style.removeProperty(m.prop);
      else r.style.setProperty(m.prop, m.value, m.important ? 'important' : '');
      if (cssFp(r.cssText) !== m.expect) return false;
    }
    return true;
  }

  // ---- messages from shell
  function onShellMessage(ev) {
    var m = ev.data;
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      case 'select': {
        var el = byId(m.id);
        if (!el) { setSelection(null); return; }
        var si = slideOf(el);
        var reveal = function () {
          if (!el.isConnected) return;
          if (!m.noScroll) { var r = (pinSpacerOf(el) || el).getBoundingClientRect(); if (r.bottom <= 0 || r.top >= window.innerHeight) scrollToEl(el, true); }
          updateOverlay(true);
        };
        if (si >= 0 && si !== currentSlide && deckMode === 'single' && !BOOT.live) showSlide(si, false, reveal);
        setSelection(el, { silent: !!m.silent });
        if (!navBusy) reveal();
        break;
      }
      case 'clear-selection': setSelection(null, { silent: true }); break;
      case 'hover': { hoverEl = m.id === null ? null : byId(m.id); updateOverlay(true); break; }
      case 'show-slide': if (!BOOT.live) showSlide(m.index); break;
      case 'live': setLivePaused(m.paused === true); break;
      case 'interact': interactOn = m.on === true; updateOverlay(true); break;
      case 'page-key':
        // a deck the editor found no slides in (drawn by a script): PageDown/PageUp press the deck's own keys
        if (!BOOT.live && typeof m.key === 'string' && m.key in KEY_CODES) {
          // one key at a time: the page finishes its reaction (transition lock, timers) before the next key is pressed,
          // so a quick second press is not swallowed by the deck's lock and every press has a known state around it
          pageKeyQueue.push(m);
          if (pageKeyQueue.length === 1) nextPageKey();
        }
        break;
      case 'snap': setSnapCfg(m); break;
      // the shell saw the mouse button go up: a drag this frame is still running lost its pointerup, so it ends here,
      // committed like a normal release (nothing happens when no drag runs)
      case 'end-drag': if (drag) endDrag(true); break;
      case 'deck-mode': unpin(); deckMode = m.mode; showSlide(currentSlide); break;
      case 'get-computed': {
        var t = byId(m.id);
        if (!t) { send({ type: 'computed', reqId: m.reqId, props: null }); return; }
        var cs = rGetComputedStyle(t);
        var out = {};
        m.props.forEach(function (p) { out[p] = cs.getPropertyValue(p); });
        send({ type: 'computed', reqId: m.reqId, props: out, rect: rectOf(t) });
        break;
      }
      case 'apply-style': {
        // the source element may be shown several times (x-for / v-for / cloned templates): every copy gets the change
        var tes = allById(m.id);
        for (var ti = 0; ti < tes.length; ti++) {
          var te = tes[ti];
          Object.keys(m.props).forEach(function (k) { if (m.props[k] === null) te.style.removeProperty(k); else te.style.setProperty(k, m.props[k]); });
        }
        updateOverlay(true);
        if (sel && sel.id === m.id && sel.el.isConnected) send({ type: 'select', info: describe(sel.el) });
        break;
      }
      case 'get-cascade': {
        var tc = byId(m.id);
        var rep = null;
        if (tc && Array.isArray(m.props)) { try { rep = cascadeReport(tc, m.props, m.reqId); } catch (err) { rep = null; } }
        send(rep || { type: 'cascade', reqId: m.reqId, ok: false });
        break;
      }
      case 'apply-rule': {
        var rok = false;
        try { rok = applyRuleEdit(m); } catch (err) { rok = false; }
        send({ type: 'rule-applied', reqId: m.reqId, ok: rok });
        updateOverlay(true);
        if (sel && sel.el && sel.el.isConnected) send({ type: 'select', info: describe(sel.el) });
        break;
      }
      case 'apply-attr': {
        var tas = allById(m.id);
        for (var ai = 0; ai < tas.length; ai++) { if (m.value === null) tas[ai].removeAttribute(m.name); else tas[ai].setAttribute(m.name, m.value); }
        updateOverlay(true);
        break;
      }
      case 'text-begin-ack': {
        var pb = pendingBegin; pendingBegin = null;
        if (!pb || pb.id !== m.id) return;
        if (m.ok) enterEditing(pb.root, pb.x, pb.y, m.flat === true, Array.isArray(m.lock) ? m.lock : null);
        else if (!m.quiet && m.silent !== true) send({ type: 'notice', level: 'warn', msg: m.reason || 'This text cannot be edited safely.' });
        break;
      }
      case 'commit-text': commitEditing(); send({ type: 'ack', reqId: m.reqId }); break;
      case 'get-around': { var ga = byId(m.id); send({ type: 'around', reqId: m.reqId, texts: ga ? textsAround(ga) : [] }); break; }
      case 'math-insert-begin': {
        // where the caret is, as the items in front of it; the text is committed first so the file is current when the shell inserts
        if (!editing) { send({ type: 'notice', level: 'info', msg: 'Click into a text first, then insert the formula at the caret.' }); return; }
        var cs0 = window.getSelection();
        var rg = cs0 && cs0.rangeCount ? cs0.getRangeAt(0) : null;
        if (!rg || !editing.root.contains(rg.startContainer)) { send({ type: 'notice', level: 'info', msg: 'Click into the text where the formula should go.' }); return; }
        var before = serialize(editing.root, { node: rg.startContainer, offset: rg.startOffset });
        var eid = editing.id;
        commitEditing();
        send({ type: 'math-insert-at', id: eid, items: before });
        break;
      }
      case 'start-text-edit': {
        var base = m.id === null ? (sel && sel.el) : byId(m.id);
        var bst = base && svgTextOf(base);
        if (bst) { beginSvgText(bst); break; }
        if (base) { var rt = resolveTextRoot(base); if (rt) requestTextEdit(rt, undefined, undefined, undefined, base); else send({ type: 'notice', level: 'info', msg: NO_TEXT_IN }); }
        break;
      }
      case 'exec': {
        if (!editing) { send({ type: 'notice', level: 'info', msg: 'Double-click text to edit it first, then apply formatting.' }); return; }
        editing.root.focus({ preventScroll: true });
        var cmd = { bold: 'bold', italic: 'italic', underline: 'underline', strike: 'strikeThrough' }[m.cmd];
        if (cmd) document.execCommand(cmd);
        break;
      }
      case 'get-state': send({ type: 'state', reqId: m.reqId, scroll: [window.scrollX, window.scrollY], slide: currentSlide, editing: !!editing }); break;
      case 'ping': send({ type: 'pong', n: m.n }); break;
    }
  }

  // ---- lifecycle
  function scanRuntime() {
    var all = document.getElementsByTagName('*');
    var n = 0;
    for (var i = 0; i < all.length; i++) if (isRuntime(all[i])) n++;
    return n;
  }
  /** GSAP ScrollTrigger in use: animations are tied to the scroll position instead of time. */
  function hasScrollTriggers() {
    try { var ST = window.ScrollTrigger; return !!(ST && typeof ST.getAll === 'function' && ST.getAll().length); } catch (err) { return false; }
  }
  function scrollLinked(t) {
    for (var a = t; a; a = a.parent) if (a.scrollTrigger) return true;
    return false;
  }
  function neutralizeLibraries() {
    try {
      if (window.gsap && window.gsap.globalTimeline) {
        // An animation driven by a ScrollTrigger has no end state in time: it shows what belongs to the scroll position, as
        // on the real page (a pinned horizontal track must follow the scrolling, or most of it can never be reached).
        // Forcing it to its end and putting the ticker to sleep would freeze it there. See settleAfterScroll().
        var st = hasScrollTriggers();
        var kids = window.gsap.globalTimeline.getChildren(true, true, true);
        kids.forEach(function (t) {
          if (st && scrollLinked(t)) return;
          try { var d = t.totalDuration(); if (isFinite(d)) t.progress(1); else t.pause(0); } catch (err) { /* ignore */ }
        });
        if (!st) window.gsap.ticker.sleep && window.gsap.ticker.sleep();
      }
    } catch (err) { /* ignore */ }
    try {
      if (document.getAnimations) document.getAnimations().forEach(function (a) { try { a.finish(); } catch (err) { a.cancel(); } });
    } catch (err) { /* ignore */ }
  }
  // ---- scroll- and resize-driven pages (edit mode)
  // After the load fast-forward the clock stands still, so a page that reacts to scrolling through timers or frames
  // (throttled/debounced handlers as in AOS, reveal-on-scroll, charts started by an IntersectionObserver, GSAP
  // ScrollTrigger) would stop half way. Every scroll or resize of the canvas therefore lets the page run a bounded
  // slice of virtual time; then it stands still again. Nothing runs while the user does not scroll.
  // Only what the scroll set off runs: timers that were already waiting (a carousel interval, a clock) stay where they are.
  var SCROLL_HORIZON = 2500, SCROLL_BUDGET = 500, scrollFfAt = 0, scrollMinId = 0;
  function scrollSettled() {
    scrollMinId = 0;
    neutralizeLibraries();
    updateOverlay(true);
  }
  function settleAfterScroll(e) {
    if (!BOOT.neutralize || liveOn) return;
    if (e && e.target && e.target.nodeType === 1 && isUi(e.target)) return;
    if (!settled) {
      // the load fast-forward is still under way (it may already idle at its horizon): give it the time the scroll needs
      if (ffBusy) fastForward(SCROLL_HORIZON, SCROLL_BUDGET, null);
      return;
    }
    var n = rNow();
    // ffMinId is only set here and reset by every other fastForward(): > 0 means the scroll fast-forward runs alone
    var mine = ffBusy && ffMinId > 0;
    if (mine && n - scrollFfAt < 150) return;
    scrollFfAt = n;
    try { if (hasScrollTriggers() && window.gsap && window.gsap.ticker && window.gsap.ticker.wake) window.gsap.ticker.wake(); } catch (err) { /* ignore */ }
    var other = ffBusy && !mine; // another fast-forward is under way (slide change, replayed click): it keeps running everything
    if (!scrollMinId) scrollMinId = nextId;
    fastForward(SCROLL_HORIZON, SCROLL_BUDGET, ffDone.indexOf(scrollSettled) < 0 ? scrollSettled : null);
    ffMinId = other ? 0 : scrollMinId;
  }
  if (BOOT.neutralize) {
    window.addEventListener('scroll', settleAfterScroll, true);
    window.addEventListener('resize', settleAfterScroll);
  }

  function onLoaded() {
    fixAliases();
    initDeck();
    var r = BOOT.restore || {};
    interactOn = !!r.interact;
    setSnapCfg(r.snap);
    var k = currentSlide;
    function fin() {
      navBusy = false;
      // the page's own scroll position; a deck that fills a fixed viewport has none to restore
      if (r.scroll && (r.scroll[0] || r.scroll[1]) && scrollerOf(document.body || document.documentElement) === (document.scrollingElement || document.documentElement)) window.scrollTo(r.scroll[0], r.scroll[1]);
      if (BOOT.live) {
        if (!livePaused) thawClock();
        rSetInterval(syncFromPage, 150);
      } else if (BOOT.neutralize) {
        rSetTimeout(function () { neutralizeLibraries(); }, 300);
        // run the page's timers and frames ahead on the stopped clock, then keep it frozen at that end state
        fastForward(FF_HORIZON, FF_BUDGET, function () {
          settled = true;
          fixAliases();
          neutralizeLibraries();
          settleSmil();
          if (!navBusy) holdSlide(); // a slide change under way finishes by itself
          updateOverlay(true);
        });
      }
      // Interact: the deck's own controls may change the slide
      if (!BOOT.live) rSetInterval(function () { if (interactOn && (driver || activeClass || deckMode === 'all')) syncFromPage(); }, 400);
      if (slideEls.length) deckMsg();
      send({ type: 'ready', runtimeCount: scanRuntime(), title: document.title });
      if (r.selectId !== undefined && r.selectId !== null) {
        var el = byId(r.selectId);
        if (el) setSelection(el);
      }
    }
    navBusy = true;
    whenDeckReady(slideEls.length ? 2500 : 0, function () {
      replaySteps(r.clicks || [], function () {
        if (!slideEls.length) { fin(); return; }
        if (!BOOT.live) { showSlide(k, true, fin, true); return; }
        // playing: the deck is taken to the slide through its own navigation so its entrance effects fire
        if (deckMode === 'all') { if (k > 0) scrollToEl(slideEls[k], false); fin(); return; }
        findDriver();
        if (driver) { if (k > 0) { try { driver.go(k); } catch (err) { /* ignore */ } } fin(); return; }
        if (k === 0 || pageCurrent() < 0 || pageCurrent() === k) { fin(); return; }
        keySteps(k, ++navSeq, function () { fin(); }, true);
      });
    });
  }
  if (document.readyState === 'complete') rSetTimeout(onLoaded, 0);
  else window.addEventListener('load', function () { rSetTimeout(onLoaded, 50); });

  // ---- event neutralisation (document scripts never see UI events in edit mode)
  var BLOCK_EVENTS = ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'touchmove', 'keydown', 'keyup', 'keypress', 'contextmenu', 'wheel', 'submit', 'mouseover', 'mouseout', 'pointerover', 'pointerout', 'mouseenter', 'mouseleave', 'pointerenter', 'pointerleave', 'dragstart', 'selectstart', 'focusin', 'focusout', 'mousemove', 'pointermove', 'input', 'change', 'beforeinput', 'paste', 'copy', 'cut', 'hashchange', 'popstate'];
  var HOVER_EVENTS = { mousemove: 1, pointermove: 1, mouseover: 1, mouseout: 1, pointerover: 1, pointerout: 1, mouseenter: 1, mouseleave: 1, pointerenter: 1, pointerleave: 1 };
  BLOCK_EVENTS.forEach(function (name) {
    window.addEventListener(name, function (e) {
      if (replaying) return;
      if (liveOn) {
        // playing: the page gets everything. What moves it along is remembered, so Stop comes back to where the user was
        // (only for a deck the editor found no slides in: with slides the position itself is followed, and a recorded click
        // would be done again after every reload)
        if (!e.isTrusted || !e.target || e.target.nodeType !== 1 || slideEls.length) return;
        if (name === 'click') { var ls = clickStep(e.target); if (ls) send(ls); }
        else if (name === 'keydown' && e.key in KEY_CODES && !e.ctrlKey && !e.metaKey && !e.altKey && !/^(input|textarea|select)$/.test(e.target.localName) && !e.target.isContentEditable) send({ type: 'interact-key', key: e.key });
        return;
      }
      var path = e.composedPath ? e.composedPath() : [];
      var inUi = path.indexOf(host) >= 0;
      // "Interact": a click reaches the page's own handlers (tabs, accordions...); the target is remembered so a reload can replay it
      if (interactOn && (name === 'click' || name === 'change' || name === 'input') && !inUi && !editing && e.target && e.target.nodeType === 1) {
        if (name === 'click') { var cs = clickStep(e.target); if (cs) send(cs); }
        pageActed = true;
        // let the page's reaction (timers, frames) reach its end; a deck's own Next button changed the slide: follow it
        if (BOOT.neutralize) fastForward(INTERACT_HORIZON, INTERACT_BUDGET, syncFromPage, true);
        else syncSoon();
        return;
      }
      // "Interact": the page also sees where the pointer is (controls that only show while the mouse moves, hover menus)
      if (interactOn && HOVER_EVENTS[name] && !inUi && !editing && !drag) return;
      if (!inUi) {
        e.stopImmediatePropagation();
      }
      switch (name) {
        case 'click': case 'dblclick': case 'contextmenu':
          if (!inUi && !(editing && editing.root.contains(e.target))) e.preventDefault();
          break;
        case 'submit': e.preventDefault(); break;
        case 'selectstart': if (!editing && !svgEdit) e.preventDefault(); break;
        case 'dragstart': if (!(editing && editing.root.contains(e.target))) e.preventDefault(); break;
        case 'hashchange': case 'popstate': break;
      }
    }, true);
  });
  // submit/navigation guards
  window.addEventListener('beforeunload', function (e) { e.stopImmediatePropagation(); }, true);


  // dynamic runtime additions are detected lazily via isRuntime(); report count on demand
  window.addEventListener('error', function (e) { report('script error: ' + (e.message || e)); });
})();
