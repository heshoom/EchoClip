'use strict';

// Runs in an Electron utility process so that speech recognition, which is
// CPU-heavy, never stalls audio capture or the window.
//
// Messages in:  { type: 'transcribe', jobId, file, modelId, language, modelsDir, ffmpegPath }
// Messages out: { type: 'progress', jobId, stage, progress }
//               { type: 'result', jobId, language, segments }
//               { type: 'error', jobId, message }

const { spawn } = require('child_process');

const SAMPLE_RATE = 16000; // what Whisper expects
const WINDOW_SECONDS = 30;
const STRIDE_SECONDS = 5;

let transformers = null;
let loaded = null; // { modelId, asr }

const post = (message) => process.parentPort.postMessage(message);

/** Decodes any audio file to mono 16 kHz float samples. */
function decode(ffmpegPath, file) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      ['-v', 'error', '-i', file, '-vn', '-f', 'f32le', '-ac', '1', '-ar', String(SAMPLE_RATE), 'pipe:1'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-1000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
        return;
      }
      const bytes = Buffer.concat(chunks);
      const samples = new Float32Array(Math.floor(bytes.length / 4));
      // Copy rather than alias: a Buffer's memory isn't guaranteed to be 4-byte aligned.
      Buffer.from(samples.buffer).set(bytes.subarray(0, samples.length * 4));
      resolve(samples);
    });
  });
}

async function loadModel(jobId, modelId, modelsDir) {
  if (loaded && loaded.modelId === modelId) return loaded.asr;
  loaded = null; // only ever keep one model in memory

  transformers = transformers || require('@huggingface/transformers');
  transformers.env.cacheDir = modelsDir;
  try {
    const asr = await transformers.pipeline('automatic-speech-recognition', modelId, {
      dtype: 'q8',
      device: 'cpu',
      progress_callback: (p) => {
        if (p.status === 'progress_total' && Number.isFinite(p.progress)) {
          post({ type: 'progress', jobId, stage: 'model', progress: p.progress / 100 });
        }
      },
    });
    loaded = { modelId, asr };
    return asr;
  } catch (err) {
    throw new Error(
      `The speech model couldn't be loaded. It is downloaded the first time it is used, so check your internet connection. (${err.message})`
    );
  }
}

/** Asks the model which language the first 30 seconds are spoken in. */
async function detectLanguage(asr, audio) {
  try {
    const config = asr.model.generation_config;
    const { input_features } = await asr.processor(audio.subarray(0, SAMPLE_RATE * WINDOW_SECONDS));
    const start = new transformers.Tensor('int64', BigInt64Array.from([BigInt(config.decoder_start_token_id)]), [1, 1]);
    const { logits } = await asr.model({ input_features, decoder_input_ids: start });
    let best = 'en';
    let bestScore = -Infinity;
    for (const [token, id] of Object.entries(config.lang_to_id)) {
      if (logits.data[id] > bestScore) {
        bestScore = logits.data[id];
        best = token.replace(/[<|>]/g, '');
      }
    }
    return best;
  } catch {
    return 'en';
  }
}

async function transcribe({ jobId, file, modelId, language, modelsDir, ffmpegPath }) {
  post({ type: 'progress', jobId, stage: 'model', progress: null });
  const asr = await loadModel(jobId, modelId, modelsDir);

  post({ type: 'progress', jobId, stage: 'transcribing', progress: 0 });
  const audio = await decode(ffmpegPath, file);
  const seconds = audio.length / SAMPLE_RATE;
  if (seconds < 0.2) return { language: language === 'auto' ? 'en' : language, segments: [] };

  const spoken = language === 'auto' ? await detectLanguage(asr, audio) : language;

  // Long audio is processed in overlapping 30 second windows; report each one as it finishes.
  const windows =
    seconds <= WINDOW_SECONDS ? 1 : Math.ceil((seconds - 2 * STRIDE_SECONDS) / (WINDOW_SECONDS - 2 * STRIDE_SECONDS));
  let finished = 0;
  const streamer = new transformers.WhisperTextStreamer(asr.tokenizer, {
    skip_prompt: true,
    on_finalize: () => {
      finished++;
      post({ type: 'progress', jobId, stage: 'transcribing', progress: Math.min(0.97, finished / windows) });
    },
  });

  const output = await asr(audio, {
    chunk_length_s: WINDOW_SECONDS,
    stride_length_s: STRIDE_SECONDS,
    return_timestamps: true,
    language: spoken,
    task: 'transcribe',
    streamer,
  });

  const segments = [];
  for (const chunk of output.chunks || []) {
    const text = String(chunk.text || '').replace(/\s+/g, ' ').trim();
    if (!text || /^\[\s*BLANK_AUDIO\s*\]$/i.test(text)) continue;
    const start = Number(chunk.timestamp[0]);
    if (!Number.isFinite(start)) continue;
    let end = Number(chunk.timestamp[1]);
    if (!Number.isFinite(end) || end > seconds) end = seconds;
    if (end <= start) end = Math.min(seconds, start + 2);
    segments.push({ start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, text });
  }
  return { language: spoken, segments };
}

process.parentPort.on('message', async ({ data }) => {
  if (!data || data.type !== 'transcribe') return;
  try {
    post({ type: 'result', jobId: data.jobId, ...(await transcribe(data)) });
  } catch (err) {
    post({ type: 'error', jobId: data.jobId, message: (err && err.message) || String(err) });
  }
});
