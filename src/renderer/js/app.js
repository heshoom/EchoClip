import { CaptureEngine } from './capture.js';
import { icons } from './icons.js';
import { LiveMeter, drawWaveform } from './waveform.js';
import { initSources, cleanLabel } from './sources.js';
import { initTrim } from './trim.js';
import { initCaptions, hasCaptions } from './captions.js';
import {
  $,
  el,
  fmtTime,
  fmtLength,
  fmtBytes,
  fmtDate,
  computePeaks,
  debounce,
  errorMessage,
} from './util.js';

const echo = window.echo;
const engine = new CaptureEngine();
const audio = $('#audio');
const meter = new LiveMeter($('#live-canvas'));

const LENGTH_PRESETS = [15, 30, 60, 120, 300];
const PEAK_COUNT = 300;
const CHUNK_BYTES = 4 * 1024 * 1024;
const ROW_WAVE = { width: 150, height: 30 };

const state = {
  settings: null,
  meta: null,
  hotkeyRegistered: false,
  clips: [],
  engineReady: false,
  engineError: null,
  saving: false,
  currentId: null,
  renamingId: null,
  exportId: null,
  exportFormat: 'mp3',
  capturingHotkey: false,
};

// Feature modules, created in boot() once settings have loaded.
let sources = null;
let trim = null;
let captions = null;

// ------------------------------------------------------------------ toasts

function toast(message, { kind = 'ok', action = null } = {}) {
  const node = el(
    'div',
    { class: `toast toast-${kind}` },
    el('span', { class: 'toast-icon', html: kind === 'error' ? icons.alert : icons.check }),
    el('span', { class: 'toast-text', text: message })
  );
  if (action) {
    node.append(
      el('button', {
        class: 'text-btn',
        text: action.label,
        onclick: () => {
          action.run();
          node.remove();
        },
      })
    );
  }
  const stack = $('#toasts');
  stack.append(node);
  while (stack.children.length > 3) stack.firstElementChild.remove();
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 250);
  }, kind === 'error' || action ? 6500 : 3500);
}

// ---------------------------------------------------------------- settings

/** The part of the settings the capture engine cares about. */
function captureConfig(s) {
  return {
    listening: s.listening,
    captureSystem: s.captureSystem,
    systemGain: s.systemGain,
    inputs: s.inputs.map(({ id, gain }) => ({ id, gain })),
    apps: s.apps.map(({ exe, gain }) => ({ exe, gain })),
  };
}

/** Takes a fresh settings object from the main process and makes the app match it. */
function applySettings(next, hotkeyRegistered) {
  const prev = state.settings;
  state.settings = next;
  state.hotkeyRegistered = hotkeyRegistered;

  if (state.engineReady) {
    if (prev.bufferMinutes !== next.bufferMinutes) engine.resize(next.bufferMinutes * 60);
    if (JSON.stringify(captureConfig(prev)) !== JSON.stringify(captureConfig(next))) {
      engine.apply(captureConfig(next));
    }
  }
  if (document.activeElement !== $('#volume')) setVolume(next.volume);

  renderStatus();
  renderLength();
  renderSettings();
  renderEmptyText();
  renderCaptionToggle();
  sources.render();
  captions.refresh();
  captions.tick();
}

async function updateSettings(patch) {
  try {
    const result = await echo.updateSettings(patch);
    if (result.error) toast(result.error, { kind: 'error' });
    applySettings(result.settings, result.hotkeyRegistered);
  } catch (err) {
    toast(errorMessage(err), { kind: 'error' });
  }
}

// ------------------------------------------------------------------ status

/**
 * "System audio + Spotify", "2 apps + Microphone", etc. Apps and inputs are
 * named when there is only one of that kind, otherwise counted.
 */
function summarizeSources(s) {
  const parts = [];
  if (s.captureSystem) parts.push('System audio');
  if (s.apps.length === 1) parts.push(s.apps[0].name);
  else if (s.apps.length > 1) parts.push(`${s.apps.length} apps`);
  if (s.inputs.length === 1) parts.push(cleanLabel(s.inputs[0].label));
  else if (s.inputs.length > 1) parts.push(`${s.inputs.length} inputs`);
  return parts.join(' + ');
}

