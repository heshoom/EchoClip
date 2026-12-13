'use strict';

const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { FORMATS, BITRATES } = require('./encoder');
const { CAPTION_MODELS, CAPTION_LANGUAGES } = require('./captions');

/** How much audio can be kept in memory, in minutes. */
const BUFFER_MINUTES = [1, 2, 5, 10, 15];

const BOOLEAN_KEYS = [
  'captureSystem',
  'listening',
  'closeToTray',
  'launchAtLogin',
  'trayHintShown',
  'showCaptions',
];

const MAX_INPUTS = 16;
const MAX_APPS = 8;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function defaults() {
  return {
    clipSeconds: 30,
    bufferMinutes: 5,
    format: 'mp3',
    bitrate: 192,
    clipsDir: path.join(app.getPath('music'), 'EchoClip'),
    exportDir: app.getPath('downloads'),
    hotkey: 'Ctrl+Shift+F8',
    captureSystem: true,
    systemGain: 1,
    // Input devices (microphones, line-in, virtual cables...) mixed into the
    // recording: [{ id, label, gain }]. The label is kept so a device can
    // still be shown by name while it is unplugged.
    inputs: [],
    // Specific apps and games to record: [{ exe, name, gain }]. Windows can
    // capture just that program's audio, even while other things are playing.
    apps: [],
    listening: true,
    closeToTray: true,
    launchAtLogin: false,
    trayHintShown: false,
    volume: 0.9,
    captionModel: 'base',
    captionLanguage: 'auto',
    showCaptions: true,
  };
}

function sanitizeInputs(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const inputs = [];
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    inputs.push({
      id: item.id,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.slice(0, 200) : 'Input device',
      gain: Number.isFinite(item.gain) ? clamp(item.gain, 0, 1.5) : 1,
    });
    if (inputs.length === MAX_INPUTS) break;
  }
  return inputs;
}

function sanitizeApps(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const apps = [];
  for (const item of value) {
    if (!item || typeof item.exe !== 'string') continue;
    // Only the file name is kept: "C:\\Games\\game.exe" and "game.exe" are the same app.
    const exe = path.basename(item.exe).slice(0, 200);
    if (!exe || !/\.exe$/i.test(exe) || seen.has(exe.toLowerCase())) continue;
    seen.add(exe.toLowerCase());
    apps.push({
      exe,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.slice(0, 200) : path.parse(exe).name,
      gain: Number.isFinite(item.gain) ? clamp(item.gain, 0, 1.5) : 1,
    });
    if (apps.length === MAX_APPS) break;
  }
  return apps;
}

/** Returns a complete, valid settings object, ignoring anything malformed in `input`. */
function sanitize(input) {
  const out = defaults();
  const s = input && typeof input === 'object' ? input : {};

  if (BUFFER_MINUTES.includes(s.bufferMinutes)) out.bufferMinutes = s.bufferMinutes;
  if (Number.isFinite(s.clipSeconds)) out.clipSeconds = Math.round(s.clipSeconds);
  out.clipSeconds = clamp(out.clipSeconds, 1, out.bufferMinutes * 60);

  if (FORMATS[s.format]) out.format = s.format;
  if (BITRATES.includes(s.bitrate)) out.bitrate = s.bitrate;

  for (const key of ['clipsDir', 'exportDir', 'hotkey']) {
    if (typeof s[key] === 'string' && s[key].trim()) out[key] = s[key];
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof s[key] === 'boolean') out[key] = s[key];
  }
  if (Number.isFinite(s.systemGain)) out.systemGain = clamp(s.systemGain, 0, 1.5);
  if (Number.isFinite(s.volume)) out.volume = clamp(s.volume, 0, 1);
  out.inputs = sanitizeInputs(s.inputs);
  out.apps = sanitizeApps(s.apps);

  if (CAPTION_MODELS[s.captionModel]) out.captionModel = s.captionModel;
  if (CAPTION_LANGUAGES.some((l) => l.id === s.captionLanguage)) out.captionLanguage = s.captionLanguage;
  return out;
}

class Settings {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'settings.json');
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      stored = null;
    }
    this.data = sanitize(stored);
  }

  get() {
    return { ...this.data };
  }

  update(patch) {
    this.data = sanitize({ ...this.data, ...patch });
    this.save();
    return this.get();
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Settings, BUFFER_MINUTES };
