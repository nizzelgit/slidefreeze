'use strict';
// Runs in the editor UI's top frame only (sandboxed preload, context isolation). Exposes window.wysiwygDesktop:
// a fixed set of functions with checked arguments. ipcRenderer itself, Node and paths for writing are never exposed;
// the edited document lives in an opaque-origin sandboxed iframe and cannot reach this object at all.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const isId = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const isBytes = (v) => v instanceof Uint8Array;
const invalid = () => Promise.resolve({ error: 'invalid arguments' });

let openListener = null;
ipcRenderer.on('wysiwyg:open-file', (_e, payload) => {
  if (openListener) openListener(payload);
});

contextBridge.exposeInMainWorld(
  'wysiwygDesktop',
  Object.freeze({
    version: 1,
    /** native open dialog -> { docId, name, path, assetBase, bytes } | null | { error } */
    open: () => ipcRenderer.invoke('wysiwyg:open-dialog'),
    /** a File from a drop / file input: opened from its real path (null when it has none) */
    openDropped: (file) => {
      let p = '';
      try {
        p = webUtils.getPathForFile(file);
      } catch {
        p = '';
      }
      return p ? ipcRenderer.invoke('wysiwyg:open-path', p) : Promise.resolve(null);
    },
    /** overwrite the document the main process knows by this id */
    save: (docId, bytes) => (isId(docId) && isBytes(bytes) ? ipcRenderer.invoke('wysiwyg:save', docId, bytes) : invalid()),
    /** native save dialog; returns the new document info, null when cancelled */
    saveAs: (docId, suggestedName, bytes) =>
      (docId === null || isId(docId)) && typeof suggestedName === 'string' && suggestedName.length < 1024 && isBytes(bytes)
        ? ipcRenderer.invoke('wysiwyg:save-as', docId, suggestedName, bytes)
        : invalid(),
    /** files from the command line or a second launch (the user already answered the unsaved-changes question) */
    onOpenFile: (cb) => {
      if (typeof cb === 'function') openListener = cb;
    },
    /** the page is ready to receive files */
    ready: () => ipcRenderer.send('wysiwyg:ready'),
  }),
);
