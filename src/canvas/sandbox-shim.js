/* Preview-only compatibility layer for the sandboxed canvas (Edit, Play and Preview). Never part of the saved file.
 * The document runs in a srcdoc iframe with an opaque origin. Two things every ordinary tab has do not work there:
 *  - history.pushState/replaceState with a URL throw a SecurityError (the URL resolves against the editor's address),
 *    which aborts the init code of decks that keep the slide number in the hash;
 *  - localStorage/sessionStorage throw on access.
 * Both are made to behave as in a tab: the hash of the URL is kept (location.hash reads it back), the state object
 * is kept, storage lives in memory for as long as the canvas does. Plain ES5-style script, no imports. */
(function () {
  'use strict';
  // Preview: the document should not find an extra <script> in its DOM
  var PREVIEW = __WYSIWYG_SHIM_REMOVE__;
  try { if (PREVIEW && document.currentScript) document.currentScript.remove(); } catch (err) { /* ignore */ }
  // Preview: a page that cancels mousedown (a carousel's drag handling) would never get the keyboard focus from a click
  // into the frame, so its arrow keys would do nothing
  try { if (PREVIEW) window.addEventListener('pointerdown', function () { try { window.focus(); } catch (err) { /* ignore */ } }, true); } catch (err) { /* ignore */ }
  try {
    var HP = window.History && window.History.prototype;
    if (HP && typeof HP.replaceState === 'function') {
      var fake = null; // { v: state } once the browser refused to store a state itself
      var stateDesc = Object.getOwnPropertyDescriptor(HP, 'state');
      var hashOf = function (url) {
        var s = String(url), i = s.indexOf('#');
        return i >= 0 ? s.slice(i) : '';
      };
      var wrap = function (native) {
        return function (state, title, url) {
          var args = [state, title === undefined ? '' : title];
          if (url === undefined || url === null) {
            try { native.apply(this, args); fake = null; return; } catch (err) { fake = { v: state }; return; }
          }
          try { native.apply(this, args.concat([url])); fake = null; return; } catch (err) { /* not allowed for this origin */ }
          // keep what can be kept: this document's own address with the new fragment
          try { native.apply(this, args.concat([String(location.href).split('#')[0] + hashOf(url)])); fake = null; return; } catch (err2) { /* next */ }
          try { native.apply(this, args); fake = null; return; } catch (err3) { /* next */ }
          fake = { v: state };
        };
      };
      HP.pushState = wrap(HP.pushState);
      HP.replaceState = wrap(HP.replaceState);
      if (stateDesc && stateDesc.get && stateDesc.configurable) {
        Object.defineProperty(HP, 'state', {
          configurable: true, enumerable: stateDesc.enumerable,
          get: function () { return fake ? fake.v : stateDesc.get.call(this); },
        });
        window.addEventListener('popstate', function () { fake = null; }, true);
      }
    }
  } catch (err) { /* ignore */ }

  function memoryStorage() {
    var data = Object.create(null), keys = [];
    var api = {
      getItem: function (k) { k = String(k); return k in data ? data[k] : null; },
      setItem: function (k, v) { k = String(k); if (!(k in data)) keys.push(k); data[k] = String(v); },
      removeItem: function (k) { k = String(k); if (k in data) { delete data[k]; keys.splice(keys.indexOf(k), 1); } },
      clear: function () { data = Object.create(null); keys = []; },
      key: function (i) { return i >= 0 && i < keys.length ? keys[i] : null; },
    };
    Object.defineProperty(api, 'length', { get: function () { return keys.length; } });
    if (typeof Proxy !== 'function') return api;
    // storage.name / storage.name = value, as pages use it
    return new Proxy({}, {
      get: function (t, p) { return p in api || typeof p !== 'string' ? api[p] : api.getItem(p) === null ? undefined : api.getItem(p); },
      set: function (t, p, v) { if (typeof p === 'string' && !(p in api)) api.setItem(p, v); return true; },
      has: function (t, p) { return p in api || (typeof p === 'string' && api.getItem(p) !== null); },
      deleteProperty: function (t, p) { if (typeof p === 'string') api.removeItem(p); return true; },
      ownKeys: function () { return keys.slice(); },
      getOwnPropertyDescriptor: function (t, p) { return typeof p === 'string' && api.getItem(p) !== null ? { value: api.getItem(p), writable: true, enumerable: true, configurable: true } : undefined; },
    });
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    var works = false;
    try { works = !!window[name]; } catch (err) { works = false; }
    if (works) return;
    try {
      var store = memoryStorage();
      Object.defineProperty(window, name, { configurable: true, enumerable: true, get: function () { return store; } });
    } catch (err) { /* ignore */ }
  });
})();
