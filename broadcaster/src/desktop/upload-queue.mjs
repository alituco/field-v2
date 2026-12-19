import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { safeMessage, serverOrigin } from '../agent-client.mjs';
import { uploadRecording } from '../recording-upload.mjs';
import { trustedUploadUrl } from '../desktop-url.mjs';
import { describeGame, matchesGame, grantFor } from './games.mjs';

const stopped = new Set(['PAUSED', 'ATTACHED', 'REJECTED', 'REUPLOAD_REQUESTED', 'ACTION_REQUIRED']);
const processed = new Set(['PROCESSING', 'PENDING_REVIEW', 'REJECTED', 'REUPLOAD_REQUESTED', 'ATTACHED', 'ATTACHING']);
const needsAction = text => Object.assign(new Error(text), { attention: true });

export async function recordingStat(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.nlink !== 1 || !/\.(mkv|mp4|mov)$/i.test(file)) {
    throw needsAction('The original match recording is unavailable. Check the backup drive and file.');
  }
  return { size: stat.size, mtime: stat.mtimeMs, inode: stat.ino };
}

async function fingerprint(job, signal) {
  const hash = createHash('sha256');
  for await (const buffer of createReadStream(job.path, { signal })) hash.update(buffer);
  return hash.digest('hex');
}

async function verify(job) {
  if (job.unverifiedFile || !job.size || !job.mtime) throw needsAction('The file was unavailable when recording stopped. Check the original folder.');
  const stat = await recordingStat(job.path);
  if (stat.size !== job.size || stat.mtime !== job.mtime || (job.inode && job.inode !== stat.inode)) {
    throw needsAction('This file changed after the match. Restore the original recording before retrying.');
  }
}

// A single worker per environment owns transfers. Only full files attested by
// an OBS stop event can enter the queue. A game token cannot pair, stream or
// publish, and is never sent to the TUS upload host.
export class UploadQueue {
  constructor(store, { development = false, fetcher = fetch, upload = uploadRecording, now = Date.now } = {}) {
    this.store = store;
    this.server = serverOrigin(store.value.server, development);
    this.fetcher = fetcher;
    this.upload = upload;
    this.now = now;
    this.active = null;
    this.current = null;
    this.progress = null;
  }

  get jobs() { return this.store.value.jobs || []; }
  get pending() { return this.jobs.some(job => !['PENDING_REVIEW', 'REJECTED', 'ATTACHED', 'ATTACHING'].includes(job.status)); }

  summaries() {
    return this.jobs.map(({ id, label, status, reason, recordingStartedAt, stoppedAt, path: file }) => ({
      id, label, status, reason, recordingStartedAt, stoppedAt, fileName: path.basename(file),
      progress: this.current === id ? this.progress : null,
    }));
  }

  async patch(id, fields) {
    if (this.store.value.server !== this.server) throw new Error('The recording belongs to another environment.');
    const jobs = this.jobs.map(item => item.id === id ? { ...item, ...fields } : item);
    await this.store.update({ jobs });
    return jobs.find(item => item.id === id);
  }

  async enqueue(manifest, grant, legacy = null) {
    const value = this.store.value;
    if (value.server !== this.server || !grant || !grant.authorized || grant.server !== this.server ||
        !matchesGame(manifest, grant) || !value.obsState?.recordings?.some(item => item.path === manifest.path &&
          item.recordingStartedAt === manifest.recordingStartedAt && matchesGame(item, grant))) {
      throw needsAction('The saved file and recording permission do not belong to the same match.');
    }
    const found = this.jobs.find(job => job.path === manifest.path && job.recordingStartedAt === manifest.recordingStartedAt);
    if (found) return found.id;
    const job = { ...manifest, id: randomUUID(), server: this.server, matchKind: grant.matchKind,
      matchId: grant.matchId, deviceKey: grant.deviceKey, label: describeGame(grant), status: 'QUEUED', retryAt: 0 };
    if (legacy) {
      if (legacy.server !== this.server || !matchesGame(legacy, grant) || legacy.path !== job.path ||
          legacy.recordingStartedAt !== job.recordingStartedAt) throw needsAction('Check the previous upload and its original pairing.');
      Object.assign(job, { size: legacy.size, mtime: legacy.mtime, uploadId: legacy.uploadId,
        uploadUrl: legacy.uploadUrl, expiresAt: legacy.expiresAt, uploaded: Boolean(legacy.uploaded) });
    }
    await this.store.update({ jobs: [...this.jobs, job], ...(legacy ? { recovery: null } : {}) });
    return job.id;
  }

  async collect() {
    const value = this.store.value;
    for (const item of value.obsState?.recordings || []) {
      if (!item.fromOffline && !item.connectionGaps?.length) continue;
      const grant = value.uploadGrants?.find(game => game.authorized && item.deviceKey === game.deviceKey && matchesGame(item, game));
      if (grant) await this.enqueue(item, grant);
    }
  }

  async request(job, grant, signal, body) {
    if (grant.server !== this.server || this.store.value.server !== this.server || job.server !== this.server ||
        !matchesGame(job, grant) || !grant.uploadToken) throw needsAction('This recording belongs to another game or environment.');
    const url = this.server + '/api/broadcast-agent/recovery' + (body ? '' : '?uploadId=' + encodeURIComponent(job.uploadId));
    const response = await this.fetcher(url, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + grant.uploadToken },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if ([401, 403].includes(response.status)) throw needsAction('Ask an admin to extend recording access, then retry. Keep the original file.');
    const data = await response.json();
    if (!response.ok) {
      const message = safeMessage(data?.error || 'The recording service is temporarily unavailable.');
      if (response.status < 500 && ![408, 429].includes(response.status) && !/being prepared|temporarily unavailable/i.test(message)) {
        throw needsAction(message);
      }
      throw new Error(message);
    }
    if (!body && data.uploadId !== job.uploadId) throw needsAction('The review response belongs to a different file.');
    return data;
  }