function renderStatus() {
  const s = state.settings;
  const nothingChosen = !s.captureSystem && s.inputs.length === 0 && s.apps.length === 0;
  let mode = 'live';
  let label = 'Listening';
  let problem = null;
  let canRetry = true;

  if (state.engineError) {
    mode = 'error';
    label = 'Not recording';
    problem = state.engineError;
  } else if (!state.engineReady) {
    mode = 'starting';
    label = 'Starting';
  } else if (!s.listening) {
    mode = 'paused';
    label = 'Paused';
  } else if (nothingChosen) {
    mode = 'error';
    label = 'Nothing to record';
    problem = 'Choose system audio, an app or an input device from the sources menu above.';
    canRetry = false;
  } else {
    let liveCount = 0;
    const problems = [];
    if (s.captureSystem) {
      if (engine.system.stream) liveCount++;
      else if (engine.system.error) problems.push(`System audio isn't available. ${engine.system.error}`);
    }
    for (const input of s.inputs) {
      const running = engine.inputs.get(input.id);
      if (running && running.stream) liveCount++;
      else if (running && running.error) problems.push(`${cleanLabel(input.label)}: ${running.error}`);
    }
    for (const app of s.apps) {
      const status = engine.apps.get(app.exe);
      if (status && status.state === 'capturing') liveCount++;
      else if (status && status.state === 'error') problems.push(`${app.name}: ${status.message || "Couldn't record this app."}`);
      else if (!status || status.state === 'waiting') {
        // An app that isn't playing yet still counts as a live source: the
        // buffer is filling with silence from it, and sound will appear when it starts.
        liveCount++;
      }
    }
    if (problems.length) problem = problems.join(' ');
    if (liveCount === 0) {
      mode = problems.length ? 'error' : 'starting';
      label = problems.length ? 'Not recording' : 'Starting';
    }
  }

  const chosen = summarizeSources(s);
  $('#status').dataset.state = mode;
  $('#status-label').textContent = label;
  $('#status-detail').textContent = chosen || 'Choose sources';
  $('#listen-switch').setAttribute('aria-checked', String(s.listening));
  $('#capture-banner').hidden = !problem;
  $('#capture-banner-text').textContent = problem || '';
  $('#capture-retry').hidden = !canRetry;
  $('#btn-clip').disabled = mode !== 'live' || state.saving;
  if (mode !== 'live') {
    $('#buffer-text').textContent = '';
    lastBufferText = '';
  }
  meter.setActive(mode === 'live');
}

let lastBufferText = '';

function renderBuffer(filledSeconds, capacitySeconds) {
  const text = `${fmtTime(filledSeconds)} of ${fmtTime(capacitySeconds)} ready`;
  if (text === lastBufferText) return;
  lastBufferText = text;
  if ($('#status').dataset.state === 'live') $('#buffer-text').textContent = text;
}

// ------------------------------------------------------------- clip length

function prettyHotkey(accelerator) {
  return accelerator.split('+').map((key) => (key === 'Super' ? 'Win' : key));
}

function renderLength() {
  const s = state.settings;
  const max = s.bufferMinutes * 60;
  const chips = LENGTH_PRESETS.filter((sec) => sec <= max).map((sec) =>
    el('button', {
      class: `chip${sec === s.clipSeconds ? ' is-active' : ''}`,
      text: fmtLength(sec),
      onclick: () => updateSettings({ clipSeconds: sec }),
    })
  );
  $('#length-chips').replaceChildren(...chips);

  const input = $('#clip-seconds');
  input.max = String(max);
  if (document.activeElement !== input) input.value = String(s.clipSeconds);

  $('#clip-btn-label').textContent = state.saving ? 'Saving…' : `Clip last ${fmtLength(s.clipSeconds)}`;
  $('#clip-btn-hint').textContent = state.hotkeyRegistered
    ? prettyHotkey(s.hotkey).join(' + ')
    : 'Shortcut unavailable';
}

function commitSecondsInput() {
  const input = $('#clip-seconds');
  const value = Math.round(Number(input.value));
  const max = state.settings.bufferMinutes * 60;
  if (!Number.isFinite(value) || value < 1) {
    input.value = String(state.settings.clipSeconds);
    return;
  }
  if (value > max) {
    toast(`Clips can be up to ${fmtLength(max)}. Raise "Keep in memory" in Settings for longer ones.`, { kind: 'error' });
  }
  const clamped = Math.min(max, value);
  input.value = String(clamped);
  if (clamped !== state.settings.clipSeconds) updateSettings({ clipSeconds: clamped });
}

// ---------------------------------------------------------------- clipping

