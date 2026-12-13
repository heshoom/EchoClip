'use strict';

const { app } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LIST_TIMEOUT_MS = 4000;
const SYSTEM_KEY = '__system__';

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
 * Keeps helper processes running for per-app capture and, optionally, for
 * system audio that excludes EchoClip's own playback.
 *
 * PCM arrives as { exe, pcm: Buffer } on `onPcm` (`exe` is `__system__` for
 * the exclude-self system stream). Status changes arrive on `onStatus`.
 */
class AppsCapture {
  constructor({ onPcm, onStatus }) {
    this.onPcm = onPcm;
    this.onStatus = onStatus;
    /** key -> { child, state, message, sampleRate } */
    this.running = new Map();
    this.wantedApps = [];
    this.systemExclude = false;
    this.sampleRate = 48000;
    this.listening = false;
  }

  /**
   * Makes the running helpers match the request.
   * { listening, apps: [{exe}], sampleRate, systemExclude: boolean }
   */
  apply({ listening, apps, sampleRate, systemExclude }) {
    this.listening = listening;
    this.wantedApps = listening ? (apps || []).map((a) => a.exe) : [];
    this.systemExclude = Boolean(listening && systemExclude);
    if (sampleRate) this.sampleRate = sampleRate;

    for (const key of [...this.running.keys()]) {
      if (key === SYSTEM_KEY) {
        if (!this.systemExclude) this.stop(key);
      } else if (!this.wantedApps.includes(key)) {
        this.stop(key);
      }
    }
    for (const exe of this.wantedApps) {
      if (!this.running.has(exe)) this.startApp(exe);
    }
    if (this.systemExclude && !this.running.has(SYSTEM_KEY)) this.startSystemExclude();
  }

  startApp(exe) {
    this.spawnHelper(exe, ['capture', String(this.sampleRate), exe], () => this.wantedApps.includes(exe));
  }

  startSystemExclude() {
    // process.pid is the main process; renderers are its children, so excluding
    // this tree leaves EchoClip's own playback out of system audio.
    this.spawnHelper(SYSTEM_KEY, ['capture-exclude', String(this.sampleRate), String(process.pid)], () => this.systemExclude);
  }

  spawnHelper(key, args, stillWanted) {
    let child;
    try {
      child = spawn(ensureHelper(), args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.onStatus({ exe: key, state: 'error', message: err.message });
      return;
    }

    const entry = { child, state: 'waiting', message: null, sampleRate: this.sampleRate };
    this.running.set(key, entry);
    this.onStatus({ exe: key, state: 'waiting' });

    let leftover = Buffer.alloc(0);
    child.stdout.on('data', (chunk) => {
      leftover = Buffer.concat([leftover, chunk]);
      while (leftover.length >= 8) {
        const bytes = leftover.readUInt32LE(4);
        if (leftover.length < 8 + bytes) break;
        const pcm = Buffer.from(leftover.subarray(8, 8 + bytes));
        leftover = leftover.subarray(8 + bytes);
        if (bytes > 0) this.onPcm({ exe: key, pcm });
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
          this.onStatus({ exe: key, state: entry.state, message: entry.message });
        } catch {
          /* ignore */
        }
      }
    });

    child.on('error', (err) => {
      if (this.running.get(key) !== entry) return;
      this.running.delete(key);
      this.onStatus({ exe: key, state: 'error', message: err.message });
    });

    child.on('exit', () => {
      if (this.running.get(key) !== entry) return;
      this.running.delete(key);
      if (stillWanted()) {
        this.onStatus({ exe: key, state: 'waiting' });
        setTimeout(() => {
          if (!stillWanted() || this.running.has(key)) return;
          if (key === SYSTEM_KEY) this.startSystemExclude();
          else this.startApp(key);
        }, 1000);
      }
    });
  }

  stop(key) {
    const entry = this.running.get(key);
    if (!entry) return;
    this.running.delete(key);
    try {
      entry.child.stdin.end();
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        if (!entry.child.killed) entry.child.kill();
      } catch {
        /* already gone */
      }
    }, 500);
  }

  stopAll() {
    this.wantedApps = [];
    this.systemExclude = false;
    for (const key of [...this.running.keys()]) this.stop(key);
  }

  statuses() {
    const out = {};
    for (const [exe, entry] of this.running) {
      out[exe] = { state: entry.state, message: entry.message };
    }
    return out;
  }
}

module.exports = { AppsCapture, listApps, helperPath, SYSTEM_KEY };
