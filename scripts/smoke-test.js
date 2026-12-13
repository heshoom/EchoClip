'use strict';

// End-to-end check, run with `npm run smoke`.
//
// Boots the real app against a throwaway profile, then drives the UI: clips
// live system audio in every format, plays, renames, exports, trims, captions
// and deletes clips, switches audio sources, and pauses listening. Files are
// verified with ffmpeg. Save dialogs, the clipboard and the Recycle Bin are
// stubbed so nothing outside the temp folder is touched.
//
// It plays a quiet test tone for a few seconds so there is something to record.
// Captions are tested on a spoken sample made with the Windows speech
// synthesizer (written straight to a file, never played aloud). The speech
// model is reused from the installed app's profile if it is there; otherwise
// it is downloaded into the temp folder (about 76 MB).

const { app, BrowserWindow, dialog, shell, clipboard } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const encoder = require('../src/main/encoder');

/** Resolves a command on PATH, following WinGet shim links to the real exe. */
function resolveCommand(name) {
  if (process.env[`${name.toUpperCase()}_PATH`]) return process.env[`${name.toUpperCase()}_PATH`];
  const probe = spawnSync('where.exe', [name], { encoding: 'utf8' });
  const candidate = (probe.stdout || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
  if (!candidate) return name;
  try {
    // WinGet puts a tiny redirector on PATH; the real binary is the link target.
    const linked = fs.readlinkSync(candidate);
    if (linked && fs.existsSync(linked)) return linked;
  } catch {
    /* not a link */
  }
  return candidate;
}

const FFPLAY = resolveCommand('ffplay');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'echoclip-smoke-'));
const userData = path.join(root, 'profile');
const clipsDir = path.join(root, 'clips');
const exportsDir = path.join(root, 'exports');
const shotsDir = path.join(root, 'screenshots');
for (const dir of [userData, clipsDir, exportsDir, shotsDir]) fs.mkdirSync(dir, { recursive: true });

const installedModels = path.join(process.env.APPDATA || '', 'EchoClip', 'models');
if (fs.existsSync(installedModels)) process.env.ECHOCLIP_MODELS_DIR = installedModels;

const CLIP_SECONDS = 3;
const SAMPLE_ID = 'speech-sample';
const SAMPLE_TEXT =
  'The quick brown fox jumps over the lazy dog. Echo clip keeps the last few minutes of audio in memory. Press the shortcut to save a clip.';

/** Synthesizes a spoken WAV clip and returns its library entry, or null if Windows speech isn't available. */
function makeSpeechSample() {
  const raw = path.join(root, 'speech-raw.wav');
  const file = path.join(clipsDir, 'Speech sample.wav');
  spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${raw}'); $s.Speak('${SAMPLE_TEXT}'); $s.Dispose()`,
    ],
    { stdio: 'ignore' }
  );
  if (!fs.existsSync(raw)) return null;
  spawnSync(encoder.ffmpegPath(), ['-y', '-loglevel', 'error', '-i', raw, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', file]);
  if (!fs.existsSync(file)) return null;

  const mono = spawnSync(encoder.ffmpegPath(), ['-loglevel', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '8000', '-'], {
    maxBuffer: 64 * 1024 * 1024,
  }).stdout;
  const samples = new Int16Array(mono.buffer, mono.byteOffset, mono.length >> 1);
  const peaks = [];
  const per = samples.length / 300;
  for (let i = 0; i < 300; i++) {
    let peak = 0;
    for (let j = Math.floor(i * per); j < Math.floor((i + 1) * per); j++) peak = Math.max(peak, Math.abs(samples[j]));
    peaks.push(Math.round((peak / 32768) * 1000) / 1000);
  }
  return {
    id: SAMPLE_ID,
    name: 'Speech sample',
    file,
    format: 'wav',
    bitrate: null,
    sampleRate: 48000,
    duration: samples.length / 8000,
    size: fs.statSync(file).size,
    createdAt: Date.now() - 3600 * 1000,
    peaks,
  };
}

const sample = makeSpeechSample();
if (sample) fs.writeFileSync(path.join(userData, 'library.json'), JSON.stringify([sample]));
fs.writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({
    clipsDir,
    exportDir: exportsDir,
    clipSeconds: CLIP_SECONDS,
    trayHintShown: true,
    // Unusual on purpose, so it can't collide with a real EchoClip that is running.
    hotkey: 'Ctrl+Alt+Shift+F11',
  })
);
app.setPath('userData', userData);