async function clipNow() {
  if (state.saving) return;
  if (!state.engineReady || !state.settings.listening) {
    const message = 'Listening is paused. Turn it back on to clip.';
    toast(message, { kind: 'error' });
    echo.notify('Nothing was clipped', message);
    return;
  }

  state.saving = true;
  renderStatus();
  renderLength();
  let clipId = null;

  try {
    const wanted = state.settings.clipSeconds;
    const snap = await engine.snapshot(wanted);
    const duration = snap.frames / snap.sampleRate;
    if (duration < 0.5) throw new Error('Nothing has been recorded yet. Try again in a moment.');

    const peaks = computePeaks(snap.pcm, snap.frames, PEAK_COUNT);
    const bytes = new Uint8Array(snap.pcm.buffer);
    ({ id: clipId } = await echo.clipBegin({ sampleRate: snap.sampleRate, channels: snap.channels }));
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      // slice() copies just this chunk; a subarray would drag the whole buffer across IPC.
      await echo.clipChunk(clipId, bytes.slice(offset, offset + CHUNK_BYTES));
    }
    const clip = await echo.clipEnd(clipId, { duration, peaks });
    clipId = null;

    state.clips.unshift(clip);
    renderClips({ highlight: clip.id });
    flashClipButton();

    const short = duration < wanted - 1;
    const message = short
      ? `Saved ${fmtTime(duration)}. Only that much had been recorded so far.`
      : `Saved the last ${fmtLength(wanted)}`;
    toast(message, { action: { label: 'Play', run: () => playClip(clip.id) } });
    echo.notify('Clip saved', `${clip.name} · ${fmtTime(duration)}`);
  } catch (err) {
    if (clipId) echo.clipAbort(clipId).catch(() => {});
    const message = errorMessage(err);
    toast(`Couldn't save the clip. ${message}`, { kind: 'error' });
    echo.notify("Couldn't save the clip", message);
  } finally {
    state.saving = false;
    renderStatus();
    renderLength();
  }
}

function flashClipButton() {
  const button = $('#btn-clip');
  button.classList.remove('did-save');
  void button.offsetWidth; // restart the animation
  button.classList.add('did-save');
}

// ----------------------------------------------------------------- library

function findClip(id) {
  return state.clips.find((c) => c.id === id);
}

function renderEmptyText() {
  const s = state.settings;
  const how = state.hotkeyRegistered
    ? `Press ${prettyHotkey(s.hotkey).join(' + ')} in any app`
    : 'Use the Clip button';
  $('#empty-text').textContent = `${how} to save the last ${fmtLength(s.clipSeconds)} of audio.`;
}

function captionButtonClass(clip) {
  if (captions.isBusy(clip.id)) return ' is-busy';
  return hasCaptions(clip) ? ' has-captions' : '';
}

function clipRow(clip, highlight) {
  const isCurrent = clip.id === state.currentId;
  const row = el('div', {
    class: `clip${isCurrent ? ' is-current' : ''}${clip.missing ? ' is-missing' : ''}${highlight ? ' is-new' : ''}`,
    'data-id': clip.id,
  });

  const playButton = el('button', {
    class: 'row-play',
    'data-action': 'play',
    'aria-label': `Play ${clip.name}`,
    disabled: clip.missing,
    html: isCurrent && !audio.paused ? icons.pause : icons.play,
  });

  let nameNode;
  if (state.renamingId === clip.id) {
    nameNode = el('input', { class: 'rename-input', type: 'text', value: clip.name, maxlength: '120', 'aria-label': 'Clip name' });
    nameNode.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') nameNode.blur();
      if (event.key === 'Escape') {
        event.stopPropagation();
        state.renamingId = null;
        renderClips();
      }
    });
    nameNode.addEventListener('blur', () => {
      if (state.renamingId === clip.id) commitRename(clip.id, nameNode.value);
    });
  } else {
    nameNode = el('div', { class: 'clip-name', text: clip.name, title: 'Double-click to rename' });
    nameNode.addEventListener('dblclick', () => startRename(clip.id));
  }

  const meta = el(
    'div',
    { class: 'clip-meta' },
    el('span', { text: clip.missing ? 'File is missing' : fmtDate(clip.createdAt) }),
    el('span', { class: 'sep', text: '·' }),
    el('span', { text: fmtTime(clip.duration) }),
    el('span', { class: 'sep', text: '·' }),
    el('span', { text: fmtBytes(clip.size) })
  );

  const wave = el('canvas', { class: 'clip-wave' });
  const badge = el('span', { class: 'badge', text: clip.format.toUpperCase() });

  const actionButton = (action, icon, label, extraClass = '') =>
    el('button', { class: `icon-btn small${extraClass}`, 'data-action': action, title: label, 'aria-label': label, html: icon });
  const actions = el('div', { class: 'clip-actions' });
  if (!clip.missing) {
    actions.append(
      actionButton('captions', icons.captions, 'Captions', captionButtonClass(clip)),
      actionButton('trim', icons.scissors, 'Trim'),
      actionButton('export', icons.export, 'Export as…'),
      actionButton('rename', icons.pencil, 'Rename'),
      actionButton('reveal', icons.folder, 'Show in folder')
    );
  }
  actions.append(actionButton('delete', icons.trash, clip.missing ? 'Remove from list' : 'Delete'));

  row.append(playButton, el('div', { class: 'clip-info' }, nameNode, meta), wave, badge, actions);
  return row;
}

