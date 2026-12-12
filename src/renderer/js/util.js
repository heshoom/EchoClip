export const $ = (selector, root = document) => root.querySelector(selector);

/** 75 -> "1:15" */
export function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** 75.26 -> "1:15.3", for places where tenths of a second matter */
export function fmtPrecise(seconds) {
  const tenths = Math.max(0, Math.round((seconds || 0) * 10));
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}.${tenths % 10}`;
}

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** 30 -> "30s", 120 -> "2m", 90 -> "1m 30s" */
export function fmtLength(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

export function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fmtDate(timestamp) {
  const date = new Date(timestamp);
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}, ${time}`;
}

/** Reduces interleaved 16-bit stereo PCM to `buckets` peak values between 0 and 1. */
export function computePeaks(pcm, frames, buckets) {
  const count = Math.max(1, Math.min(buckets, frames));
  const peaks = new Array(count).fill(0);
  for (let b = 0; b < count; b++) {
    const start = Math.floor((b * frames) / count);
    const end = Math.max(start + 1, Math.floor(((b + 1) * frames) / count));
    let peak = 0;
    for (let i = start * 2; i < end * 2; i++) {
      const v = pcm[i] < 0 ? -pcm[i] : pcm[i];
      if (v > peak) peak = v;
    }
    peaks[b] = Math.min(1, peak / 32767);
  }
  return peaks;
}

export function debounce(fn, ms) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/** Electron prefixes errors that cross IPC; show only the real message. */
export function errorMessage(err) {
  const raw = (err && err.message) || String(err);
  return raw.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}

/** Creates an element: el('div', { class: 'x', text: 'hi' }, child, child) */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) {
    if (child) node.append(child);
  }
  return node;
}
