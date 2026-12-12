'use strict';

const { spawn } = require('child_process');
const fs = require('fs');

const BITRATES = [96, 128, 192, 256, 320];

const FORMATS = {
  mp3: {
    label: 'MP3',
    hint: 'Plays everywhere',
    ext: 'mp3',
    lossy: true,
    args: (kbps) => ['-c:a', 'libmp3lame', '-b:a', `${kbps}k`],
  },
  wav: {
    label: 'WAV',
    hint: 'Uncompressed',
    ext: 'wav',
    lossy: false,
    args: () => ['-c:a', 'pcm_s16le'],
  },
  flac: {
    label: 'FLAC',
    hint: 'Lossless, smaller',
    ext: 'flac',
    lossy: false,
    args: () => ['-c:a', 'flac', '-compression_level', '8'],
  },
  ogg: {
    label: 'OGG',
    hint: 'Vorbis',
    ext: 'ogg',
    lossy: true,
    args: (kbps) => ['-c:a', 'libvorbis', '-b:a', `${kbps}k`],
  },
  opus: {
    label: 'Opus',
    hint: 'Small files',
    ext: 'opus',
    lossy: true,
    args: (kbps) => ['-c:a', 'libopus', '-b:a', `${kbps}k`],
  },
  m4a: {
    label: 'M4A',
    hint: 'AAC',
    ext: 'm4a',
    lossy: true,
    args: (kbps) => ['-c:a', 'aac', '-b:a', `${kbps}k`, '-movflags', '+faststart'],
  },
};

const FORMAT_LIST = Object.entries(FORMATS).map(([id, f]) => ({
  id,
  label: f.label,
  hint: f.hint,
  ext: f.ext,
  lossy: f.lossy,
}));

let cachedFfmpegPath = null;

/** Bundled ffmpeg when available, otherwise whatever `ffmpeg` is on PATH. */
function ffmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;
  let bundled = null;
  try {
    bundled = require('ffmpeg-static');
  } catch {
    bundled = null;
  }
  if (bundled) {
    // Binaries can't be executed from inside the asar archive.
    bundled = bundled.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked');
  }
  cachedFfmpegPath = bundled && fs.existsSync(bundled) ? bundled : 'ffmpeg';
  return cachedFfmpegPath;
}

function run(args) {
  const proc = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  const done = new Promise((resolve, reject) => {
    proc.on('error', (err) => {
      reject(new Error(err.code === 'ENOENT' ? 'ffmpeg was not found' : err.message));
    });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split(/\r?\n/).pop() || `ffmpeg exited with code ${code}`));
    });
  });
  // Callers may never await `done` if a write fails first; don't crash on that.
  done.catch(() => {});
  return { proc, done };
}

/**
 * Streams raw 16-bit little-endian PCM into ffmpeg and encodes it to `outPath`.
 */
function encodeFromPcm({ outPath, format, bitrate, sampleRate, channels }) {
  const fmt = FORMATS[format];
  if (!fmt) throw new Error(`Unknown format: ${format}`);
  const { proc, done } = run([
    '-f', 's16le',
    '-ar', String(sampleRate),
    '-ac', String(channels),
    '-i', 'pipe:0',
    ...fmt.args(bitrate),
    outPath,
  ]);
  let stdinError = null;
  proc.stdin.on('error', (err) => {
    stdinError = err;
  });

  return {
    write(buffer) {
      return new Promise((resolve, reject) => {
        if (stdinError || proc.stdin.destroyed) {
          reject(stdinError || new Error('Encoder stopped unexpectedly'));
          return;
        }
        if (proc.stdin.write(buffer)) resolve();
        else proc.stdin.once('drain', resolve);
      });
    },
    async finish() {
      if (!proc.stdin.destroyed) proc.stdin.end();
      await done;
    },
    abort() {
      proc.kill();
    },
  };
}

/** Re-encodes an existing audio file into another format. */
async function convert(srcPath, outPath, format, bitrate) {
  const fmt = FORMATS[format];
  if (!fmt) throw new Error(`Unknown format: ${format}`);
  const { proc, done } = run(['-i', srcPath, '-vn', ...fmt.args(bitrate), outPath]);
  proc.stdin.on('error', () => {});
  proc.stdin.end();
  await done;
}

/**
 * Writes the part of `srcPath` between `start` and `end` (seconds) to `outPath`.
 * The audio is re-encoded so the cut lands exactly where it was asked for.
 */
async function trim(srcPath, outPath, format, bitrate, start, end) {
  const fmt = FORMATS[format];
  if (!fmt) throw new Error(`Unknown format: ${format}`);
  const { proc, done } = run([
    '-i', srcPath,
    '-vn',
    '-ss', start.toFixed(3),
    '-t', (end - start).toFixed(3),
    ...fmt.args(bitrate || 192),
    outPath,
  ]);
  proc.stdin.on('error', () => {});
  proc.stdin.end();
  await done;
}

/** Decodes a file and returns its duration plus `buckets` waveform peaks (0..1). */
function analyze(file, buckets) {
  const RATE = 8000; // plenty for drawing a waveform
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath(),
      ['-v', 'error', '-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', String(RATE), 'pipe:1'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim().split(/\r?\n/).pop() || `ffmpeg exited with code ${code}`));
        return;
      }
      const pcm = Buffer.concat(chunks);
      const samples = Math.floor(pcm.length / 2);
      const count = Math.max(1, Math.min(buckets, samples));
      const peaks = new Array(count).fill(0);
      for (let b = 0; b < count; b++) {
        const from = Math.floor((b * samples) / count);
        const to = Math.max(from + 1, Math.floor(((b + 1) * samples) / count));
        let peak = 0;
        for (let i = from; i < to && i < samples; i++) {
          const v = Math.abs(pcm.readInt16LE(i * 2));
          if (v > peak) peak = v;
        }
        peaks[b] = Math.round(Math.min(1, peak / 32767) * 1000) / 1000;
      }
      resolve({ duration: samples / RATE, peaks });
    });
  });
}

module.exports = { FORMATS, FORMAT_LIST, BITRATES, ffmpegPath, encodeFromPcm, convert, trim, analyze };
