'use strict';

const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LIST_TIMEOUT_MS = 4000;

/**
 * Where the audio helper lives. In development it sits next to the source;
 * in a packaged build it is copied into the resources folder beside the asar.
 */
function helperPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'EchoClipAudio.exe');
  return path.join(__dirname, '..', '..', 'native', 'bin', 'EchoClipAudio.exe');
}

function ensureHelper() {
  const file = helperPath();
  if (!fs.existsSync(file)) {
    throw new Error(
      app.isPackaged
        ? 'The audio helper is missing from this install.'
        : 'The audio helper has not been built. Run npm run helper.'
    );
  }
  return file;
}

/** Apps that currently have audio open: [{ exe, name, path, playing }]. */
function listApps() {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ensureHelper(), ['list'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    const chunks = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Listing apps took too long.'));
    }, LIST_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-1000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `The audio helper exited with code ${code}.`));
        return;
      }
      try {
        const list = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(Array.isArray(list) ? list : []);
      } catch {
        reject(new Error('The audio helper returned something that was not a list of apps.'));
      }
    });
  });
}

/**
 * Keeps one helper process running for every app the user has asked to record.
 * PCM arrives as { exe, pcm: Buffer } on the `onPcm` callback; status changes
 * as { exe, state, message? } on `onStatus`.
 */
class AppsCapture {
  constructor({ onPcm, onStatus }) {
    this.onPcm = onPcm;
    this.onStatus = onStatus;
    /** exe -> { child, state, message, sampleRate } */
    this.running = new Map();
    this.wanted = [];
    this.sampleRate = 48000;
    this.listening = false;
  }

  /** Makes the running helpers match `apps` ([{exe, name, gain}]) while listening. */
  apply({ listening, apps, sampleRate }) {
    this.listening = listening;
    this.wanted = listening ? apps.map((a) => a.exe) : [];
    if (sampleRate) this.sampleRate = sampleRate;

    for (const exe of [...this.running.keys()]) {
      if (!this.wanted.includes(exe)) this.stop(exe);
    }
    for (const exe of this.wanted) {
      if (!this.running.has(exe)) this.start(exe);
    }
  }

  start(exe) {
    let child;
    try {
      child = spawn(ensureHelper(), ['capture', String(this.sampleRate), exe], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.onStatus({ exe, state: 'error', message: err.message });
      return;
    }

    const entry = { child, state: 'waiting', message: null, sampleRate: this.sampleRate };
    this.running.set(exe, entry);
    this.onStatus({ exe, state: 'waiting' });

    // The helper writes packets: uint32 processId, uint32 byteCount, then PCM.
    // A packet can be split across several stdout chunks, so leftovers are kept.
    let leftover = Buffer.alloc(0);
    child.stdout.on('data', (chunk) => {
      leftover = Buffer.concat([leftover, chunk]);
      while (leftover.length >= 8) {
        const bytes = leftover.readUInt32LE(4);
        if (leftover.length < 8 + bytes) break;
        // Copy just this packet's audio so the leftover buffer can move on.
        const pcm = Buffer.from(leftover.subarray(8, 8 + bytes));
        leftover = leftover.subarray(8 + bytes);
        if (bytes > 0) this.onPcm({ exe, pcm });
      }
    });

    let stderrLine = '';
    child.stderr.on('data', (d) => {
      stderrLine += d.toString();
      let newline;
      while ((newline = stderrLine.indexOf('\n')) >= 0) {
        const line = stderrLine.slice(0, newline).trim();
        stderrLine = stderrLine.slice(newline + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          entry.state = msg.state || entry.state;
          entry.message = msg.message || null;
          this.onStatus({ exe, state: entry.state, message: entry.message });
        } catch {
          // Ignore noise that is not a status line.
        }
      }
    });

    child.on('error', (err) => {
      if (this.running.get(exe) !== entry) return;
      this.running.delete(exe);
      this.onStatus({ exe, state: 'error', message: err.message });
    });

    child.on('exit', () => {
      if (this.running.get(exe) !== entry) return;
      this.running.delete(exe);
      // Restart if the user still wants this app and we didn't stop it ourselves.
      if (this.wanted.includes(exe)) {
        this.onStatus({ exe, state: 'waiting' });
        setTimeout(() => {
          if (this.wanted.includes(exe) && !this.running.has(exe)) this.start(exe);
        }, 1000);
      }
    });
  }

  stop(exe) {
    const entry = this.running.get(exe);
    if (!entry) return;
    this.running.delete(exe);
    try {
      // Closing stdin is the signal the helper waits for.
      entry.child.stdin.end();
    } catch {
      /* already gone */
    }
    // Give it a moment to exit cleanly, then force it.
    setTimeout(() => {
      try {
        if (!entry.child.killed) entry.child.kill();
      } catch {
        /* already gone */
      }
    }, 500);
  }

  stopAll() {
    this.wanted = [];
    for (const exe of [...this.running.keys()]) this.stop(exe);
  }

  /** The status the UI shows for each selected app. */
  statuses() {
    const out = {};
    for (const [exe, entry] of this.running) {
      out[exe] = { state: entry.state, message: entry.message };
    }
    return out;
  }
}

module.exports = { AppsCapture, listApps, helperPath };
