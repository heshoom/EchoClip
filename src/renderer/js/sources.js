import { $, el, debounce } from './util.js';
import { icons } from './icons.js';

/** Chromium appends the USB vendor:product id to device names; nobody wants to read that. */
export function cleanLabel(label) {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
}

/**
 * The "what to record" popover: system audio plus every input device Windows
 * knows about, each with its own on/off switch and level.
 *
 * ctx: { state, engine, updateSettings }
 */
export function initSources(ctx) {
  const button = $('#sources-btn');
  const popover = $('#sources-popover');
  let devices = [];
  let open = false;
  let lastSignature = '';

  const saveSystemGain = debounce((value) => ctx.updateSettings({ systemGain: value }), 150);
  const saveInputGain = debounce((id, value) => {
    const inputs = ctx.state.settings.inputs.map((i) => (i.id === id ? { ...i, gain: value } : i));
    ctx.updateSettings({ inputs });
  }, 150);

  function toggleInput(device, on) {
    const current = ctx.state.settings.inputs;
    const inputs = on
      ? [...current, { id: device.id, label: device.label, gain: 1 }]
      : current.filter((i) => i.id !== device.id);
    ctx.updateSettings({ inputs });
  }

  function sourceRow({ icon, title, note, warning, on, level, onToggle, onLevel }) {
    const row = el('div', { class: `source${on ? ' is-on' : ''}` });
    row.append(
      el(
        'div',
        { class: 'source-main' },
        el('span', { class: 'source-icon', html: icon }),
        el(
          'div',
          { class: 'row-text' },
          el('span', { class: 'row-title', text: title, title }),
          note ? el('span', { class: `row-sub${warning ? ' is-warning' : ''}`, text: note }) : null
        ),
        el('button', {
          class: 'switch',
          role: 'switch',
          'aria-checked': String(on),
          'aria-label': `Record ${title}`,
          onclick: onToggle,
        })
      )
    );
    if (on) {
      const value = el('span', { class: 'value', text: `${Math.round(level * 100)}%` });
      const slider = el('input', {
        type: 'range',
        min: '0',
        max: '1.5',
        step: '0.05',
        value: String(level),
        'aria-label': `${title} level`,
      });
      slider.style.setProperty('--fill', `${(level / 1.5) * 100}%`);
      slider.addEventListener('input', () => {
        const next = Number(slider.value);
        slider.style.setProperty('--fill', `${(next / 1.5) * 100}%`);
        value.textContent = `${Math.round(next * 100)}%`;
        onLevel(next);
      });
      row.append(el('div', { class: 'source-level' }, el('span', { class: 'row-sub', text: 'Level' }), slider, value));
    }
    return row;
  }

  function render() {
    if (!open) return;
    const s = ctx.state.settings;
    const engine = ctx.engine;

    const systemError = s.captureSystem && s.listening ? engine.system.error : null;
    const sources = [
      {
        icon: icons.volume,
        title: 'System audio',
        note: systemError || 'Everything you hear on this PC',
        warning: Boolean(systemError),
        on: s.captureSystem,
        level: s.systemGain,
        onToggle: () => ctx.updateSettings({ captureSystem: !s.captureSystem }),
        onLevel: saveSystemGain,
      },
    ];

    // Connected devices first, then any that are switched on but currently unplugged.
    const enabled = new Map(s.inputs.map((input) => [input.id, input]));
    const listed = devices.map((d) => ({ ...d, connected: true }));
    for (const input of s.inputs) {
      if (!devices.some((d) => d.id === input.id)) listed.push({ ...input, isDefault: false, connected: false });
    }

    for (const device of listed) {
      const setting = enabled.get(device.id);
      const running = engine.inputs.get(device.id);
      let note = device.isDefault ? 'Windows default input' : '';
      let warning = false;
      if (!device.connected) {
        note = 'Not connected';
        warning = true;
      } else if (setting && s.listening && running && running.error) {
        note = running.error;
        warning = true;
      }
      sources.push({
        icon: icons.mic,
        title: cleanLabel(device.label),
        note,
        warning,
        on: Boolean(setting),
        level: setting ? setting.gain : 1,
        onToggle: () => toggleInput(device, !setting),
        onLevel: (value) => saveInputGain(device.id, value),
      });
    }

    // Level changes alone don't rebuild the list: that would replace the
    // slider the user is in the middle of dragging.
    const signature = JSON.stringify(sources.map((x) => [x.title, x.note, x.warning, x.on]));
    if (signature === lastSignature) return;
    lastSignature = signature;

    const [system, ...inputs] = sources;
    popover.replaceChildren(
      el('div', { class: 'popover-title', text: 'Record from' }),
      sourceRow(system),
      el('div', { class: 'popover-title', text: 'Input devices' }),
      ...(inputs.length > 0
        ? inputs.map(sourceRow)
        : [el('p', { class: 'popover-empty', text: 'No microphones or other input devices were found.' })])
    );
  }

  async function refreshDevices() {
    if (!ctx.state.engineReady) return;
    devices = await ctx.engine.listInputs();
    render();
  }

  function setOpen(next) {
    open = next;
    lastSignature = '';
    popover.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) {
      render();
      refreshDevices();
    }
  }

  button.addEventListener('click', () => setOpen(!open));
  document.addEventListener('pointerdown', (event) => {
    if (open && !popover.contains(event.target) && !button.contains(event.target)) setOpen(false);
  });

  return {
    render,
    refreshDevices,
    close: () => setOpen(false),
    isOpen: () => open,
  };
}
