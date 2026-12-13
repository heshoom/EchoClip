'use strict';

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  Notification,
  globalShortcut,
  ipcMain,
  dialog,
  shell,
  session,
  clipboard,
  desktopCapturer,
  nativeImage,
} = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { Settings, BUFFER_MINUTES, EXTRA_HOTKEYS } = require('./settings');
const { Library, sanitizeName } = require('./library');
const { Transcriber } = require('./transcriber');
const { AppsCapture, listApps } = require('./apps');
const { Overlay } = require('./overlay');
const { checkForUpdate } = require('./updates');
const { CAPTION_MODELS, CAPTION_LANGUAGES, formatCaptions } = require('./captions');
const encoder = require('./encoder');

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const START_HIDDEN = process.argv.includes('--hidden');
const PEAK_COUNT = 300;
const MIN_TRIM_SECONDS = 0.1;

let win = null;
let tray = null;
let settings = null;
let library = null;
let transcriber = null;
let appsCapture = null;
let overlay = null;
let quitting = false;
/** Which of the registered shortcuts actually bound: { hotkey: true, hotkey15: false, ... } */
let hotkeysBound = {};

/** Clips that are currently being encoded, keyed by clip id. */
const encodes = new Map();

// Capture has to start on launch, before the user has clicked anything.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(start);
}

function start() {
  // Windows only shows notifications for apps with an AppUserModelID.
  app.setAppUserModelId(app.isPackaged ? 'com.echoclip.app' : process.execPath);

  settings = new Settings();
  library = new Library();
  transcriber = new Transcriber({
    onProgress: (id, stage, progress) => sendToRenderer('captions:progress', { id, stage, progress }),
  });
  appsCapture = new AppsCapture({
    // PCM is copied into a fresh ArrayBuffer so Electron can transfer it to the window.
    onPcm: ({ exe, pcm }) => {
      const copy = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
      sendToRenderer('apps:pcm', { exe, pcm: copy });
    },
    onStatus: (status) => sendToRenderer('apps:status', status),
  });
  overlay = new Overlay({
    onClip: () => triggerClip({}),
    onOpen: showWindow,
  });

  configureSession();
  registerIpc();
  createWindow();
  createTray();
  registerAllHotkeys();
  applyLoginItem();
  if (settings.get().showOverlay) overlay.show();
}

function configureSession() {
  const ses = session.defaultSession;

  // System audio comes from getDisplayMedia's loopback track. The renderer
  // drops the video track straight away; only the audio is used.
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        if (sources.length === 0) callback({});
        else callback({ video: sources[0], audio: 'loopback' });
      })
      .catch(() => callback({}));
  });

  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'display-capture');
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 920,
    minHeight: 640,
    show: false,
    title: 'EchoClip',
    icon: path.join(ASSETS, 'icon.png'),
    backgroundColor: '#0a0b0f',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0a0b0f', symbolColor: '#a4abbd', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Keep capturing at full speed while the window is hidden in the tray.
      backgroundThrottling: false,
    },
  });
  win.removeMenu();

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  win.once('ready-to-show', () => {
    if (!START_HIDDEN) win.show();
  });

  win.on('close', (event) => {
    if (quitting || !settings.get().closeToTray) return;
    event.preventDefault();
    win.hide();
    if (!settings.get().trayHintShown) {
      settings.update({ trayHintShown: true });
      notify('EchoClip is still running', 'It keeps listening from the system tray. Right-click the tray icon to quit.');
    }
  });

  win.on('closed', () => {
    win = null;
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function hotkeyStatus() {
  return {
    hotkeyRegistered: Boolean(hotkeysBound.hotkey),
    hotkeysBound: { ...hotkeysBound },
  };
}

function broadcastSettings() {
  sendToRenderer('settings:changed', { settings: settings.get(), ...hotkeyStatus() });
}

/** Asks the renderer to save a clip. options may include seconds or openTrim. */
function triggerClip(options = {}) {
  sendToRenderer('clip:trigger', options);
  showWindowQuietly();
}

function showWindowQuietly() {
  // The overlay can clip without stealing focus from a game; the main window
  // still needs to be alive to encode. Don't force it to the front.
  if (win && !win.isDestroyed() && !win.isVisible()) win.showInactive();
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title,
    body,
    icon: path.join(ASSETS, 'icon.png'),
    silent: true,
  });
  notification.on('click', showWindow);
  notification.show();
}