let exportTarget = null;
dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportTarget });
const trashed = [];
shell.trashItem = async (file) => {
  trashed.push(file);
  fs.rmSync(file);
};
let copiedText = null;
clipboard.writeText = (text) => {
  copiedText = text;
};

require('../src/main/main.js');

const FORMATS = ['mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a'];
const CODECS = { mp3: 'mp3', wav: 'pcm_s16le', flac: 'flac', ogg: 'vorbis', opus: 'opus', m4a: 'aac' };
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function waitFor(what, probe, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}

/** Reads duration, codec and peak level of an audio file using ffmpeg. */
function inspect(file) {
  const out = spawnSync(
    encoder.ffmpegPath(),
    ['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8' }
  ).stderr;
  const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(out);
  const codec = /Audio: (\w+)/.exec(out);
  const peak = /max_volume: (-?[\d.]+) dB/.exec(out);
  return {
    duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : NaN,
    codec: codec ? codec[1] : null,
    peakDb: peak ? Number(peak[1]) : -Infinity,
  };
}

async function run() {
  const win = await waitFor('the main window', () => BrowserWindow.getAllWindows()[0]);
  const wc = win.webContents;
  const pageErrors = [];
  wc.on('console-message', (event) => {
    if (event.level === 'error' || event.level === 'warning') pageErrors.push(event.message);
  });
  const js = (code) => wc.executeJavaScript(code, true);
  const shot = async (name, { keepToasts = false } = {}) => {
    if (!keepToasts) await js(`document.querySelector('#toasts').replaceChildren()`);
    await sleep(450); // let transitions settle
    fs.writeFileSync(path.join(shotsDir, `${name}.png`), (await wc.capturePage()).toPNG());
  };
  const stateIs = (mode) => js(`document.querySelector('#status').dataset.state === '${mode}'`);
  const rowCount = () => js(`document.querySelectorAll('.clip').length`);
  const everything = () => JSON.parse(fs.readFileSync(path.join(userData, 'library.json'), 'utf8'));
  // The clips recorded during this run, without the spoken sample and anything trimmed from it.
  const library = () => everything().filter((c) => !c.name.startsWith('Speech sample'));
  const entry = (id) => everything().find((c) => c.id === id);
  const settingsNow = async () => (await js(`window.echo.getState()`)).settings;
  const pressKey = (selector, key, shiftKey = false) =>
    js(`document.querySelector('${selector}').dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', shiftKey: ${shiftKey}, bubbles: true })); 0`);

  await waitFor('page load', () => !wc.isLoading());
  await js(`
    window.rowByFormat = (f) => [...document.querySelectorAll('.clip')].find((r) => r.querySelector('.badge').textContent === f);
    window.rowById = (id) => document.querySelector('.clip[data-id="' + id + '"]');
    window.sourceRows = () => [...document.querySelectorAll('#sources-popover .source')];
    window.rowsOf = (kind) => sourceRows().filter((r) => r.dataset.kind === kind);
    0`);

  // --- capture starts by itself
  await waitFor('capture to go live', () => stateIs('live'));
  check('system audio capture starts on launch', true, await js(`document.querySelector('#status-detail').textContent`));
  check('global shortcut registered', (await js(`window.echo.getState()`)).hotkeyRegistered);
  await shot('1-start');

  // --- clip in every format
  const tone = spawn(
    'ffplay',
    ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-volume', '5', '-f', 'lavfi', '-i', 'sine=frequency=523:duration=7'],
    { stdio: 'ignore' }
  );
  tone.on('error', () => console.log('note: ffplay not found, recording whatever is already playing'));
  await sleep(CLIP_SECONDS * 1000 + 800);

  for (const format of FORMATS) {
    const before = await rowCount();
    await js(`window.echo.updateSettings({ format: '${format}' })`);
    await waitFor(`${format} setting to apply`, () => js(`document.querySelector('#set-format').value === '${format}'`));
    await js(`document.querySelector('#btn-clip').click()`);
    await waitFor(`${format} clip to appear`, async () => (await rowCount()) === before + 1);
  }

  const clips = library();
  check('six clips saved to the library', clips.length === FORMATS.length, `${clips.length} entries`);
  for (const format of FORMATS) {
    const clip = clips.find((c) => c.format === format);
    const info = clip && fs.existsSync(clip.file) ? inspect(clip.file) : null;
    const ok =
      info &&
      path.extname(clip.file) === `.${format}` &&
      info.codec === CODECS[format] &&
      Math.abs(info.duration - CLIP_SECONDS) < 0.3 &&
      info.peakDb > -50 &&
      clip.peaks.length > 100;
    check(
      `clip as ${format.toUpperCase()}`,
      ok,
      info ? `${info.codec}, ${info.duration.toFixed(2)}s, peak ${info.peakDb} dB` : 'file missing'
    );
  }

  // --- playback
  await js(`rowByFormat('WAV').querySelector('.row-play').click()`);
  await waitFor('playback to advance', () => js(`(() => { const a = document.querySelector('#audio'); return !a.paused && a.currentTime > 0.4; })()`));
  const playing = await js(`(() => { const a = document.querySelector('#audio'); return { duration: a.duration, title: document.querySelector('#player-title').textContent }; })()`);
  check('clip plays back', Math.abs(playing.duration - CLIP_SECONDS) < 0.3, `${playing.title}, ${playing.duration.toFixed(2)}s`);

  await js(`(() => { const a = document.querySelector('#audio'); a.currentTime = 1.5; })()`);
  await sleep(300);
  await shot('2-library-playing', { keepToasts: true });
  await js(`document.querySelector('#player-toggle').click()`);
  check('pause works', await js(`document.querySelector('#audio').paused`));

  // --- rename the clip that is loaded in the player
  const wavBefore = clips.find((c) => c.format === 'wav');
  await js(`(() => {
    rowByFormat('WAV').querySelector('[data-action=rename]').click();
    const input = document.querySelector('.rename-input');
    input.value = 'Renamed: by smoke test?';
    input.dispatchEvent(new FocusEvent('blur'));
  })()`);
  const renamedFile = path.join(clipsDir, 'Renamed by smoke test.wav');
  await waitFor('renamed file', () => fs.existsSync(renamedFile));
  await sleep(300);
  check(
    'rename moves the file and strips illegal characters',
    !fs.existsSync(wavBefore.file) && (await js(`rowByFormat('WAV').querySelector('.clip-name').textContent`)) === 'Renamed by smoke test'
  );

  // --- export a lossless clip to every format through the export dialog
  for (const format of FORMATS) {
    exportTarget = path.join(exportsDir, `export.${format}`);
    const label = encoder.FORMATS[format].label;
    await js(`(() => {
      rowByFormat('WAV').querySelector('[data-action=export]').click();
      [...document.querySelectorAll('.format-option')].find((b) => b.querySelector('.format-label').textContent === '${label}').click();
    })()`);
    if (format === 'opus') await shot('3-export');
    await js(`document.querySelector('#export-confirm').click()`);
    await waitFor(`${format} export`, () => js(`document.querySelector('#export-modal').hidden`));
    const info = fs.existsSync(exportTarget) ? inspect(exportTarget) : null;
    check(
      `export WAV clip as ${format.toUpperCase()}`,
      info && info.codec === CODECS[format] && Math.abs(info.duration - CLIP_SECONDS) < 0.3 && info.peakDb > -50,
      info ? `${info.codec}, ${info.duration.toFixed(2)}s` : 'file missing'
    );
  }

  // --- delete
  const rowsBeforeDelete = await rowCount();
  await js(`rowByFormat('OGG').querySelector('[data-action=delete]').click()`);
  await waitFor('row removal', async () => (await rowCount()) === rowsBeforeDelete - 1);
  check('delete sends the file to the Recycle Bin and removes the row', trashed.length === 1 && library().length === FORMATS.length - 1);

  // --- pin / library search
  const pinTarget = library().find((c) => c.format === 'mp3');
  await js(`rowById('${pinTarget.id}').querySelector('[data-action=pin]').click()`);
  await waitFor('pin to stick', () => entry(pinTarget.id).pinned === true);
  check(
    'pinning puts a clip first in the library',
    entry(pinTarget.id).pinned && (await js(`document.querySelector('#clip-list .clip').dataset.id === '${pinTarget.id}'`))
  );
  await js(`document.querySelector('#filter-format').value = 'flac'; document.querySelector('#filter-format').dispatchEvent(new Event('change'))`);
  await waitFor('format filter', () => js(`document.querySelectorAll('#clip-list .clip').length === 1`));
  check('library can filter by format', await js(`document.querySelector('#clip-list .badge').textContent === 'FLAC'`));
  await js(`document.querySelector('#filter-format').value = 'all'; document.querySelector('#filter-format').dispatchEvent(new Event('change'))`);
  await waitFor('format filter cleared', async () => (await rowCount()) === everything().length);

  // --- settings drawer
  await js(`document.querySelector('#btn-settings').click()`);
  await shot('4-settings');
  const captionOptions = await js(`[document.querySelector('#set-caption-model').options.length, document.querySelector('#set-caption-language').options.length]`);
  check('caption settings offer models and languages', captionOptions[0] === 2 && captionOptions[1] >= 10, `${captionOptions[0]} models, ${captionOptions[1]} languages`);
  const featureSwitches = await js(`({
    exclude: document.querySelector('#set-exclude-own').getAttribute('aria-checked'),
    overlay: document.querySelector('#set-overlay').getAttribute('aria-checked'),
    autoName: document.querySelector('#set-auto-name').getAttribute('aria-checked'),
    updates: document.querySelector('#set-updates').getAttribute('aria-checked'),
    extras: document.querySelectorAll('#extra-hotkeys .row').length,
  })`);
  check(
    'new settings for exclude-self, overlay, auto-name, updates and extra hotkeys are present',
    featureSwitches.exclude === 'true' &&
      featureSwitches.overlay === 'false' &&
      featureSwitches.autoName === 'true' &&
      featureSwitches.updates === 'true' &&
      featureSwitches.extras === 4,
    JSON.stringify(featureSwitches)
  );
  const { compareVersions } = require('../src/main/updates');
  check('update checker compares versions', compareVersions('1.2.0', '1.1.0') > 0 && compareVersions('v1.0.0', '1.0.0') === 0);
  await js(`document.querySelector('#drawer-close').click()`);

  await testSources();
  if (sample) {
    await testCaptions();
    await testTrim();
  } else {
    check('spoken sample could be created for the caption and trim checks', false, 'Windows speech synthesis is unavailable');
  }

  // --- choosing what to record
  async function testSources() {
    await js(`
      window.sourceRows = () => [...document.querySelectorAll('#sources-popover .source')];
      window.rowsOf = (kind) => sourceRows().filter((r) => r.dataset.kind === kind);
      0`);
    await js(`document.querySelector('#sources-btn').click()`);
    await waitFor('the sources menu', () => js(`!document.querySelector('#sources-popover').hidden && sourceRows().length >= 1`));
    await sleep(700); // the device and app lists arrive a moment after the menu opens
    const sections = await js(`([...document.querySelectorAll('#sources-popover .popover-title')].map((t) => t.textContent))`);
    check(
      'sources menu has system audio, apps and input devices',
      sections[0] === 'Record from' && sections.includes('Apps & games') && sections.includes('Input devices'),
      sections.join(' | ')
    );
    check('system audio is switched on in the menu', await js(`rowsOf('system')[0].querySelector('.switch').getAttribute('aria-checked') === 'true'`));

    // Opening a Bluetooth headset's microphone drops the headset into call
    // quality, which would be rude to whoever is listening to it right now.
    const inputs = await js(`rowsOf('input').map((r) => r.querySelector('.row-title').textContent)`);
    const inputIndex = inputs.findIndex((n) => !/hands-free|bluetooth|headset|airpods|buds/i.test(n));
    if (inputIndex < 0) {
      console.log(`SKIP  recording from an input device  (${inputs.length ? 'only Bluetooth-style inputs found' : 'no input devices found'})`);
    } else {
      const name = inputs[inputIndex];
      await js(`rowsOf('input')[${inputIndex}].querySelector('.switch').click()`);
      await waitFor('the input to be saved', async () => (await settingsNow()).inputs.length === 1);
      await waitFor('the input to start', () => js(`Boolean(rowsOf('input')[${inputIndex}].querySelector('.source-level'))`));
      await sleep(1200);
      const detail = await js(`document.querySelector('#status-detail').textContent`);
      const warning = await js(`(rowsOf('input')[${inputIndex}].querySelector('.row-sub.is-warning') || {}).textContent || ''`);
      check('an input device can be added to the mix', (await stateIs('live')) && detail === `System audio + ${name}` && !warning, warning || detail);
      await shot('5-sources');

      await js(`(() => {
        const slider = rowsOf('input')[${inputIndex}].querySelector('input[type=range]');
        slider.value = '0.5';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor('the input level to be saved', async () => (await settingsNow()).inputs[0].gain === 0.5);
      check('each source has its own level', await js(`rowsOf('input')[${inputIndex}].querySelector('.value').textContent === '50%'`));

      await js(`rowsOf('system')[0].querySelector('.switch').click()`);
      await waitFor('system audio to switch off', async () => !(await settingsNow()).captureSystem);
      await sleep(600);
      check('recording from an input device alone works', (await stateIs('live')) && (await js(`document.querySelector('#status-detail').textContent`)) === name);

      await js(`rowsOf('input')[${inputIndex}].querySelector('.switch').click()`);
      await waitFor('the input to switch off', async () => (await settingsNow()).inputs.length === 0);
      await sleep(400);
      check('with nothing selected the app says so and disables clipping', (await stateIs('error')) && (await js(`document.querySelector('#btn-clip').disabled`)), await js(`document.querySelector('#status-label').textContent`));

      await js(`rowsOf('system')[0].querySelector('.switch').click()`);
      await waitFor('system audio to come back', () => stateIs('live'));
    }

    // Per-app capture: play a tone through ffplay and record only that process.
    const tone = path.join(root, 'app-tone.wav');
    spawnSync(encoder.ffmpegPath(), ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=10', '-ar', '48000', '-ac', '2', tone]);
    const player = spawn(FFPLAY, ['-nodisp', '-autoexit', '-loglevel', 'quiet', '-volume', '20', tone], { stdio: 'ignore' });
    let playerFailed = false;
    player.on('error', () => {
      playerFailed = true;
    });
    await sleep(1500);
    if (playerFailed || player.exitCode !== null) {
      console.log('SKIP  recording a specific app  (ffplay could not be started)');
    } else {
      // Re-open so the app list refreshes with ffplay in it.
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 0`);
      await sleep(200);
      await js(`document.querySelector('#sources-btn').click()`);
      await waitFor('the sources menu again', () => js(`!document.querySelector('#sources-popover').hidden`));
      await waitFor(
        'ffplay in the apps list',
        () =>
          js(`(() => {
            const rows = rowsOf('app');
            return rows.some((r) => {
              const title = r.querySelector('.row-title');
              return title && /ffplay/i.test(title.textContent);
            });
          })()`),
        10000
      );

      await js(`(() => {
        const row = rowsOf('app').find((r) => /ffplay/i.test(r.querySelector('.row-title').textContent));
        row.querySelector('.switch').click();
      })()`);
      await waitFor('the app to be saved', async () => (await settingsNow()).apps.some((a) => /ffplay\.exe/i.test(a.exe)));

      // Record the app alone, so a clip of it can't be system audio by accident.
      if ((await settingsNow()).captureSystem) {
        await js(`rowsOf('system')[0].querySelector('.switch').click()`);
        await waitFor('system audio off for the app test', async () => !(await settingsNow()).captureSystem);
      }
      await waitFor(
        'the app to be capturing',
        () =>
          js(`(() => {
            const row = rowsOf('app').find((r) => /ffplay/i.test(r.querySelector('.row-title').textContent));
            if (!row) return false;
            const note = (row.querySelector('.row-sub') || {}).textContent || '';
            return /recording/i.test(note);
          })()`),
        10000
      );
      await shot('5b-app-source');
      await sleep(CLIP_SECONDS * 1000 + 500);

      const beforeAppClip = await rowCount();
      await js(`window.echo.updateSettings({ format: 'wav', clipSeconds: ${CLIP_SECONDS} })`);
      await js(`document.querySelector('#btn-clip').click()`);
      await waitFor('an app-only clip', async () => (await rowCount()) === beforeAppClip + 1);
      const appClip = everything().sort((a, b) => b.createdAt - a.createdAt)[0];
      const appInfo = inspect(appClip.file);
      check(
        'a specific app can be recorded on its own',
        Math.abs(appInfo.duration - CLIP_SECONDS) < 0.3 && appInfo.peakDb > -40,
        `${appInfo.duration.toFixed(2)}s, peak ${appInfo.peakDb} dB`
      );

      await js(`(() => {
        const row = rowsOf('app').find((r) => /ffplay/i.test(r.querySelector('.row-title').textContent));
        if (row) row.querySelector('.switch').click();
      })()`);
      await waitFor('the app to switch off', async () => (await settingsNow()).apps.length === 0);
      await js(`rowsOf('system')[0].querySelector('.switch').click()`);
      await waitFor('system audio restored', () => stateIs('live'));
      try {
        player.kill();
      } catch {
        /* already gone */
      }
    }

    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 0`);
    check('Esc closes the sources menu', await js(`document.querySelector('#sources-popover').hidden`));
  }

  // --- captions
  async function testCaptions() {
    await js(`rowById('${SAMPLE_ID}').querySelector('[data-action=captions]').click()`);
    await waitFor('the captions panel', () => js(`document.querySelector('#captions-drawer').classList.contains('is-open') && Boolean(document.querySelector('#captions-create'))`));
    await shot('6-captions-empty');

    const started = Date.now();
    await js(`document.querySelector('#captions-create').click()`);
    await waitFor('progress to show', () => js(`Boolean(document.querySelector('.captions-stage'))`));
    await waitFor('captions', () => js(`Boolean(document.querySelector('#caption-list'))`), 300000);
    const captions = entry(SAMPLE_ID).captions;
    const text = captions.segments.map((s) => s.text).join(' ');
    const timesOk = captions.segments.every((s) => s.start >= 0 && s.end > s.start && s.end <= sample.duration + 0.5);
    check(
      'captions are created from speech',
      /quick brown fox/i.test(text) && /shortcut/i.test(text) && captions.language === 'en' && timesOk,
      `${((Date.now() - started) / 1000).toFixed(1)}s, ${captions.language}, ${captions.segments.length} lines: ${text}`
    );
    check('the clip row shows it has captions', await js(`rowById('${SAMPLE_ID}').querySelector('[data-action=captions]').classList.contains('has-captions')`));

    await js(`document.querySelector('#filter-captions').value = 'yes'; document.querySelector('#filter-captions').dispatchEvent(new Event('change'))`);
    await waitFor('captions filter', () => js(`[...document.querySelectorAll('#clip-list .clip')].every((row) => row.querySelector('[data-action=captions].has-captions'))`));
    await js(`document.querySelector('#library-search').value = 'quick brown'; document.querySelector('#library-search').dispatchEvent(new Event('input'))`);
    await waitFor('caption text search', () => js(`document.querySelectorAll('#clip-list .clip').length === 1 && rowById('${SAMPLE_ID}')`));
    check('library search finds caption text', true);
    await js(`document.querySelector('#library-search').value = ''; document.querySelector('#library-search').dispatchEvent(new Event('input'))`);
    await js(`document.querySelector('#filter-captions').value = 'all'; document.querySelector('#filter-captions').dispatchEvent(new Event('change'))`);

    // Clicking a line plays from there, and the caption follows playback.
    const last = captions.segments.length - 1;
    await js(`document.querySelectorAll('.caption-line')[${last}].click()`);
    await waitFor('the caption to show during playback', () => js(`!document.querySelector('#caption-overlay').hidden`));
    const during = await js(`({
      overlay: document.querySelector('#caption-overlay').textContent,
      time: document.querySelector('#audio').currentTime,
      active: [...document.querySelectorAll('.caption-line')].findIndex((l) => l.classList.contains('is-active')),
    })`);
    await js(`document.querySelector('#audio').pause()`);
    check(
      'clicking a caption plays from that line and shows it over the player',
      during.overlay === captions.segments[last].text && during.active === last && during.time >= captions.segments[last].start - 0.05,
      `"${during.overlay}" at ${during.time.toFixed(2)}s`
    );
    await shot('7-captions');

    await js(`document.querySelector('#player-cc').click()`);
    await waitFor('captions to hide', () => js(`document.querySelector('#caption-overlay').hidden`));
    await js(`document.querySelector('#player-cc').click()`);
    await waitFor('captions to show again', () => js(`!document.querySelector('#caption-overlay').hidden`));
    check('the CC button turns the playback caption off and on', (await settingsNow()).showCaptions === true);

    const exported = {};
    for (const kind of ['srt', 'vtt', 'txt']) {
      exportTarget = path.join(exportsDir, `captions.${kind}`);
      await js(`document.querySelector('#captions-export').click()`);
      await waitFor(`${kind} caption export`, () => fs.existsSync(exportTarget));
      exported[kind] = fs.readFileSync(exportTarget, 'utf8');
    }
    check(
      'captions export as SRT, WebVTT and plain text',
      /^1\r?\n00:00:\d\d,\d{3} --> 00:00:\d\d,\d{3}\r?\n.*fox/i.test(exported.srt) &&
        /^WEBVTT\r?\n\r?\n00:00:\d\d\.\d{3} --> 00:00:\d\d\.\d{3}/.test(exported.vtt) &&
        /fox/i.test(exported.txt) &&
        !/-->/.test(exported.txt),
      exported.srt.split(/\r?\n/).slice(0, 3).join(' / ')
    );

    await js(`[...document.querySelectorAll('.captions-actions button')].find((b) => b.textContent === 'Copy text').click()`);
    await waitFor('the copied text', () => copiedText !== null);
    check('captions can be copied as text', /quick brown fox/i.test(copiedText));

    await js(`document.querySelector('#captions-close').click()`);
    check('the captions panel closes', await js(`!document.querySelector('#captions-drawer').classList.contains('is-open')`));
  }

  // --- trimming
  async function testTrim() {
    const lengthText = () => js(`document.querySelector('#trim-length').textContent`);
    const openTrim = async (id) => {
      await js(`rowById('${id}').querySelector('[data-action=trim]').click()`);
      await waitFor('the trim dialog', () => js(`!document.querySelector('#trim-modal').hidden`));
    };

    // Save the middle of the sample as a new clip: 2s off the front, 1s off the end.
    await openTrim(SAMPLE_ID);
    check('trim starts with the whole clip selected and nothing to save', await js(`document.querySelector('#trim-copy').disabled && document.querySelector('#trim-replace').disabled`));
    await pressKey('#trim-start', 'ArrowRight', true);
    await pressKey('#trim-start', 'ArrowRight', true);
    await pressKey('#trim-end', 'ArrowLeft', true);
    const wanted = sample.duration - 3;

    await js(`document.querySelector('#trim-play').click()`);
    await waitFor('the trim preview to play', () => js(`!document.querySelector('#trim-playhead').hidden && parseFloat(document.querySelector('#trim-playhead').style.left) > ${(2.3 / sample.duration) * 100}`));
    await shot('8-trim');
    await js(`document.querySelector('#trim-play').click()`);
    check('the selection can be previewed', await js(`document.querySelector('#trim-playhead').hidden`), `new length shown as ${await lengthText()}`);

    const rowsBefore = await rowCount();
    await js(`document.querySelector('#trim-copy').click()`);
    await waitFor('the trimmed copy', async () => (await rowCount()) === rowsBefore + 1);
    const copy = everything().find((c) => c.name === 'Speech sample (trimmed)');
    const copyInfo = copy && fs.existsSync(copy.file) ? inspect(copy.file) : null;
    check(
      'trim saves the selection as a new clip',
      copyInfo &&
        Math.abs(copyInfo.duration - wanted) < 0.15 &&
        Math.abs(copy.duration - wanted) < 0.15 &&
        copy.peaks.length === 300 &&
        !copy.captions &&
        Math.abs(inspect(sample.file).duration - sample.duration) < 0.05,
      copyInfo ? `${sample.duration.toFixed(2)}s -> ${copyInfo.duration.toFixed(2)}s, original untouched` : 'file missing'
    );

    // Trim the original in place. It is loaded in the player and has captions.
    const trashedBefore = trashed.length;
    await openTrim(SAMPLE_ID);
    await pressKey('#trim-start', 'ArrowRight', true);
    await pressKey('#trim-end', 'End');
    await js(`document.querySelector('#trim-replace').click()`);
    await waitFor('the trim dialog to close', () => js(`document.querySelector('#trim-modal').hidden`));
    const replaced = entry(SAMPLE_ID);
    const replacedInfo = inspect(sample.file);
    check(
      'trim can replace the original, which goes to the Recycle Bin',
      Math.abs(replacedInfo.duration - (sample.duration - 1)) < 0.15 &&
        Math.abs(replaced.duration - (sample.duration - 1)) < 0.15 &&
        trashed.length === trashedBefore + 1 &&
        trashed[trashed.length - 1] === sample.file &&
        !fs.readdirSync(clipsDir).some((f) => f.startsWith('~trim')),
      `${sample.duration.toFixed(2)}s -> ${replacedInfo.duration.toFixed(2)}s`
    );
    check(
      'replacing a clip clears its out-of-date captions',
      !replaced.captions && !(await js(`rowById('${SAMPLE_ID}').querySelector('[data-action=captions]').classList.contains('has-captions')`))
    );

    await js(`rowById('${SAMPLE_ID}').querySelector('.row-play').click()`);
    await waitFor('the trimmed clip to play', () => js(`(() => { const a = document.querySelector('#audio'); return !a.paused && a.currentTime > 0.3; })()`));
    check('the trimmed clip plays', Math.abs((await js(`document.querySelector('#audio').duration`)) - (sample.duration - 1)) < 0.15);
    await js(`document.querySelector('#audio').pause()`);
  }

  // --- pause / resume
  await js(`document.querySelector('#listen-switch').click()`);
  await waitFor('paused state', () => stateIs('paused'));
  check('pausing disables clipping', await js(`document.querySelector('#btn-clip').disabled`));
  await shot('9-paused');
  await js(`document.querySelector('#listen-switch').click()`);
  await waitFor('live state after resume', () => stateIs('live'));

  // --- asking for more than is buffered saves what exists
  await js(`window.echo.updateSettings({ clipSeconds: 60, format: 'mp3' })`);
  await sleep(1500);
  const before = await rowCount();
  await js(`document.querySelector('#btn-clip').click()`);
  await waitFor('short clip', async () => (await rowCount()) === before + 1);
  const newest = library().sort((a, b) => b.createdAt - a.createdAt)[0];
  check('pause clears the buffer; a longer request saves only what exists', newest.duration > 0.5 && newest.duration < 6, `${newest.duration.toFixed(2)}s of 60s requested`);

  const names = library().map((c) => c.name);
  check('clip names are unique', new Set(names).size === names.length);

  // --- closed to the tray, the global shortcut still clips
  win.close();
  await sleep(400);
  check('closing the window hides it to the tray', !win.isDestroyed() && !win.isVisible());

  await js(`window.echo.updateSettings({ clipSeconds: ${CLIP_SECONDS} })`);
  await sleep(CLIP_SECONDS * 1000);
  const countBefore = library().length;
  await new Promise((resolve) => {
    // A real key press from outside the app, as Windows would deliver it.
    spawn(
      'powershell',
      ['-NoProfile', '-Command', "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^%+{F11}')"],
      { stdio: 'ignore' }
    ).on('close', resolve);
  });
  await waitFor('a clip from the shortcut', () => library().length === countBefore + 1);
  const fromHotkey = library().sort((a, b) => b.createdAt - a.createdAt)[0];
  const hotkeyInfo = inspect(fromHotkey.file);
  check(
    'global shortcut saves a clip while the window is hidden',
    Math.abs(hotkeyInfo.duration - CLIP_SECONDS) < 0.3,
    `${hotkeyInfo.codec}, ${hotkeyInfo.duration.toFixed(2)}s, peak ${hotkeyInfo.peakDb} dB`
  );

  check('no errors or warnings in the page console', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 400));
}

app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    check('smoke test ran to completion', false, err.stack || String(err));
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  console.log(`Artifacts: ${root}`);
  app.exit(failed ? 1 : 0);
});
