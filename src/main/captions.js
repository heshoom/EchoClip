'use strict';

/** Speech models the user can pick between. Both run locally. */
const CAPTION_MODELS = {
  base: { label: 'Fast', repo: 'onnx-community/whisper-base', megabytes: 76 },
  small: { label: 'More accurate', repo: 'onnx-community/whisper-small', megabytes: 240 },
};

const CAPTION_LANGUAGES = [
  ['auto', 'Detect automatically'],
  ['en', 'English'],
  ['es', 'Spanish'],
  ['pt', 'Portuguese'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['nl', 'Dutch'],
  ['sv', 'Swedish'],
  ['pl', 'Polish'],
  ['ru', 'Russian'],
  ['uk', 'Ukrainian'],
  ['tr', 'Turkish'],
  ['ar', 'Arabic'],
  ['hi', 'Hindi'],
  ['id', 'Indonesian'],
  ['vi', 'Vietnamese'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
].map(([id, label]) => ({ id, label }));

const pad = (n, width = 2) => String(n).padStart(width, '0');

/** 3.5 -> "00:00:03,500" (SRT) or "00:00:03.500" (WebVTT) */
function timestamp(seconds, separator) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(ms % 1000, 3)}`;
}

/** Renders caption segments as an .srt, .vtt or .txt file body. */
function formatCaptions(segments, kind) {
  if (kind === 'txt') return `${segments.map((s) => s.text).join('\r\n')}\r\n`;
  if (kind === 'vtt') {
    const cues = segments.map((s) => `${timestamp(s.start, '.')} --> ${timestamp(s.end, '.')}\n${s.text}`);
    return `WEBVTT\n\n${cues.join('\n\n')}\n`;
  }
  const cues = segments.map(
    (s, i) => `${i + 1}\r\n${timestamp(s.start, ',')} --> ${timestamp(s.end, ',')}\r\n${s.text}`
  );
  return `${cues.join('\r\n\r\n')}\r\n`;
}

module.exports = { CAPTION_MODELS, CAPTION_LANGUAGES, formatCaptions };