// ---------------------------------------------------------------- tray

function formatLength(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'tray.png')));
  tray.on('click', showWindow);
  refreshTray();
}

function refreshTray() {
  if (!tray) return;
  const s = settings.get();
  tray.setToolTip(s.listening ? 'EchoClip: listening' : 'EchoClip: paused');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: `Clip last ${formatLength(s.clipSeconds)}`,
        enabled: s.listening,
        accelerator: hotkeysBound.hotkey ? s.hotkey : undefined,
        registerAccelerator: false,
        click: () => triggerClip({}),
      },
      {
        label: s.showOverlay ? 'Hide overlay' : 'Show overlay',
        click: () => {
          const next = settings.update({ showOverlay: !s.showOverlay });
          overlay.setVisible(next.showOverlay);
          refreshTray();
          broadcastSettings();
        },
      },
      {
        label: s.listening ? 'Pause listening' : 'Resume listening',
        click: () => {
          settings.update({ listening: !s.listening });
          refreshTray();
          broadcastSettings();
        },
      },
      { type: 'separator' },
      { label: 'Open EchoClip', click: showWindow },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
}

// ---------------------------------------------------------------- hotkeys

function registerAllHotkeys() {
  globalShortcut.unregisterAll();
  hotkeysBound = {};
  const s = settings.get();

  const bind = (id, accelerator, action) => {
    hotkeysBound[id] = false;
    if (!accelerator) return;
    try {
      hotkeysBound[id] = globalShortcut.register(accelerator, action);
    } catch {
      hotkeysBound[id] = false;
    }
  };

  bind('hotkey', s.hotkey, () => triggerClip({}));
  for (const extra of EXTRA_HOTKEYS) {
    bind(extra.key, s[extra.key], () => {
      if (extra.trim) triggerClip({ openTrim: true });
      else triggerClip({ seconds: extra.seconds });
    });
  }
  return hotkeysBound.hotkey;
}

function applyLoginItem() {
  // Registering the dev-mode electron.exe as a startup item would be wrong.
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: settings.get().launchAtLogin, args: ['--hidden'] });
}

// ---------------------------------------------------------------- ipc

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function cleanPeaks(peaks) {
  if (!Array.isArray(peaks)) return [];
  return peaks.slice(0, 600).map((p) => {
    const n = Number(p);
    return Number.isFinite(n) ? Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000 : 0;
  });
}

