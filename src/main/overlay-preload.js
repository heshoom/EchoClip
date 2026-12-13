'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlay', {
  onState: (callback) => ipcRenderer.on('overlay:state', (_event, state) => callback(state)),
  clip: () => ipcRenderer.send('overlay:action', 'clip'),
  open: () => ipcRenderer.send('overlay:action', 'open'),
  close: () => ipcRenderer.send('overlay:action', 'close'),
});