  async inspect(job, grant, signal) {
    const result = await this.request(job, grant, signal);
    if (result.status === 'FAILED') {
      await this.patch(job.id, { status: 'ACTION_REQUIRED', uploaded: false, uploadId: null, uploadUrl: null,
        reason: 'Processing failed. Check the original and retry.' });
      return;
    }
    if (result.status === 'EXPIRED') {
      await this.patch(job.id, { status: 'QUEUED', uploaded: false, uploadId: null, uploadUrl: null, retryAt: this.now() + 5000 });
      return;
    }
    if (!processed.has(result.status)) throw new Error('Waiting for private processing.');
    await this.patch(job.id, { status: result.status, uploaded: true, uploadUrl: null, failures: 0,
      reason: result.reason ? safeMessage(result.reason) : null,
      retryAt: this.now() + (result.status === 'PENDING_REVIEW' ? 120_000 : 20_000) });
  }

  async transfer(original, signal) {
    let job = original;
    const grant = grantFor(this.store.value, job);
    if (!grant) throw needsAction('Reopen the original match and prepare recording access.');
    if (job.uploadId && (job.uploaded || Date.parse(job.expiresAt) <= this.now())) {
      return this.inspect(job, grant, signal);
    }
    await verify(job);
    if (!job.fingerprint) {
      this.progress = 'Checking the saved file…';
      const digest = await fingerprint(job, signal);
      await verify(job);
      job = await this.patch(job.id, { fingerprint: digest });
    }
    if (!job.uploadId) {
      const result = await this.request(job, grant, signal, {
        action: 'prepare', fileName: path.basename(job.path), size: job.size, fingerprint: job.fingerprint,
        recordingStartedAt: job.recordingStartedAt, recordingStoppedAt: job.stoppedAt,
        connectionGaps: job.connectionGaps || [],
        ...(Number.isInteger(grant.clockUncertaintyMs) ? { clockUncertaintyMs: grant.clockUncertaintyMs } : {}),
      });
      if (result.attached) return this.patch(job.id, { status: 'ATTACHED', uploaded: true, reason: null });
      if (typeof result.uploadId !== 'string' || !result.uploadId) throw needsAction('The private upload was not prepared correctly.');
      if (processed.has(result.status) && !result.uploadUrl) {
        job = await this.patch(job.id, { uploadId: result.uploadId, uploaded: true });
        return this.inspect(job, grant, signal);
      }
      if (result.protocol !== 'tus' || !Number.isFinite(Date.parse(result.expiresAt))) throw needsAction('Invalid recording link. Retry preparation.');
      job = await this.patch(job.id, { uploadId: result.uploadId, uploadUrl: trustedUploadUrl(result.uploadUrl),
        expiresAt: result.expiresAt, uploaded: false, reason: null });
    }
    signal.throwIfAborted();
    try {
      await this.upload({ filePath: job.path, uploadUrl: trustedUploadUrl(job.uploadUrl), expectedSize: job.size,
        expectedMtime: job.mtime, signal, fetcher: this.fetcher,
        onProgress: (sent, total) => { this.progress = 'Uploading privately · ' + Math.floor(sent / total * 100) + '%'; } });
    } catch (error) {
      if (error.terminal && /expired/.test(error.message)) return this.inspect(job, grant, signal);
      throw error;
    }
    job = await this.patch(job.id, { uploaded: true, status: 'PROCESSING', uploadUrl: null });
    await this.inspect(job, grant, signal);
  }

  async run(signal) {
    await this.collect();
    signal.throwIfAborted();
    const job = this.jobs.find(item => !stopped.has(item.status) && (!item.retryAt || item.retryAt <= this.now()));
    if (!job) return;
    this.current = job.id;
    try {
      await this.transfer(job, signal);
    } catch (error) {
      if (signal.aborted) return;
      const failures = (job.failures || 0) + 1;
      const attention = error.terminal || error.attention || ['ENOENT', 'EACCES', 'EPERM'].includes(error.code);
      const reason = error.code === 'ENOENT' ? 'Reconnect the original drive and retry.' : safeMessage(error);
      await this.patch(job.id, { status: attention ? 'ACTION_REQUIRED' : 'RETRYING', reason, failures,
        retryAt: this.now() + Math.min(300_000, 5000 * 2 ** Math.min(6, failures)) });
    }
  }

  pump() {
    if (this.active) return this.active;
    this.abort = new AbortController();
    this.active = this.run(this.abort.signal).catch(error => {
      if (!this.abort.signal.aborted) throw error;
    }).finally(() => { this.current = null; this.progress = null; this.active = null; });
    return this.active;
  }

  async interrupt() {
    this.abort?.abort();
    await this.active;
  }

  async control(id, action) {
    await this.interrupt();
    const job = this.jobs.find(item => item.id === id);
    if (!job || ['ATTACHED', 'REJECTED', 'PENDING_REVIEW', 'ATTACHING'].includes(job.status)) throw new Error('This recording is already with the admin.');
    if (action === 'pause') return this.patch(id, { status: 'PAUSED' });
    if (action !== 'resume') throw new Error('Unknown recording action.');
    const reset = job.status === 'REUPLOAD_REQUESTED';
    await this.patch(id, { status: 'QUEUED', reason: null, retryAt: 0, failures: 0,
      ...(reset ? { uploadId: null, uploadUrl: null, uploaded: false } : {}) });
  }
}
