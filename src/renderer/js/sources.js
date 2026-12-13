import { $, el, debounce } from './util.js';
import { icons } from './icons.js';

/** Chromium appends the USB vendor:product id to device names; nobody wants to read that. */
export function cleanLabel(label) {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
}

/**
 * The "what to record" popover: system audio, specific apps and games, and
 * every input device Windows knows about, each with its own on/off switch
 * and level.
 *
 * ctx: { state, engine, updateSettings }
 */
export function initSources(ctx) {
  const button = $('#sources-btn');
  const popover = $('#sources-popover');
  let devices = [];
  let apps = [];
  let open = false;
  let lastSignature = '';

  const saveSystemGain = debounce((value) => ctx.updateSettings({ systemGain: value }), 150);
  const saveInputGain = debounce((id, value) => {
    const inputs = ctx.state.settings.inputs.map((i) => (i.id === id ? { ...i, gain: value } : i));
    ctx.updateSettings({ inputs });
  }, 150);
  const saveAppGain = debounce((exe, value) => {
    const next = ctx.state.settings.apps.map((a) => (a.exe === exe ? { ...a, gain: value } : a));
    ctx.updateSettings({ apps: next });
  }, 150);

  function toggleInput(device, on) {
    const current = ctx.state.settings.inputs;
    const inputs = on
      ? [...current, { id: device.id, label: device.label, gain: 1 }]
      : current.filter((i) => i.id !== device.id);
    ctx.updateSettings({ inputs });
  }

  function toggleApp(app, on) {
    const current = ctx.state.settings.apps;
    const appsSetting = on
      ? [...current, { exe: app.exe, name: app.name, gain: 1 }]
      : current.filter((a) => a.exe !== app.exe);
    ctx.updateSettings({ apps: appsSetting });
  }

  function sourceRow({ kind, icon, title, note, warning, on, level, onToggle, onLevel }) {
    const row = el('div', { class: `source${on ? ' is-on' : ''}`, 'data-kind': kind });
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

    const systemExclude = s.captureSystem && s.excludeOwnPlayback;
    const systemStatus = engine.apps.get('__system__');
    let systemNote = s.excludeOwnPlayback
      ? 'Everything you hear, except EchoClip'
      : 'Everything you hear on this PC';
    let systemWarning = false;
    if (s.captureSystem && s.listening) {
      if (!s.excludeOwnPlayback && engine.system.error) {
        systemNote = engine.system.error;
        systemWarning = true;
      } else if (systemExclude && systemStatus) {
        if (systemStatus.state === 'waiting') systemNote = 'Starting system capture…';
        else if (systemStatus.state === 'error') {
          systemNote = systemStatus.message || "Couldn't record system audio.";
          systemWarning = true;
        } else if (systemStatus.state === 'capturing') {
          systemNote = 'Everything you hear, except EchoClip';
        }
      }
    }
    const system = {
      kind: 'system',
      icon: icons.volume,
      title: 'System audio',
      note: systemNote,
      warning: systemWarning,
      on: s.captureSystem,
      level: s.systemGain,
      onToggle: () => ctx.updateSettings({ captureSystem: !s.captureSystem }),
      onLevel: saveSystemGain,
    };

    // Apps that are open with audio, plus any the user left switched on.
    const enabledApps = new Map(s.apps.map((a) => [a.exe.toLowerCase(), a]));
    const listedApps = apps.map((a) => ({ ...a, available: true }));
    for (const setting of s.apps) {
      if (!apps.some((a) => a.exe.toLowerCase() === setting.exe.toLowerCase())) {
        listedApps.push({ exe: setting.exe, name: setting.name, playing: false, available: false });
      }
    }
    // Playing apps first, then the rest by name.
    listedApps.sort((a, b) => Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name));

    const appRows = listedApps.map((app) => {
      const setting = enabledApps.get(app.exe.toLowerCase());
      const status = engine.apps.get(app.exe) || engine.apps.get(setting ? setting.exe : '');
      let note = app.playing ? 'Playing now' : '';
      let warning = false;
      if (!app.available) {
        note = 'Not running';
        warning = true;
      } else if (setting && s.listening && status) {
        if (status.state === 'waiting') note = 'Waiting for this app to play…';
        else if (status.state === 'error') {
          note = status.message || "Couldn't record this app.";
          warning = true;
        } else if (status.state === 'capturing') note = app.playing ? 'Recording' : 'Recording (silent)';
      }
      return {
        kind: 'app',
        icon: icons.app,
        title: app.name,
        note,
        warning,
        on: Boolean(setting),
        level: setting ? setting.gain : 1,
        onToggle: () => toggleApp(app, !setting),
        onLevel: (value) => saveAppGain(setting ? setting.exe : app.exe, value),
      };
    });

    // Connected devices first, then any that are switched on but currently unplugged.
    const enabledInputs = new Map(s.inputs.map((input) => [input.id, input]));
    const listedInputs = devices.map((d) => ({ ...d, connected: true }));
    for (const input of s.inputs) {
      if (!devices.some((d) => d.id === input.id)) listedInputs.push({ ...input, isDefault: false, connected: false });
    }

    const inputRows = listedInputs.map((device) => {
      const setting = enabledInputs.get(device.id);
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
      return {
        kind: 'input',
        icon: icons.mic,
        title: cleanLabel(device.label),
        note,
        warning,
        on: Boolean(setting),
        level: setting ? setting.gain : 1,
        onToggle: () => toggleInput(device, !setting),
        onLevel: (value) => saveInputGain(device.id, value),
      };
    });

    // Level changes alone don't rebuild the list: that would replace the
    // slider the user is in the middle of dragging.
    const signature = JSON.stringify({
      system: [system.title, system.note, system.warning, system.on, s.excludeOwnPlayback],
      apps: appRows.map((x) => [x.title, x.note, x.warning, x.on]),
      inputs: inputRows.map((x) => [x.title, x.note, x.warning, x.on]),
      both: s.captureSystem && s.apps.length > 0,
    });
    if (signature === lastSignature) return;
    lastSignature = signature;

    const children = [
      el('div', { class: 'popover-title', text: 'Record from' }),
      sourceRow(system),
      el('div', { class: 'popover-title', text: 'Apps & games' }),
    ];
    if (appRows.length > 0) children.push(...appRows.map(sourceRow));
    else children.push(el('p', { class: 'popover-empty', text: 'Play something in an app or game to see it here.' }));

    if (s.captureSystem && s.apps.length > 0) {
      children.push(
        el('p', {
          class: 'popover-note',
          text: 'System audio already includes these apps. Turn it off to record only what you pick.',
        })
      );
    }

    children.push(el('div', { class: 'popover-title', text: 'Input devices' }));
    if (inputRows.length > 0) children.push(...inputRows.map(sourceRow));
    else children.push(el('p', { class: 'popover-empty', text: 'No microphones or other input devices were found.' }));

    popover.replaceChildren(...children);
  }

  async function refreshDevices() {
    if (!ctx.state.engineReady) return;
    devices = await ctx.engine.listInputs();
    render();
  }

  async function refreshApps() {
    try {
      apps = await window.echo.listApps();
      // EchoClip (and Electron while developing) show up because the player uses the sound device.
      apps = apps.filter((a) => !/^(EchoClip|electron)\.exe$/i.test(a.exe));
    } catch (err) {
      console.warn('Could not list apps', err);
      apps = [];
    }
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
      refreshApps();
    }
  }

  button.addEventListener('click', () => setOpen(!open));
  document.addEventListener('pointerdown', (event) => {
    if (open && !popover.contains(event.target) && !button.contains(event.target)) setOpen(false);
  });

  return {
    render,
    refreshDevices,
    refreshApps,
    close: () => setOpen(false),
    isOpen: () => open,
  };
}