function renderClips({ highlight = null } = {}) {
  const list = $('#clip-list');
  list.replaceChildren(...state.clips.map((clip) => clipRow(clip, clip.id === highlight)));
  $('#clip-count').textContent = String(state.clips.length);
  $('#empty').hidden = state.clips.length > 0;
  list.hidden = state.clips.length === 0;

  for (const row of list.children) {
    const clip = findClip(row.dataset.id);
    drawWaveform($('.clip-wave', row), clip.peaks, { ...ROW_WAVE, progress: clip.missing ? 0 : 1 });
  }
  const renameInput = $('.rename-input', list);
  if (renameInput) {
    renameInput.focus();
    renameInput.select();
  }
  captions.refresh();
  renderCaptionToggle();
}

/** Updates per-row state (playing, current, captions) without rebuilding the list. */
function syncRowStates() {
  for (const row of $('#clip-list').children) {
    const isCurrent = row.dataset.id === state.currentId;
    row.classList.toggle('is-current', isCurrent);
    $('.row-play', row).innerHTML = isCurrent && !audio.paused ? icons.pause : icons.play;

    const captionButton = $('[data-action="captions"]', row);
    const clip = findClip(row.dataset.id);
    if (captionButton && clip) {
      captionButton.classList.toggle('is-busy', captions.isBusy(clip.id));
      captionButton.classList.toggle('has-captions', !captions.isBusy(clip.id) && hasCaptions(clip));
    }
  }
}

/** Swaps in a clip that the main process has changed (trimmed, captioned...). */
function replaceClip(updated) {
  const index = state.clips.findIndex((c) => c.id === updated.id);
  if (index < 0) return;
  state.clips[index] = updated;
  // Rebuilding the list would throw away a name that is being typed.
  if (state.renamingId) syncRowStates();
  else renderClips();
  if (state.currentId === updated.id) renderPlayer();
}

async function refreshClips() {
  // Don't replace the list under an in-progress rename or a clip that is about to be added.
  if (state.renamingId || state.saving) return;
  state.clips = await echo.listClips();
  renderClips();
}

function startRename(id) {
  state.renamingId = id;
  renderClips();
}

async function commitRename(id, name) {
  state.renamingId = null;
  const clip = findClip(id);
  if (!clip || name.trim() === clip.name) {
    renderClips();
    return;
  }
  // Windows won't rename a file that is open for playback.
  const wasCurrent = state.currentId === id;
  if (wasCurrent) unloadPlayer();
  try {
    const updated = await echo.renameClip(id, name);
    state.clips[state.clips.indexOf(clip)] = updated;
    if (wasCurrent) loadClip(updated.id, { autoplay: false });
  } catch (err) {
    toast(errorMessage(err), { kind: 'error' });
  }
  renderClips();
}

async function deleteClip(id) {
  const clip = findClip(id);
  if (!clip) return;
  if (state.currentId === id) unloadPlayer();
  try {
    await echo.deleteClip(id);
    state.clips = state.clips.filter((c) => c.id !== id);
    renderClips();
    toast(clip.missing ? 'Removed from the list' : 'Moved to the Recycle Bin');
  } catch (err) {
    toast(`Couldn't delete the clip. ${errorMessage(err)}`, { kind: 'error' });
  }
}

function openTrim(id) {
  audio.pause();
  trim.open(id);
}

function onTrimmed(clip, mode) {
  if (mode === 'replace') {
    replaceClip(clip);
    toast('Clip trimmed. The original is in the Recycle Bin.', {
      action: { label: 'Play', run: () => playClip(clip.id) },
    });
  } else {
    state.clips.unshift(clip);
    renderClips({ highlight: clip.id });
    toast(`Saved ${clip.name}`, { action: { label: 'Play', run: () => playClip(clip.id) } });
  }
}

function onClipListClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const id = button.closest('.clip').dataset.id;
  const action = button.dataset.action;
  if (action === 'play') playClip(id);
  else if (action === 'captions') captions.open(id);
  else if (action === 'trim') openTrim(id);
  else if (action === 'export') openExport(id);
  else if (action === 'rename') startRename(id);
  else if (action === 'reveal') echo.revealClip(id);
  else if (action === 'delete') deleteClip(id);
}

