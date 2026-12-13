import { $, el, fmtTime, errorMessage } from './util.js';
import { icons } from './icons.js';

export function hasCaptions(clip) {
  return Boolean(clip && clip.captions && clip.captions.segments.length > 0);
}

/**
 * Captions: the side panel that creates and lists them, and the caption line
 * shown above the player while a clip plays.
 *
 * ctx: { state, echo, toast, findClip, replaceClip(clip), syncRows(),
 *        playFrom(id, seconds), currentClip(), playbackTime(), isPlaybackActive() }
 */
export function initCaptions(ctx) {
  const drawer = $('#captions-drawer');
  const body = $('#captions-body');
  const overlay = $('#caption-overlay');

  /** Clips being transcribed: id -> { stage, progress } */
  const jobs = new Map();
  let openId = null;
  let viewKey = '';
  let activeIndex = -1;
  let overlayText = '';
  let progressNodes = null;

  function languageName(code) {
    const known = ctx.state.meta.captionLanguages.find((l) => l.id === code);
    return known ? known.label : code.toUpperCase();
  }

  function modelInfo() {
    return ctx.state.meta.captionModels.find((m) => m.id === ctx.state.settings.captionModel);
  }

  // ---- creating captions

  async function transcribe(id) {
    if (jobs.has(id)) return;
    jobs.set(id, { stage: 'queued', progress: null });
    refresh();
    ctx.syncRows();
    try {
      const updated = await ctx.echo.transcribeClip(id);
      jobs.delete(id);
      ctx.replaceClip(updated);
      if (updated.renamedFromCaptions) {
        ctx.toast(`Renamed to “${updated.name}” from captions`);
      }
      if (openId !== id) {
        ctx.toast(hasCaptions(updated) ? `Captions are ready for ${updated.name}` : `No speech was found in ${updated.name}`, {
          action: { label: 'Show', run: () => open(id) },
        });
      }
    } catch (err) {
      jobs.delete(id);
      const message = errorMessage(err);
      if (message !== 'cancelled') ctx.toast(`Couldn't create captions. ${message}`, { kind: 'error' });
    }
    refresh();
    ctx.syncRows();
  }

  function describeJob(job) {
    const percent = Number.isFinite(job.progress) ? ` ${Math.round(job.progress * 100)}%` : '';
    if (job.stage === 'queued') return 'Waiting for another clip to finish…';
    if (job.stage === 'model') return `Getting the speech model ready…${percent}`;
    return `Writing captions…${job.progress > 0 ? percent : ''}`;
  }

  function updateProgress() {
    const job = jobs.get(openId);
    if (!job || !progressNodes) return;
    progressNodes.label.textContent = describeJob(job);
    const known = Number.isFinite(job.progress) && job.progress > 0;
    progressNodes.bar.classList.toggle('is-indeterminate', !known);
    progressNodes.fill.style.width = known ? `${job.progress * 100}%` : '';
  }

  ctx.echo.onCaptionProgress(({ id, stage, progress }) => {
    const job = jobs.get(id);
    if (!job) return;
    job.stage = stage;
    job.progress = progress;
    if (id === openId) updateProgress();
  });

  // ---- panel views

  function introView(clip) {
    const model = modelInfo();
    return [
      el(
        'div',
        { class: 'captions-intro' },
        el('span', { class: 'empty-icon', html: icons.captions }),
        el('h3', { text: 'No captions yet' }),
        el('p', { text: 'Turn the speech in this clip into captions. It all happens on this PC; nothing is uploaded.' }),
        el('button', { class: 'primary-btn', id: 'captions-create', text: 'Create captions', onclick: () => transcribe(clip.id) }),
        el('p', {
          class: 'fine-print',
          text: `Uses the "${model.label}" speech model, a one-time download of about ${model.megabytes} MB.`,
        })
      ),
    ];
  }

  function progressView(clip) {
    const fill = el('div', { class: 'progress-fill' });
    const bar = el('div', { class: 'progress is-indeterminate' }, fill);
    const label = el('p', { class: 'captions-stage' });
    progressNodes = { label, bar, fill };
    return [
      el(
        'div',
        { class: 'captions-intro' },
        el('span', { class: 'empty-icon is-busy', html: icons.captions }),
        label,
        bar,
        el('button', { class: 'ghost-btn', text: 'Cancel', onclick: () => ctx.echo.cancelTranscribe(clip.id) })
      ),
    ];
  }

  function resultView(clip) {
    const { segments, language } = clip.captions;
    const redo = el('button', { class: 'ghost-btn', text: 'Redo', title: 'Create the captions again', onclick: () => transcribe(clip.id) });
    if (segments.length === 0) {
      return [
        el(
          'div',
          { class: 'captions-intro' },
          el('span', { class: 'empty-icon', html: icons.captions }),
          el('h3', { text: 'No speech found' }),
          el('p', { text: "This clip doesn't seem to contain any talking." }),
          redo
        ),
      ];
    }

    const lines = segments.map((segment, index) =>
      el(
        'button',
        { class: 'caption-line', 'data-index': String(index), onclick: () => ctx.playFrom(clip.id, segment.start) },
        el('span', { class: 'caption-time', text: fmtTime(segment.start) }),
        el('span', { class: 'caption-text', text: segment.text })
      )
    );
    return [
      el('p', { class: 'captions-meta', text: `${languageName(language)} · ${segments.length} ${segments.length === 1 ? 'line' : 'lines'}` }),
      el('div', { class: 'caption-list', id: 'caption-list' }, ...lines),
      el(
        'div',
        { class: 'captions-actions' },
        el('button', {
          class: 'ghost-btn',
          text: 'Copy text',
          onclick: async () => {
            await ctx.echo.copyText(segments.map((s) => s.text).join('\n'));
            ctx.toast('Captions copied');
          },
        }),
        el('button', { class: 'ghost-btn', id: 'captions-export', text: 'Export…', onclick: () => exportCaptions(clip.id) }),
        redo
      ),
    ];
  }

  async function exportCaptions(id) {
    try {
      const result = await ctx.echo.exportCaptions(id);
      if (result.canceled) return;
      ctx.toast(`Exported ${result.filePath.split(/[\\/]/).pop()}`, {
        action: { label: 'Show in folder', run: () => ctx.echo.revealPath(result.filePath) },
      });
    } catch (err) {
      ctx.toast(`Couldn't export the captions. ${errorMessage(err)}`, { kind: 'error' });
    }
  }

  function render() {
    const clip = ctx.findClip(openId);
    if (!clip) {
      close();
      return;
    }
    $('#captions-name').textContent = clip.name;
    progressNodes = null;
    activeIndex = -1;
    if (jobs.has(clip.id)) {
      body.replaceChildren(...progressView(clip));
      updateProgress();
    } else if (clip.captions) {
      body.replaceChildren(...resultView(clip));
    } else {
      body.replaceChildren(...introView(clip));
    }
    tick();
  }

  /** Re-renders the panel only if what it should show has changed, so scrolling isn't reset. */
  function refresh() {
    if (!openId) return;
    const clip = ctx.findClip(openId);
    if (!clip) {
      close();
      return;
    }
    $('#captions-name').textContent = clip.name;
    const key = [
      clip.id,
      jobs.has(clip.id) ? 'job' : clip.captions ? clip.captions.createdAt : 'none',
      ctx.state.settings.captionModel,
    ].join('|');
    if (key === viewKey) return;
    viewKey = key;
    render();
  }

  function open(id) {
    openId = id;
    viewKey = '';
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    refresh();
  }

  function close() {
    openId = null;
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
  }

  // ---- following playback

  /** Shows the caption for the current playback position and highlights it in the panel. */
  function tick() {
    const clip = ctx.currentClip();
    const time = ctx.playbackTime();
    let index = -1;
    if (hasCaptions(clip) && ctx.isPlaybackActive()) {
      index = clip.captions.segments.findIndex((s) => time >= s.start && time < s.end);
    }

    const text = index >= 0 && ctx.state.settings.showCaptions ? clip.captions.segments[index].text : '';
    if (text !== overlayText) {
      overlayText = text;
      overlay.textContent = text;
      overlay.hidden = !text;
    }

    const listIndex = clip && clip.id === openId ? index : -1;
    if (listIndex !== activeIndex) {
      activeIndex = listIndex;
      const list = $('#caption-list');
      if (!list) return;
      for (const line of list.children) {
        const active = Number(line.dataset.index) === listIndex;
        line.classList.toggle('is-active', active);
        if (active) line.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  $('#captions-close').addEventListener('click', close);

  return {
    open,
    close,
    refresh,
    tick,
    isOpen: () => openId !== null,
    isBusy: (id) => jobs.has(id),
  };
}
