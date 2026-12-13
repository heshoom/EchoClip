const RAW_AUDIO = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

function describe(err) {
  if (err && err.name === 'NotAllowedError') return 'Windows blocked access to this audio source.';
  if (err && (err.name === 'NotFoundError' || err.name === 'OverconstrainedError')) return 'Not connected.';
  if (err && err.name === 'NotReadableError') return 'In use by another app, or unavailable.';
  return (err && err.message) || 'Unknown audio error.';
}

/**
 * Owns the audio graph. System audio and any number of input devices
 * (microphones, line-in, virtual cables...) are mixed into a worklet that
 * keeps the most recent audio in memory.
 *
 * Events: `meter` ({ peak, filledSeconds, capacitySeconds }), `status`, `devices`.
 */
export class CaptureEngine extends EventTarget {
  constructor() {
    super();
    this.ctx = null;
    this.node = null;
    this.config = null;
    this.system = { stream: null, source: null, error: null };
    /** Input devices that are wanted: id -> { stream, source, gain, error } */
    this.inputs = new Map();
    /** Per-app capture status from the main process: exe -> { state, message } */
    this.apps = new Map();
    this.filledSeconds = 0;
    this.capacitySeconds = 0;
    this.pending = new Map();
    this.seq = 0;
    this.queue = Promise.resolve();
    this.restartTimer = 0;
  }

  get sampleRate() {
    return this.ctx.sampleRate;
  }

  async init(bufferSeconds) {
    this.ctx = new AudioContext({ latencyHint: 'playback' });
    await this.ctx.audioWorklet.addModule('recorder-worklet.js');

    this.node = new AudioWorkletNode(this.ctx, 'ring-recorder', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { seconds: bufferSeconds },
    });
    this.capacitySeconds = bufferSeconds;
    this.node.port.onmessage = (event) => this.onWorkletMessage(event.data);

    this.systemGain = this.ctx.createGain();
    this.systemGain.connect(this.node);

    // The worklet only runs while it leads to the output, so route it there
    // through a muted gain. Nothing captured is ever played back.
    const silent = this.ctx.createGain();
    silent.gain.value = 0;
    this.node.connect(silent);
    silent.connect(this.ctx.destination);

    navigator.mediaDevices.addEventListener('devicechange', () => {
      this.dispatchEvent(new Event('devices'));
      // The default output may have changed, or an input may have been plugged
      // back in: reopen system audio and retry any input that isn't running.
      if (this.config && this.config.listening) this.refreshSoon();
    });