// ------------------------------------------------------------------ player

function currentClip() {
  return state.currentId ? findClip(state.currentId) : null;
}

function clipDuration(clip) {
  return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : clip.duration;
}

function setVolume(value) {
  audio.volume = value;
  const slider = $('#volume');
  slider.value = String(value);
  slider.style.setProperty('--fill', `${value * 100}%`);
}

function loadClip(id, { autoplay }) {
  const clip = findClip(id);
  if (!clip || clip.missing) return;
  state.currentId = id;
  audio.src = clip.url;
  if (autoplay) audio.play().catch(() => {});
  renderPlayer();
  syncRowStates();
}

function playClip(id) {
  if (state.currentId === id) togglePlayback();
  else loadClip(id, { autoplay: true });
}

/** Starts playing a clip from a given position, loading it first if needed. */
function playFrom(id, seconds) {
  if (state.currentId !== id) loadClip(id, { autoplay: false });
  if (state.currentId !== id) return;
  const start = () => {
    audio.currentTime = seconds;
    audio.play().catch(() => {});
  };
  if (audio.readyState >= 1) start();
  else audio.addEventListener('loadedmetadata', start, { once: true });
}

function togglePlayback() {
  if (!currentClip()) return;
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

function unloadPlayer() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.currentId = null;
  renderPlayer();
  syncRowStates();
}

function renderCaptionToggle() {
  const clip = currentClip();
  const button = $('#player-cc');
  const showing = hasCaptions(clip) && state.settings.showCaptions;
  button.disabled = !clip;
  button.setAttribute('aria-pressed', String(showing));
  let title = 'Captions';
  if (clip) title = hasCaptions(clip) ? (showing ? 'Hide captions' : 'Show captions') : 'Create captions for this clip';
  button.title = title;
  button.setAttribute('aria-label', title);
}

function renderPlayer() {
  const clip = currentClip();
  $('#player').classList.toggle('is-empty', !clip);
  $('#player-toggle').disabled = !clip;
  $('#player-toggle').innerHTML = clip && !audio.paused ? icons.pause : icons.play;
  $('#player-toggle').setAttribute('aria-label', clip && !audio.paused ? 'Pause' : 'Play');
  $('#player-title').textContent = clip ? clip.name : 'Nothing playing';
  $('#player-sub').textContent = clip
    ? `${fmtDate(clip.createdAt)} · ${clip.format.toUpperCase()}`
    : 'Pick a clip to listen';
  renderCaptionToggle();
  renderProgress();
}

function renderProgress() {
  const clip = currentClip();
  const duration = clip ? clipDuration(clip) : 0;
  const position = clip ? Math.min(audio.currentTime, duration) : 0;
  $('#player-current').textContent = fmtTime(position);
  $('#player-duration').textContent = fmtTime(duration);
  drawWaveform($('#player-wave'), clip ? clip.peaks : [], {
    progress: duration > 0 ? position / duration : 0,
    barWidth: 3,
    gap: 2,
    dim: clip ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.07)',
  });
  captions.tick();
}

function progressLoop() {
  renderProgress();
  if (!audio.paused && !audio.ended) requestAnimationFrame(progressLoop);
}

function seekFromPointer(event) {
  const clip = currentClip();
  if (!clip) return;
  const rect = $('#player-wave').getBoundingClientRect();
  const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  audio.currentTime = fraction * clipDuration(clip);
  renderProgress();
}

function wirePlayer() {
  audio.addEventListener('play', () => {
    renderPlayer();
    syncRowStates();
    requestAnimationFrame(progressLoop);
  });
  audio.addEventListener('pause', () => {
    renderPlayer();
    syncRowStates();
  });
  audio.addEventListener('ended', () => {
    audio.currentTime = 0;
    renderPlayer();
    syncRowStates();
  });
  audio.addEventListener('loadedmetadata', renderProgress);
  audio.addEventListener('seeked', renderProgress);
  audio.addEventListener('error', () => {
    if (!state.currentId) return;
    unloadPlayer();
    toast("This clip can't be played. The file may have been moved or deleted.", { kind: 'error' });
    refreshClips();
  });

  $('#player-toggle').addEventListener('click', togglePlayback);
  $('#player-cc').addEventListener('click', () => {
    const clip = currentClip();
    if (!clip) return;
    if (hasCaptions(clip)) updateSettings({ showCaptions: !state.settings.showCaptions });
    else captions.open(clip.id);
  });

  const wave = $('#player-wave');
  wave.addEventListener('pointerdown', (event) => {
    wave.setPointerCapture(event.pointerId);
    seekFromPointer(event);
  });
  wave.addEventListener('pointermove', (event) => {
    if (wave.hasPointerCapture(event.pointerId)) seekFromPointer(event);
  });
  new ResizeObserver(renderProgress).observe(wave);

  const saveVolume = debounce((value) => updateSettings({ volume: value }), 400);
  $('#volume').addEventListener('input', (event) => {
    const value = Number(event.target.value);
    setVolume(value);
    saveVolume(value);
  });
}