function registerIpc() {
  ipcMain.handle('app:state', () => ({
    settings: settings.get(),
    ...hotkeyStatus(),
    formats: encoder.FORMAT_LIST,
    bitrates: encoder.BITRATES,
    bufferOptions: BUFFER_MINUTES,
    extraHotkeys: EXTRA_HOTKEYS,
    captionModels: Object.entries(CAPTION_MODELS).map(([id, m]) => ({ id, label: m.label, megabytes: m.megabytes })),
    captionLanguages: CAPTION_LANGUAGES,
    isPackaged: app.isPackaged,
    version: app.getVersion(),
  }));

  ipcMain.on('app:notify', (_event, { title, body }) => {
    // The in-app toast is enough when the user is already looking at the window.
    if (win && win.isVisible() && win.isFocused()) return;
    notify(String(title), String(body));
  });

  ipcMain.handle('settings:update', (_event, patch) => {
    const before = settings.get();
    let next = settings.update(patch);
    let error = null;

    const hotkeyKeys = ['hotkey', ...EXTRA_HOTKEYS.map((h) => h.key)];
    const hotkeysChanged = hotkeyKeys.some((key) => next[key] !== before[key]);
    if (hotkeysChanged) {
      registerAllHotkeys();
      if (next.hotkey && !hotkeysBound.hotkey) {
        error = `Couldn't register ${next.hotkey}. Another app may already be using it.`;
        next = settings.update({ hotkey: before.hotkey });
        registerAllHotkeys();
      }
    }
    if (next.launchAtLogin !== before.launchAtLogin) applyLoginItem();
    if (next.showOverlay !== before.showOverlay) {
      overlay.setVisible(next.showOverlay);
      if (next.showOverlay && !next.overlayHintShown) {
        settings.update({ overlayHintShown: true });
        next = settings.get();
        notify('Overlay is on', 'A small Clip button stays on top of other windows. Right-click the tray icon to hide it.');
      }
    }

    refreshTray();
    broadcastSettings();
    return { settings: next, ...hotkeyStatus(), error };
  });

  ipcMain.handle('settings:choose-dir', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose where clips are saved',
      defaultPath: settings.get().clipsDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    settings.update({ clipsDir: result.filePaths[0] });
    broadcastSettings();
    return result.filePaths[0];
  });

  // While the user is recording a new shortcut, the current ones must not fire.
  ipcMain.handle('hotkey:suspend', (_event, suspended) => {
    if (suspended) {
      globalShortcut.unregisterAll();
      hotkeysBound = {};
    } else {
      registerAllHotkeys();
      refreshTray();
      broadcastSettings();
    }
  });

  // A clip is streamed from the renderer in chunks: begin -> chunk... -> end.
  ipcMain.handle('clip:begin', (_event, { sampleRate, channels }) => {
    const s = settings.get();
    const fmt = encoder.FORMATS[s.format];
    const { name, file } = library.newClipPath(s.clipsDir, fmt.ext);
    const id = crypto.randomUUID();
    encodes.set(id, {
      name,
      file,
      format: s.format,
      bitrate: fmt.lossy ? s.bitrate : null,
      sampleRate,
      encoder: encoder.encodeFromPcm({
        outPath: file,
        format: s.format,
        bitrate: s.bitrate,
        sampleRate,
        channels,
      }),
    });
    return { id };
  });

  ipcMain.handle('clip:chunk', async (_event, id, bytes) => {
    const job = encodes.get(id);
    if (!job) throw new Error('This clip is no longer being saved');
    await job.encoder.write(toBuffer(bytes));
  });

  ipcMain.handle('clip:end', async (_event, id, meta) => {
    const job = encodes.get(id);
    if (!job) throw new Error('This clip is no longer being saved');
    encodes.delete(id);
    try {
      await job.encoder.finish();
    } catch (err) {
      fs.rmSync(job.file, { force: true });
      throw err;
    }
    return library.add({
      id,
      name: job.name,
      file: job.file,
      format: job.format,
      bitrate: job.bitrate,
      sampleRate: job.sampleRate,
      duration: Number(meta && meta.duration) || 0,
      size: fs.statSync(job.file).size,
      createdAt: Date.now(),
      peaks: cleanPeaks(meta && meta.peaks),
    });
  });

  ipcMain.handle('clip:abort', (_event, id) => {
    const job = encodes.get(id);
    if (!job) return;
    encodes.delete(id);
    job.encoder.abort();
    fs.rmSync(job.file, { force: true });
  });

  ipcMain.handle('library:list', () => library.list());

  ipcMain.handle('library:rename', (_event, id, name) => library.rename(id, name));

  ipcMain.handle('library:pin', (_event, id, pinned) => library.setPinned(id, pinned));

  ipcMain.handle('library:delete', async (_event, id) => {
    const clip = library.get(id);
    transcriber.cancel(id);
    if (fs.existsSync(clip.file)) await shell.trashItem(clip.file);
    library.remove(id);
  });

  ipcMain.handle('library:export', async (_event, id, format, bitrate) => {
    const clip = library.get(id);
    const fmt = encoder.FORMATS[format];
    if (!fmt) throw new Error('Unknown export format');
    if (!fs.existsSync(clip.file)) throw new Error('The clip file is missing');
    const kbps = encoder.BITRATES.includes(bitrate) ? bitrate : settings.get().bitrate;

    const result = await dialog.showSaveDialog(win, {
      title: 'Export clip',
      defaultPath: path.join(settings.get().exportDir, `${clip.name}.${fmt.ext}`),
      filters: [{ name: `${fmt.label} audio`, extensions: [fmt.ext] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };

    let target = result.filePath;
    if (path.extname(target).toLowerCase() !== `.${fmt.ext}`) target += `.${fmt.ext}`;
    if (path.resolve(target).toLowerCase() === path.resolve(clip.file).toLowerCase()) {
      throw new Error('Choose a different name or folder so the original clip is not overwritten');
    }

    const sameEncoding = format === clip.format && (!fmt.lossy || kbps === clip.bitrate);
    if (sameEncoding) fs.copyFileSync(clip.file, target);
    else await encoder.convert(clip.file, target, format, kbps);

    settings.update({ exportDir: path.dirname(target) });
    return { canceled: false, filePath: target };
  });

  // Cuts a clip down to [start, end]. mode 'copy' saves a new clip beside the
  // original; mode 'replace' swaps the original out (it goes to the Recycle Bin).
  ipcMain.handle('library:trim', async (_event, id, rawStart, rawEnd, mode) => {
    const clip = library.get(id);
    if (!fs.existsSync(clip.file)) throw new Error('The clip file is missing');
    const start = Math.max(0, Number(rawStart));
    const end = Math.min(clip.duration, Number(rawEnd));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < MIN_TRIM_SECONDS) {
      throw new Error('Choose a longer section to keep');
    }

    const dir = path.dirname(clip.file);
    const ext = path.extname(clip.file).slice(1);

    if (mode === 'replace') {
      // Captions being written right now would describe the audio that is about to go.
      transcriber.cancel(id);
      const temp = path.join(dir, `~trim-${clip.id}.${ext}`);
      let info;
      try {
        await encoder.trim(clip.file, temp, clip.format, clip.bitrate, start, end);
        info = await encoder.analyze(temp, PEAK_COUNT);
        await shell.trashItem(clip.file);
        fs.renameSync(temp, clip.file);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
      // The old captions no longer line up with the audio.
      return library.update(id, {
        duration: info.duration,
        peaks: info.peaks,
        size: fs.statSync(clip.file).size,
        captions: null,
      });
    }

    const { name, file } = library.uniquePath(dir, `${clip.name} (trimmed)`, ext);
    try {
      await encoder.trim(clip.file, file, clip.format, clip.bitrate, start, end);
      const info = await encoder.analyze(file, PEAK_COUNT);
      return library.add({
        id: crypto.randomUUID(),
        name,
        file,
        format: clip.format,
        bitrate: clip.bitrate,
        sampleRate: clip.sampleRate,
        duration: info.duration,
        size: fs.statSync(file).size,
        createdAt: Date.now(),
        peaks: info.peaks,
      });
    } catch (err) {
      fs.rmSync(file, { force: true });
      throw err;
    }
  });

  ipcMain.handle('captions:transcribe', async (_event, id) => {
    if (!fs.existsSync(library.get(id).file)) throw new Error('The clip file is missing');
    const s = settings.get();
    const result = await transcriber.transcribe(id, () => ({
      file: library.get(id).file,
      modelId: CAPTION_MODELS[s.captionModel].repo,
      language: s.captionLanguage,
    }));
    let clip = library.update(id, {
      captions: {
        model: s.captionModel,
        language: result.language,
        createdAt: Date.now(),
        segments: result.segments,
      },
    });

    // Offer a readable name from the first caption line when the clip still
    // has the default timestamp name.
    if (s.autoNameFromCaptions && /^Clip \d{4}-\d{2}-\d{2}/.test(clip.name) && result.segments.length) {
      const suggested = sanitizeName(result.segments[0].text).slice(0, 80);
      if (suggested) {
        try {
          clip = library.rename(id, suggested);
          clip = { ...clip, renamedFromCaptions: true };
        } catch {
          // Name taken or invalid — leave the original and still return captions.
        }
      }
    }
    return clip;
  });

  ipcMain.handle('captions:cancel', (_event, id) => {
    transcriber.cancel(id);
  });

  ipcMain.handle('captions:export', async (_event, id) => {
    const clip = library.get(id);
    const segments = clip.captions ? clip.captions.segments : [];
    if (segments.length === 0) throw new Error('This clip has no captions yet');

    const result = await dialog.showSaveDialog(win, {
      title: 'Export captions',
      defaultPath: path.join(settings.get().exportDir, `${clip.name}.srt`),
      filters: [
        { name: 'SubRip captions', extensions: ['srt'] },
        { name: 'WebVTT captions', extensions: ['vtt'] },
        { name: 'Plain text', extensions: ['txt'] },
      ],
    });
    if (result.canceled || !result.filePath) return { canceled: true };

    let target = result.filePath;
    let kind = path.extname(target).toLowerCase().slice(1);
    if (!['srt', 'vtt', 'txt'].includes(kind)) {
      kind = 'srt';
      target += '.srt';
    }
    fs.writeFileSync(target, formatCaptions(segments, kind), 'utf8');
    settings.update({ exportDir: path.dirname(target) });
    return { canceled: false, filePath: target };
  });

  ipcMain.handle('app:copy-text', (_event, text) => {
    clipboard.writeText(String(text));
  });

  // Per-app capture: the renderer asks us to start/stop helpers and feeds their
  // PCM into the ring buffer. Listing is on demand when the sources menu opens.
  ipcMain.handle('apps:list', () => listApps());

  ipcMain.handle('apps:apply', (_event, { listening, apps, sampleRate, systemExclude }) => {
    appsCapture.apply({
      listening: Boolean(listening),
      apps: Array.isArray(apps) ? apps : [],
      sampleRate: Number(sampleRate) || 48000,
      systemExclude: Boolean(systemExclude),
    });
    return appsCapture.statuses();
  });

  ipcMain.handle('apps:statuses', () => appsCapture.statuses());

  ipcMain.on('overlay:action', (_event, type) => {
    if (overlay) overlay.handleMessage(type);
    if (type === 'close') {
      settings.update({ showOverlay: false });
      refreshTray();
      broadcastSettings();
    }
  });

  ipcMain.handle('overlay:set-visible', (_event, visible) => {
    settings.update({ showOverlay: Boolean(visible) });
    overlay.setVisible(Boolean(visible));
    refreshTray();
    broadcastSettings();
    return settings.get().showOverlay;
  });

  ipcMain.on('overlay:sync', (_event, state) => {
    if (overlay) overlay.update(state || {});
  });

  ipcMain.handle('updates:check', async () => {
    if (!settings.get().checkForUpdates) return { updateAvailable: false, disabled: true };
    const result = await checkForUpdate(app.getVersion());
    if (result.updateAvailable && result.version === settings.get().updateDismissed) {
      return { ...result, dismissed: true };
    }
    return result;
  });

  ipcMain.handle('updates:dismiss', (_event, version) => {
    settings.update({ updateDismissed: String(version || '') });
    broadcastSettings();
  });

  ipcMain.handle('updates:open', async (_event, url) => {
    if (typeof url === 'string' && /^https:\/\/github\.com\//i.test(url)) await shell.openExternal(url);
  });

  ipcMain.handle('library:reveal', (_event, id) => {
    shell.showItemInFolder(library.get(id).file);
  });

  ipcMain.handle('library:reveal-path', (_event, filePath) => {
    if (typeof filePath === 'string' && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
  });

  ipcMain.handle('library:open-folder', async () => {
    const dir = settings.get().clipsDir;
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });
}

// ---------------------------------------------------------------- lifecycle

app.on('before-quit', () => {
  quitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (overlay) overlay.destroy();
  if (transcriber) transcriber.stopWorker();
  if (appsCapture) appsCapture.stopAll();
});

app.on('window-all-closed', () => {
  app.quit();
});