    // Per-app audio arrives from the main process (a small helper records it)
    // and is mixed into the ring buffer through the worklet.
    window.echo.onAppPcm(({ exe, pcm }) => this.injectAppPcm(exe, pcm));
    window.echo.onAppStatus((status) => {
      this.apps.set(status.exe, { state: status.state, message: status.message || null });
      this.emitStatus();
    });
  }

  /**
   * Applies the right level and hands samples to the worklet.
   * `exe` is an app name, or `__system__` for exclude-self system audio.
   */
  injectAppPcm(exe, pcm) {
    if (!this.node || !this.config || !this.config.listening) return;
    let gain = 1;
    if (exe === '__system__') {
      if (!this.config.captureSystem || !this.config.excludeOwnPlayback) return;
      gain = this.config.systemGain;
    } else {
      const app = this.config.apps.find((a) => a.exe === exe);
      if (!app) return;
      gain = app.gain;
    }
    const samples = new Int16Array(pcm);
    if (gain !== 1) {
      for (let i = 0; i < samples.length; i++) {
        const v = Math.round(samples[i] * gain);
        samples[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      }
    }
    this.node.port.postMessage({ type: 'inject', pcm: samples.buffer }, [samples.buffer]);
  }

  onWorkletMessage(msg) {
    if (msg.type === 'meter') {
      this.filledSeconds = msg.filled / this.sampleRate;
      this.capacitySeconds = msg.capacity / this.sampleRate;
      this.dispatchEvent(
        new CustomEvent('meter', {
          detail: {
            peak: msg.peak,
            filledSeconds: this.filledSeconds,
            capacitySeconds: this.capacitySeconds,
          },
        })
      );
    } else if (msg.type === 'snapshot') {
      const resolve = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (resolve) {
        resolve({ pcm: new Int16Array(msg.pcm), frames: msg.frames, sampleRate: msg.sampleRate, channels: 2 });
      }
    }
  }

  enqueue(task) {
    this.queue = this.queue.then(task).catch((err) => console.error(err));
    return this.queue;
  }

  /**
   * Makes the running capture match `config`:
   * { listening, captureSystem, excludeOwnPlayback, systemGain,
   *   inputs: [{ id, gain }], apps: [{ exe, gain }] }.
   * Safe to call as often as needed.
   */
  apply(config) {
    this.config = {
      ...config,
      apps: Array.isArray(config.apps) ? config.apps.map((a) => ({ ...a })) : [],
    };
    return this.enqueue(() => this.reconcile());
  }

  retry() {
    return this.enqueue(() => this.reconcile());
  }

  async reconcile() {
    const c = this.config;
    this.systemGain.gain.value = c.systemGain;
    // Chromium loopback when we are allowed to hear ourselves; otherwise the
    // helper records system audio with EchoClip left out.
    const useChromiumSystem = c.captureSystem && !c.excludeOwnPlayback;
    const useExcludeSystem = c.captureSystem && c.excludeOwnPlayback;

    if (!c.listening) {
      this.stopSystem();
      for (const id of [...this.inputs.keys()]) this.stopInput(id);
      await window.echo.applyApps({ listening: false, apps: [], sampleRate: this.sampleRate, systemExclude: false });
      this.apps.clear();
      if (this.ctx.state === 'running') await this.ctx.suspend();
      // Pausing drops what was buffered, so a later clip never reaches back past the pause.
      this.node.port.postMessage({ type: 'clear' });
      this.filledSeconds = 0;
      this.emitStatus();
      return;
    }

    if (this.ctx.state !== 'running') await this.ctx.resume();

    if (!useChromiumSystem) this.stopSystem();
    else if (!this.system.stream) await this.startSystem();

    const wanted = new Map(c.inputs.map((input) => [input.id, input]));
    for (const id of [...this.inputs.keys()]) {
      if (!wanted.has(id)) this.stopInput(id);
    }
    for (const [id, input] of wanted) {
      let entry = this.inputs.get(id);
      if (!entry || !entry.stream) entry = await this.startInput(id);
      if (entry.gain) entry.gain.gain.value = input.gain;
    }

    // Drop status for apps that are no longer selected.
    const selected = new Set(c.apps.map((a) => a.exe));
    selected.add('__system__');
    for (const exe of [...this.apps.keys()]) {
      if (!selected.has(exe)) this.apps.delete(exe);
    }
    await window.echo.applyApps({
      listening: true,
      apps: c.apps,
      sampleRate: this.sampleRate,
      systemExclude: useExcludeSystem,
    });
    this.emitStatus();
  }

  emitStatus() {
    this.dispatchEvent(new Event('status'));
  }

  async startSystem() {
    try {
      // The main process answers this request with the system's loopback audio.
      const stream = await navigator.mediaDevices.getDisplayMedia({ audio: RAW_AUDIO, video: true });
      for (const track of stream.getVideoTracks()) {
        track.stop();
        stream.removeTrack(track);
      }
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('Windows did not provide a system audio stream.');
      track.addEventListener('ended', () => {
        if (this.system.stream === stream) this.refreshSoon();
      });
      const source = this.ctx.createMediaStreamSource(stream);
      source.connect(this.systemGain);
      this.system = { stream, source, error: null };
    } catch (err) {
      this.system = { stream: null, source: null, error: describe(err) };
    }
  }

  stopSystem() {
    if (this.system.stream) {
      this.system.stream.getTracks().forEach((t) => t.stop());
      this.system.source.disconnect();
    }
    this.system = { stream: null, source: null, error: null };
  }

  /** Reopens system audio and retries inputs shortly, coalescing bursts of device events. */
  refreshSoon() {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.enqueue(async () => {
        this.stopSystem();
        await this.reconcile();
      });
    }, 800);
  }

  async startInput(id) {
    let entry;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...RAW_AUDIO, deviceId: { exact: id } },
      });
      stream.getAudioTracks()[0].addEventListener('ended', () => {
        const current = this.inputs.get(id);
        if (!current || current.stream !== stream) return;
        current.source.disconnect();
        current.gain.disconnect();
        this.inputs.set(id, { stream: null, source: null, gain: null, error: 'Not connected.' });
        this.emitStatus();
      });
      const source = this.ctx.createMediaStreamSource(stream);
      const gain = this.ctx.createGain();
      source.connect(gain);
      gain.connect(this.node);
      entry = { stream, source, gain, error: null };
    } catch (err) {
      entry = { stream: null, source: null, gain: null, error: describe(err) };
    }
    this.inputs.set(id, entry);
    return entry;
  }

  stopInput(id) {
    const entry = this.inputs.get(id);
    if (entry && entry.stream) {
      entry.stream.getTracks().forEach((t) => t.stop());
      entry.source.disconnect();
      entry.gain.disconnect();
    }
    this.inputs.delete(id);
  }

  /** Resolves with the most recent `seconds` of audio (less if not that much is buffered). */
  snapshot(seconds) {
    return new Promise((resolve) => {
      const id = ++this.seq;
      this.pending.set(id, resolve);
      this.node.port.postMessage({ type: 'snapshot', id, seconds });
    });
  }

  resize(seconds) {
    this.node.port.postMessage({ type: 'resize', seconds });
  }

  /** Every audio input Windows knows about: [{ id, label, isDefault }]. */
  async listInputs() {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    // Chromium lists the Windows default twice: once as "Default - <name>" and once as itself.
    const fallback = all.find((d) => d.deviceId === 'default');
    const defaultLabel = fallback ? fallback.label.replace(/^Default - /, '') : '';
    return all
      .filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d, i) => ({
        id: d.deviceId,
        label: d.label || `Input ${i + 1}`,
        isDefault: Boolean(defaultLabel) && d.label === defaultLabel,
      }));
  }
}