// ------------------------------------------------------------------ export

function formatInfo(id) {
  return state.meta.formats.find((f) => f.id === id);
}

function openExport(id) {
  const clip = findClip(id);
  if (!clip) return;
  state.exportId = id;
  state.exportFormat = clip.format === 'mp3' ? 'wav' : 'mp3';
  $('#export-name').textContent = clip.name;
  $('#export-bitrate').value = String(state.settings.bitrate);
  $('#export-modal').hidden = false;
  renderExport();
  $('#export-confirm').focus();
}

function closeExport() {
  state.exportId = null;
  $('#export-modal').hidden = true;
}

function renderExport() {
  const clip = findClip(state.exportId);
  if (!clip) return;
  const options = state.meta.formats.map((f) =>
    el(
      'button',
      {
        class: `format-option${f.id === state.exportFormat ? ' is-active' : ''}`,
        'aria-pressed': String(f.id === state.exportFormat),
        onclick: () => {
          state.exportFormat = f.id;
          renderExport();
        },
      },
      el('span', { class: 'format-label', text: f.label }),
      el('span', { class: 'format-hint', text: f.hint })
    )
  );
  $('#export-formats').replaceChildren(...options);

  const target = formatInfo(state.exportFormat);
  $('#export-bitrate-row').hidden = !target.lossy;

  const source = formatInfo(clip.format);
  const reencodesLossy = source.lossy && state.exportFormat !== clip.format;
  $('#export-note').hidden = !reencodesLossy;
  $('#export-note').textContent = reencodesLossy
    ? `This clip was saved as ${source.label}, which is compressed. Converting it can't bring back detail. Save new clips as WAV or FLAC if you convert often.`
    : '';
}

async function confirmExport() {
  const clip = findClip(state.exportId);
  if (!clip) return;
  const button = $('#export-confirm');
  button.disabled = true;
  button.textContent = 'Exporting…';
  try {
    const result = await echo.exportClip(clip.id, state.exportFormat, Number($('#export-bitrate').value));
    if (!result.canceled) {
      closeExport();
      const fileName = result.filePath.split(/[\\/]/).pop();
      toast(`Exported ${fileName}`, {
        action: { label: 'Show in folder', run: () => echo.revealPath(result.filePath) },
      });
    }
  } catch (err) {
    toast(`Export failed. ${errorMessage(err)}`, { kind: 'error' });
  } finally {
    button.disabled = false;
    button.textContent = 'Export';
  }
}

// ---------------------------------------------------------- settings drawer

function setSwitch(node, on) {
  node.setAttribute('aria-checked', String(on));
}

function fillSelect(select, options, selected) {
  select.replaceChildren(
    ...options.map(({ value, label }) => el('option', { value: String(value), text: label }))
  );
  select.value = String(selected);
}

function buildStaticControls() {
  const { formats, bitrates, bufferOptions, captionModels, captionLanguages } = state.meta;
  const s = state.settings;
  const bitrateOptions = bitrates.map((b) => ({ value: b, label: `${b} kbps` }));
  fillSelect($('#set-format'), formats.map((f) => ({ value: f.id, label: `${f.label} (${f.hint.toLowerCase()})` })), s.format);
  fillSelect($('#set-bitrate'), bitrateOptions, s.bitrate);
  fillSelect($('#export-bitrate'), bitrateOptions, s.bitrate);
  fillSelect(
    $('#set-buffer'),
    bufferOptions.map((m) => ({ value: m, label: m === 1 ? '1 minute' : `${m} minutes` })),
    s.bufferMinutes
  );
  fillSelect(
    $('#set-caption-model'),
    captionModels.map((m) => ({ value: m.id, label: `${m.label} (${m.megabytes} MB)` })),
    s.captionModel
  );
  fillSelect($('#set-caption-language'), captionLanguages.map((l) => ({ value: l.id, label: l.label })), s.captionLanguage);

  $('#version').textContent = `EchoClip ${state.meta.version}`;
  $('#login-sub').textContent = state.meta.isPackaged
    ? 'Starts hidden in the system tray'
    : 'Available once EchoClip is installed';
  $('#set-login').disabled = !state.meta.isPackaged;
}

