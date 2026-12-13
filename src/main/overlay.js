'use strict';

const { BrowserWindow, screen } = require('electron');
const path = require('path');

/**
 * A small always-on-top widget: buffer status and a Clip button, so you can
 * clip without bringing the main window forward.
 */
class Overlay {
  constructor({ onClip, onOpen }) {
    this.onClip = onClip;
    this.onOpen = onOpen;
    this.win = null;
    this.state = { listening: true, bufferText: '', canClip: false, saving: false };
  }

  isOpen() {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  show() {
    if (this.isOpen()) {
      this.win.showInactive();
      return;
    }

    const display = screen.getPrimaryDisplay().workArea;
    const width = 280;
    const height = 72;
    this.win = new BrowserWindow({
      width,
      height,
      x: display.x + display.width - width - 24,
      y: display.y + 24,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      title: 'EchoClip',
      webPreferences: {
        preload: path.join(__dirname, 'overlay-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.win.loadFile(path.join(__dirname, '..', 'overlay', 'index.html'));
    this.win.once('ready-to-show', () => {
      this.push();
      this.win.showInactive();
    });
    this.win.on('closed', () => {
      this.win = null;
    });
  }

  hide() {
    if (!this.isOpen()) return;
    this.win.close();
  }

  setVisible(visible) {
    if (visible) this.show();
    else this.hide();
  }

  destroy() {
    this.hide();
  }

  update(partial) {
    Object.assign(this.state, partial);
    this.push();
  }

  push() {
    if (!this.isOpen()) return;
    this.win.webContents.send('overlay:state', this.state);
  }

  handleMessage(type) {
    if (type === 'clip') this.onClip();
    else if (type === 'open') this.onOpen();
    else if (type === 'close') this.hide();
  }
}

module.exports = { Overlay };
