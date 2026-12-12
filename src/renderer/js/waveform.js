const ACCENT_1 = '#ff6b4a';
const ACCENT_2 = '#ffb23f';

/** Sizes the canvas backing store for the display's pixel density and clears it. */
function prepare(canvas, cssWidth, cssHeight) {
  const dpr = window.devicePixelRatio || 1;
  const w = cssWidth || canvas.clientWidth;
  const h = cssHeight || canvas.clientHeight;
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/** Perceptual scaling so quiet audio is still visible. */
const shape = (peak) => Math.pow(peak, 0.65);

/**
 * Draws a static bar waveform. Bars before `progress` (0..1) use the accent
 * gradient; the rest are dimmed. Pass `progress: 1` for a fully lit waveform.
 */
export function drawWaveform(canvas, peaks, options = {}) {
  const { progress = 0, barWidth = 2, gap = 2, width, height, dim = 'rgba(255,255,255,0.16)' } = options;
  const { ctx, w, h } = prepare(canvas, width, height);
  if (w === 0 || h === 0) return;

  const step = barWidth + gap;
  const count = Math.max(1, Math.floor((w + gap) / step));
  const mid = h / 2;
  const lit = ctx.createLinearGradient(0, 0, w, 0);
  lit.addColorStop(0, ACCENT_1);
  lit.addColorStop(1, ACCENT_2);

  for (let i = 0; i < count; i++) {
    let peak = 0;
    if (peaks.length > 0) {
      const a = Math.floor((i * peaks.length) / count);
      const b = Math.max(a + 1, Math.floor(((i + 1) * peaks.length) / count));
      for (let j = a; j < b && j < peaks.length; j++) peak = Math.max(peak, peaks[j]);
    }
    const half = Math.max(1, shape(peak) * (mid - 1));
    ctx.fillStyle = (i + 0.5) / count <= progress ? lit : dim;
    ctx.beginPath();
    ctx.roundRect(i * step, mid - half, barWidth, half * 2, barWidth / 2);
    ctx.fill();
  }
}

/** The scrolling live waveform in the header: newest audio enters from the right. */
export class LiveMeter {
  constructor(canvas) {
    this.canvas = canvas;
    this.history = new Float32Array(512);
    this.head = 0;
    this.pendingPeak = 0;
    this.pendingCount = 0;
    this.lastPush = performance.now();
    this.interval = 45;
    this.active = true;
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
  }

  /** Feed one meter reading. Two readings are merged into each bar. */
  push(peak) {
    this.pendingPeak = Math.max(this.pendingPeak, peak);
    if (++this.pendingCount < 2) return;
    this.history[this.head] = this.pendingPeak;
    this.head = (this.head + 1) % this.history.length;
    this.pendingPeak = 0;
    this.pendingCount = 0;
    const now = performance.now();
    this.interval = this.interval * 0.9 + Math.min(200, now - this.lastPush) * 0.1;
    this.lastPush = now;
  }

  setActive(active) {
    this.active = active;
    if (!active) this.history.fill(0);
  }

  frame() {
    if (!document.hidden) this.draw();
    requestAnimationFrame(this.frame);
  }

  draw() {
    const { ctx, w, h } = prepare(this.canvas);
    if (w === 0 || h === 0) return;

    const barWidth = 3;
    const step = 6;
    const mid = h / 2;
    const count = Math.min(this.history.length - 1, Math.ceil(w / step) + 1);
    // Slide bars smoothly between meter readings instead of jumping a full step.
    const slide = this.active ? Math.min(1, (performance.now() - this.lastPush) / this.interval) : 1;

    if (this.active) {
      const fill = ctx.createLinearGradient(0, 0, w, 0);
      fill.addColorStop(0, 'rgba(255,107,74,0)');
      fill.addColorStop(0.3, 'rgba(255,107,74,0.55)');
      fill.addColorStop(1, ACCENT_2);
      ctx.fillStyle = fill;
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
    }

    for (let k = 0; k < count; k++) {
      const index = (this.head - 1 - k + this.history.length * 2) % this.history.length;
      const half = Math.max(1.5, shape(this.history[index]) * (mid - 2));
      const x = w - step * (k + slide);
      ctx.beginPath();
      ctx.roundRect(x, mid - half, barWidth, half * 2, barWidth / 2);
      ctx.fill();
    }
  }
}
