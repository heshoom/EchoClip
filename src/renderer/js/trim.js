import { $, clamp, fmtPrecise, errorMessage } from './util.js';
import { drawWaveform } from './waveform.js';
import { icons } from './icons.js';

const MIN_SECONDS = 0.1;
const FINE_STEP = 0.1;
const COARSE_STEP = 1;

/**
 * The trim dialog: drag two handles over the waveform, preview the selection,
 * then save it as a new clip or replace the original.
 *
 * ctx: { echo, toast, findClip, getVolume, releaseClip(id), onTrimmed(clip, mode) }
 */
export function initTrim(ctx) {
  const modal = $('#trim-modal');
  const stage = $('#trim-stage');
  const wave = $('#trim-wave');
  const startHandle = $('#trim-start');
  const endHandle = $('#trim-end');
  const playhead = $('#trim-playhead');
  const playButton = $('#trim-play');
  const preview = new Audio();

  const t = { id: null, duration: 0, start: 0, end: 0, busy: false };

  const minLength = () => Math.min(MIN_SECONDS, t.duration);
  const percent = (seconds) => `${(seconds / t.duration) * 100}%`;

  function render() {
    $('#trim-shade-left').style.width = percent(t.start);
    $('#trim-shade-right').style.width = percent(t.duration - t.end);
    $('#trim-region').style.left = percent(t.start);
    $('#trim-region').style.width = percent(t.end - t.start);
    startHandle.style.left = percent(t.start);
    endHandle.style.left = percent(t.end);
    startHandle.setAttribute('aria-valuetext', fmtPrecise(t.start));
    endHandle.setAttribute('aria-valuetext', fmtPrecise(t.end));

    $('#trim-start-time').textContent = fmtPrecise(t.start);
    $('#trim-end-time').textContent = fmtPrecise(t.end);
    $('#trim-length').textContent = fmtPrecise(t.end - t.start);

    const unchanged = t.start < 0.05 && t.end > t.duration - 0.05;
    $('#trim-copy').disabled = unchanged || t.busy;
    $('#trim-replace').disabled = unchanged || t.busy;
    playButton.innerHTML = preview.paused ? icons.play : icons.pause;
    playButton.setAttribute('aria-label', preview.paused ? 'Play selection' : 'Stop');
  }

  function drawWave() {
    const clip = ctx.findClip(t.id);
    if (clip && !modal.hidden) drawWaveform(wave, clip.peaks, { progress: 1, barWidth: 3, gap: 2 });
  }

  // ---- preview playback of the selected part

  function stopPreview() {
    preview.pause();
    playhead.hidden = true;
    render();
  }

  function previewLoop() {
    if (preview.paused) return;
    if (preview.currentTime >= t.end) {
      stopPreview();
      return;
    }
    playhead.style.left = percent(preview.currentTime);
    requestAnimationFrame(previewLoop);
  }

  function playFrom(seconds) {
    preview.volume = ctx.getVolume();
    preview.currentTime = seconds;
    playhead.style.left = percent(seconds);
    playhead.hidden = false;
    preview
      .play()
      .then(() => {
        render();
        requestAnimationFrame(previewLoop);
      })
      .catch(() => stopPreview());
  }

  function togglePreview() {
    if (preview.paused) playFrom(t.start);
    else stopPreview();
  }

  // ---- moving the handles

  function setStart(seconds) {
    t.start = clamp(seconds, 0, t.end - minLength());
    stopPreview();
  }

  function setEnd(seconds) {
    t.end = clamp(seconds, t.start + minLength(), t.duration);
    stopPreview();
  }

  function timeAt(clientX) {
    const rect = stage.getBoundingClientRect();
    return clamp((clientX - rect.left) / rect.width, 0, 1) * t.duration;
  }

  function wireHandle(handle, get, set) {
    handle.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', (event) => {
      if (handle.hasPointerCapture(event.pointerId)) set(timeAt(event.clientX));
    });
    handle.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? COARSE_STEP : FINE_STEP;
      if (event.key === 'ArrowLeft') set(get() - step);
      else if (event.key === 'ArrowRight') set(get() + step);
      else if (event.key === 'Home') set(0);
      else if (event.key === 'End') set(t.duration);
      else return;
      event.preventDefault();
    });
  }

  wireHandle(startHandle, () => t.start, setStart);
  wireHandle(endHandle, () => t.end, setEnd);

  // Clicking inside the selection previews from that point.
  stage.addEventListener('pointerdown', (event) => {
    const seconds = timeAt(event.clientX);
    if (seconds >= t.start && seconds < t.end) playFrom(seconds);
  });

  preview.addEventListener('ended', stopPreview);
  playButton.addEventListener('click', togglePreview);
  new ResizeObserver(drawWave).observe(wave);

  // ---- open / close / save

  function open(id) {
    const clip = ctx.findClip(id);
    if (!clip || clip.missing) return;
    t.id = id;
    t.duration = clip.duration;
    t.start = 0;
    t.end = clip.duration;
    t.busy = false;
    preview.src = clip.url;
    playhead.hidden = true;
    $('#trim-name').textContent = clip.name;
    modal.hidden = false;
    render();
    drawWave();
    startHandle.focus();
  }

  function close() {
    if (modal.hidden) return;
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    modal.hidden = true;
    t.id = null;
  }

  async function save(mode) {
    if (t.busy) return;
    const clip = ctx.findClip(t.id);
    if (!clip) return;
    t.busy = true;
    stopPreview();

    // Let go of the file: Windows can't replace one that is open for playback.
    preview.removeAttribute('src');
    preview.load();
    if (mode === 'replace') ctx.releaseClip(clip.id);

    const button = mode === 'replace' ? $('#trim-replace') : $('#trim-copy');
    const label = button.textContent;
    button.textContent = 'Saving…';
    try {
      const result = await ctx.echo.trimClip(clip.id, t.start, t.end, mode);
      close();
      ctx.onTrimmed(result, mode);
    } catch (err) {
      ctx.toast(`Couldn't trim the clip. ${errorMessage(err)}`, { kind: 'error' });
      preview.src = clip.url;
    } finally {
      button.textContent = label;
      t.busy = false;
      if (!modal.hidden) render();
    }
  }

  $('#trim-cancel').addEventListener('click', close);
  $('#trim-copy').addEventListener('click', () => save('copy'));
  $('#trim-replace').addEventListener('click', () => save('replace'));
  modal.addEventListener('pointerdown', (event) => {
    if (event.target === modal && !t.busy) close();
  });

  return { open, close, togglePreview, isOpen: () => !modal.hidden };
}