function renderSettings() {
  const s = state.settings;
  setSwitch($('#set-tray'), s.closeToTray);
  setSwitch($('#set-login'), s.launchAtLogin);

  $('#set-buffer').value = String(s.bufferMinutes);
  const megabytes = Math.round((s.bufferMinutes * 60 * (state.engineReady ? engine.sampleRate : 48000) * 4) / 1e6);
  $('#buffer-sub').textContent = `The longest clip you can save. Uses about ${megabytes} MB.`;

  $('#set-format').value = s.format;
  $('#set-bitrate').value = String(s.bitrate);
  const lossy = formatInfo(s.format).lossy;
  $('#row-bitrate').hidden = !lossy;
  $('#format-sub').textContent = lossy ? 'Compressed. WAV and FLAC keep full quality.' : 'Full quality, larger files';
  $('#clips-dir').textContent = s.clipsDir;
  $('#clips-dir').title = s.clipsDir;

  $('#set-caption-model').value = s.captionModel;
  $('#set-caption-language').value = s.captionLanguage;

  if (!state.capturingHotkey) {
    $('#set-hotkey').replaceChildren(...prettyHotkey(s.hotkey).map((key) => el('kbd', { text: key })));
    $('#hotkey-sub').textContent = state.hotkeyRegistered
      ? 'Works in any app or game'
      : "Couldn't be registered. Another app may be using it.";
    $('#hotkey-sub').classList.toggle('is-warning', !state.hotkeyRegistered);
  }
}

function openSettings() {
  sources.close();
  $('#drawer').classList.add('is-open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').hidden = false;
}

function closeSettings() {
  if (state.capturingHotkey) endHotkeyCapture(null);
  $('#drawer').classList.remove('is-open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').hidden = true;
}

