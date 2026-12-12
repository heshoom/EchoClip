'use strict';

const { app, utilityProcess } = require('electron');
const path = require('path');
const { ffmpegPath } = require('./encoder');

const WORKER = path.join(__dirname, 'transcribe-worker.js');
const IDLE_MS = 2 * 60 * 1000;
const CANCELLED = 'cancelled';

/**
 * Runs caption jobs one at a time in a background process.
 *
 * The process is started on first use and shut down after a couple of idle
 * minutes, because a loaded speech model holds a few hundred MB of memory.
 */
class Transcriber {
  constructor({ onProgress }) {
    this.onProgress = onProgress;
    this.modelsDir = process.env.ECHOCLIP_MODELS_DIR || path.join(app.getPath('userData'), 'models');
    this.child = null;
    this.active = null; // { jobId, child, resolve, reject, cancelled }
    this.queued = new Set();
    this.cancelledWhileQueued = new Set();
    this.queue = Promise.resolve();
    this.idleTimer = null;
  }

  /**
   * Resolves with { language, segments }. Rejects with Error('cancelled') if cancelled.
   * `getRequest` returns { file, modelId, language }; it is called when the job
   * actually starts, because the clip may be renamed while it waits its turn.
   */
  transcribe(jobId, getRequest) {
    this.queued.add(jobId);
    const job = this.queue.then(() => this.run(jobId, getRequest));
    this.queue = job.catch(() => {});
    return job;
  }

  run(jobId, getRequest) {
    this.queued.delete(jobId);
    if (this.cancelledWhileQueued.delete(jobId)) return Promise.reject(new Error(CANCELLED));
    clearTimeout(this.idleTimer);

    return new Promise((resolve, reject) => {
      const request = getRequest();
      const child = this.ensureWorker();
      this.active = { jobId, child, resolve, reject, cancelled: false };
      child.postMessage({
        type: 'transcribe',
        jobId,
        ...request,
        modelsDir: this.modelsDir,
        ffmpegPath: ffmpegPath(),
      });
    }).finally(() => {
      this.active = null;
      this.idleTimer = setTimeout(() => this.stopWorker(), IDLE_MS);
    });
  }

  ensureWorker() {
    if (this.child) return this.child;
    const child = utilityProcess.fork(WORKER, [], {
      serviceName: 'EchoClip captions',
      stdio: app.isPackaged ? 'ignore' : 'inherit',
    });

    child.on('message', (message) => {
      const job = this.active;
      if (!job || job.child !== child || message.jobId !== job.jobId) return;
      if (message.type === 'progress') this.onProgress(job.jobId, message.stage, message.progress);
      else if (message.type === 'result') job.resolve({ language: message.language, segments: message.segments });
      else if (message.type === 'error') job.reject(new Error(message.message));
    });

    child.on('exit', () => {
      if (this.child === child) this.child = null;
      const job = this.active;
      if (job && job.child === child) {
        job.reject(new Error(job.cancelled ? CANCELLED : 'The caption engine stopped unexpectedly.'));
      }
    });

    this.child = child;
    return child;
  }

  /** Stops a running job by ending the worker, or drops a queued one. */
  cancel(jobId) {
    if (this.active && this.active.jobId === jobId) {
      this.active.cancelled = true;
      this.stopWorker();
    } else if (this.queued.has(jobId)) {
      this.cancelledWhileQueued.add(jobId);
    }
  }

  stopWorker() {
    clearTimeout(this.idleTimer);
    if (this.child) this.child.kill();
  }
}

module.exports = { Transcriber };
