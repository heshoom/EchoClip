/* global sampleRate, registerProcessor, AudioWorkletProcessor */

/**
 * Keeps the most recent audio in a ring buffer (interleaved 16-bit stereo) and
 * hands out copies of the last N seconds on request.
 *
 * Time keeps advancing while nothing is connected: silence is written, so
 * "the last 30 seconds" always means 30 seconds of wall-clock time.
 */
class RingRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.allocate(options.processorOptions.seconds);
    this.meterPeak = 0;
    this.meterFrames = 0;
    this.meterInterval = Math.round(sampleRate / 45);
    this.port.onmessage = (event) => this.handle(event.data);
  }

  allocate(seconds) {
    this.capacity = Math.max(1, Math.round(seconds * sampleRate));
    this.ring = new Int16Array(this.capacity * 2);
    this.writePos = 0;
    this.filled = 0;
  }

  /** Copies the newest `frames` frames out of the ring, oldest first. */
  copyLast(frames) {
    const out = new Int16Array(frames * 2);
    let start = this.writePos - frames;
    if (start < 0) start += this.capacity;
    const first = Math.min(frames, this.capacity - start);
    out.set(this.ring.subarray(start * 2, (start + first) * 2), 0);
    if (first < frames) out.set(this.ring.subarray(0, (frames - first) * 2), first * 2);
    return out;
  }

  handle(msg) {
    if (msg.type === 'snapshot') {
      const frames = Math.min(this.filled, Math.round(msg.seconds * sampleRate));
      const out = this.copyLast(frames);
      this.port.postMessage(
        { type: 'snapshot', id: msg.id, pcm: out.buffer, frames, sampleRate },
        [out.buffer]
      );
    } else if (msg.type === 'resize') {
      const newCapacity = Math.max(1, Math.round(msg.seconds * sampleRate));
      if (newCapacity === this.capacity) return;
      const keep = Math.min(this.filled, newCapacity);
      const kept = this.copyLast(keep);
      this.allocate(msg.seconds);
      this.ring.set(kept, 0);
      this.filled = keep;
      this.writePos = keep % this.capacity;
    } else if (msg.type === 'clear') {
      this.writePos = 0;
      this.filled = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    const left = input && input[0];
    const right = left ? input[1] || left : null;
    const frames = left ? left.length : 128;
    const ring = this.ring;
    const capacity = this.capacity;
    let pos = this.writePos;
    let peak = this.meterPeak;

    for (let i = 0; i < frames; i++) {
      let l = 0;
      let r = 0;
      if (left) {
        l = left[i];
        r = right[i];
        const a = Math.abs(l) > Math.abs(r) ? Math.abs(l) : Math.abs(r);
        if (a > peak) peak = a;
      }
      ring[pos * 2] = l >= 1 ? 32767 : l <= -1 ? -32768 : Math.round(l * 32767);
      ring[pos * 2 + 1] = r >= 1 ? 32767 : r <= -1 ? -32768 : Math.round(r * 32767);
      pos++;
      if (pos === capacity) pos = 0;
    }

    this.writePos = pos;
    this.filled = Math.min(capacity, this.filled + frames);
    this.meterPeak = peak;
    this.meterFrames += frames;

    if (this.meterFrames >= this.meterInterval) {
      this.port.postMessage({
        type: 'meter',
        peak: Math.min(1, this.meterPeak),
        filled: this.filled,
        capacity,
      });
      this.meterPeak = 0;
      this.meterFrames = 0;
    }
    return true;
  }
}

registerProcessor('ring-recorder', RingRecorder);
