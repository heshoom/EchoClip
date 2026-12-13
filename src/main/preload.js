'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echo', {
  getState: () => ipcRenderer.invoke('app:state'),
  notify: (title, body) => ipcRenderer.send('app:notify', { title, body }),

  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  chooseClipsDir: () => ipcRenderer.invoke('settings:choose-dir'),
  suspendHotkey: (suspended) => ipcRenderer.invoke('hotkey:suspend', suspended),

  clipBegin: (info) => ipcRenderer.invoke('clip:begin', info),
  clipChunk: (id, bytes) => ipcRenderer.invoke('clip:chunk', id, bytes),
  clipEnd: (id, meta) => ipcRenderer.invoke('clip:end', id, meta),
  clipAbort: (id) => ipcRenderer.invoke('clip:abort', id),

  listClips: () => ipcRenderer.invoke('library:list'),
  renameClip: (id, name) => ipcRenderer.invoke('library:rename', id, name),
  pinClip: (id, pinned) => ipcRenderer.invoke('library:pin', id, pinned),
  deleteClip: (id) => ipcRenderer.invoke('library:delete', id),
  exportClip: (id, format, bitrate) => ipcRenderer.invoke('library:export', id, format, bitrate),
  trimClip: (id, start, end, mode) => ipcRenderer.invoke('library:trim', id, start, end, mode),
  revealClip: (id) => ipcRenderer.invoke('library:reveal', id),
  revealPath: (filePath) => ipcRenderer.invoke('library:reveal-path', filePath),
  openClipsFolder: () => ipcRenderer.invoke('library:open-folder'),

  transcribeClip: (id) => ipcRenderer.invoke('captions:transcribe', id),
  cancelTranscribe: (id) => ipcRenderer.invoke('captions:cancel', id),
  exportCaptions: (id) => ipcRenderer.invoke('captions:export', id),
  copyText: (text) => ipcRenderer.invoke('app:copy-text', text),
  onCaptionProgress: (callback) =>
    ipcRenderer.on('captions:progress', (_event, payload) => callback(payload)),

  listApps: () => ipcRenderer.invoke('apps:list'),
  applyApps: (config) => ipcRenderer.invoke('apps:apply', config),
  appStatuses: () => ipcRenderer.invoke('apps:statuses'),
  onAppPcm: (callback) => ipcRenderer.on('apps:pcm', (_event, payload) => callback(payload)),
  onAppStatus: (callback) => ipcRenderer.on('apps:status', (_event, payload) => callback(payload)),

  syncOverlay: (state) => ipcRenderer.send('overlay:sync', state),
  setOverlayVisible: (visible) => ipcRenderer.invoke('overlay:set-visible', visible),

  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  dismissUpdate: (version) => ipcRenderer.invoke('updates:dismiss', version),
  openUpdate: (url) => ipcRenderer.invoke('updates:open', url),

  onClipTrigger: (callback) =>
    ipcRenderer.on('clip:trigger', (_event, options) => callback(options || {})),
  onSettingsChanged: (callback) =>
    ipcRenderer.on('settings:changed', (_event, payload) => callback(payload)),
});