// Keys Electron accepts in a global shortcut, by KeyboardEvent.code.
const NAMED_KEYS = {
  Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Delete: 'Delete',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`',
  NumpadAdd: 'numadd', NumpadSubtract: 'numsub', NumpadMultiply: 'nummult', NumpadDivide: 'numdiv', NumpadDecimal: 'numdec',
};

function keyFromCode(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code;
  if (/^Numpad\d$/.test(code)) return `num${code.slice(6)}`;
  return NAMED_KEYS[code] || null;
}

function onHotkeyKeydown(event) {
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') {
    endHotkeyCapture(null);
    return;
  }
  const mods = [];
  if (event.ctrlKey) mods.push('Ctrl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (event.metaKey) mods.push('Super');
  const key = keyFromCode(event.code);

  if (!key) {
    // Only modifiers are held so far.
    $('#set-hotkey').textContent = mods.length ? `${prettyHotkey(mods.join('+')).join(' + ')} + …` : 'Press a shortcut…';
    return;
  }
  const isFunctionKey = /^F\d{1,2}$/.test(key);
  const hasStrongModifier = event.ctrlKey || event.altKey || event.metaKey;
  if (!isFunctionKey && !hasStrongModifier) {
    $('#hotkey-sub').textContent = 'Add Ctrl or Alt, or use a function key.';
    $('#hotkey-sub').classList.add('is-warning');
    return;
  }
  endHotkeyCapture([...mods, key].join('+'));
}

async function beginHotkeyCapture() {
  if (state.capturingHotkey) return;
  state.capturingHotkey = true;
  $('#set-hotkey').classList.add('is-capturing');
  $('#set-hotkey').textContent = 'Press a shortcut…';
  $('#hotkey-sub').textContent = 'Press Esc to cancel';
  $('#hotkey-sub').classList.remove('is-warning');
  window.addEventListener('keydown', onHotkeyKeydown, true);
  // The current shortcut must not fire (or be swallowed) while a new one is typed.
  await echo.suspendHotkey(true);
}

async function endHotkeyCapture(accelerator) {
  if (!state.capturingHotkey) return;
  state.capturingHotkey = false;
  window.removeEventListener('keydown', onHotkeyKeydown, true);
  $('#set-hotkey').classList.remove('is-capturing');
  if (accelerator && accelerator !== state.settings.hotkey) await updateSettings({ hotkey: accelerator });
  await echo.suspendHotkey(false);
  renderSettings();
}

function wireSettings() {
  $('#btn-settings').addEventListener('click', openSettings);
  $('#drawer-close').addEventListener('click', closeSettings);
  $('#scrim').addEventListener('click', closeSettings);

  const toggle = (selector, key) =>
    $(selector).addEventListener('click', () => updateSettings({ [key]: !state.settings[key] }));
  toggle('#set-tray', 'closeToTray');
  toggle('#set-login', 'launchAtLogin');
  toggle('#listen-switch', 'listening');

  $('#set-buffer').addEventListener('change', (e) => updateSettings({ bufferMinutes: Number(e.target.value) }));
  $('#set-format').addEventListener('change', (e) => updateSettings({ format: e.target.value }));
  $('#set-bitrate').addEventListener('change', (e) => updateSettings({ bitrate: Number(e.target.value) }));
  $('#set-caption-model').addEventListener('change', (e) => updateSettings({ captionModel: e.target.value }));
  $('#set-caption-language').addEventListener('change', (e) => updateSettings({ captionLanguage: e.target.value }));
  $('#set-dir').addEventListener('click', () => echo.chooseClipsDir());

  $('#set-hotkey').addEventListener('click', beginHotkeyCapture);
  $('#set-hotkey').addEventListener('blur', () => endHotkeyCapture(null));
}

// -------------------------------------------------------------------- boot

/** Closes the topmost thing that is open. Returns false if nothing was. */
function dismissTopmost() {
  if (!$('#export-modal').hidden) closeExport();
  else if (trim.isOpen()) trim.close();
  else if (sources.isOpen()) sources.close();
  else if ($('#drawer').classList.contains('is-open')) closeSettings();
  else if (captions.isOpen()) captions.close();
  else return false;
  return true;
}

function wireGlobal() {
  $('#btn-clip').addEventListener('click', clipNow);
  $('#capture-retry').addEventListener('click', () => engine.retry());
  $('#btn-open-folder').addEventListener('click', () => echo.openClipsFolder());
  $('#clip-list').addEventListener('click', onClipListClick);

  const secondsInput = $('#clip-seconds');
  secondsInput.addEventListener('change', commitSecondsInput);
  secondsInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') secondsInput.blur();
  });

  $('#export-cancel').addEventListener('click', closeExport);
  $('#export-confirm').addEventListener('click', confirmExport);
  $('#export-modal').addEventListener('pointerdown', (event) => {
    if (event.target === event.currentTarget) closeExport();
  });

  window.addEventListener('keydown', (event) => {
    if (state.capturingHotkey) return;
    if (event.key === 'Escape') {
      dismissTopmost();
      return;
    }
    const typing = event.target.closest('input, select, textarea, button');
    if (event.code === 'Space' && !typing && $('#export-modal').hidden) {
      event.preventDefault();
      if (trim.isOpen()) trim.togglePreview();
      else togglePlayback();
    }
  });

  window.addEventListener('focus', refreshClips);

  echo.onClipTrigger(clipNow);
  echo.onSettingsChanged(({ settings, hotkeyRegistered }) => {
    const unchanged =
      JSON.stringify(settings) === JSON.stringify(state.settings) &&
      hotkeyRegistered === state.hotkeyRegistered;
    if (!unchanged) applySettings(settings, hotkeyRegistered);
  });

  engine.addEventListener('status', () => {
    renderStatus();
    sources.render();
  });
  engine.addEventListener('devices', () => sources.refreshDevices());
  engine.addEventListener('meter', (event) => {
    meter.push(event.detail.peak);
    renderBuffer(event.detail.filledSeconds, event.detail.capacitySeconds);
  });
}

async function boot() {
  for (const node of document.querySelectorAll('[data-icon]')) node.innerHTML = icons[node.dataset.icon];

  const init = await echo.getState();
  state.meta = init;
  state.settings = init.settings;
  state.hotkeyRegistered = init.hotkeyRegistered;
  state.clips = await echo.listClips();

  sources = initSources({ state, engine, updateSettings });
  trim = initTrim({
    echo,
    toast,
    findClip,
    onTrimmed,
    getVolume: () => audio.volume,
    releaseClip: (id) => {
      if (state.currentId === id) unloadPlayer();
    },
  });
  captions = initCaptions({
    state,
    echo,
    toast,
    findClip,
    replaceClip,
    playFrom,
    currentClip,
    syncRows: syncRowStates,
    playbackTime: () => audio.currentTime,
    isPlaybackActive: () => Boolean(state.currentId) && (!audio.paused || audio.currentTime > 0),
  });

  buildStaticControls();
  wireGlobal();
  wirePlayer();
  wireSettings();

  setVolume(state.settings.volume);
  renderStatus();
  renderLength();
  renderSettings();
  renderEmptyText();
  renderClips();
  renderPlayer();

  try {
    await engine.init(state.settings.bufferMinutes * 60);
    state.engineReady = true;
    await engine.apply(captureConfig(state.settings));
  } catch (err) {
    state.engineError = `The audio engine couldn't start. ${errorMessage(err)}`;
  }
  renderStatus();
  renderSettings();
}

boot();
