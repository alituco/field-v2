import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { STAGING_ORIGIN as server, PRODUCTION_ORIGIN } from '../src/agent-client.mjs';
import { UploadQueue, recordingStat } from '../src/desktop/upload-queue.mjs';
import { IdleUpdates } from '../src/desktop/updates.mjs';

async function prepare(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldrush-upload-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Pitch 1.mkv');
  await fs.writeFile(file, 'original');
  let time = Date.now();
  const start = new Date(time - 200_000).toISOString(), end = new Date(time - 2_000).toISOString();
  const grant = { server, authorized: true, uploadToken: 'a'.repeat(43), deviceKey: 'one', matchKind: 'CLAN',
    matchId: 'fixture-1', startsAt: start, endsAt: end, expiresAt: new Date(time + 86_400_000).toISOString() };
  const recording = { path: file, recordingStartedAt: start, stoppedAt: end, deviceKey: 'one', fixtureId: 'fixture-1',
    fromOffline: true, connectionGaps: [{ start, end }], ...await recordingStat(file) };
  const store = { value: { server, uploadGrants: [grant], obsState: { recordings: [recording] } },
    async update(patch) { this.value = structuredClone({ ...this.value, ...patch }); } };
  const calls = [];
  let status = 'PENDING_REVIEW', attempts = 0, denied = false;
  const options = { now: () => time, fetcher: async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, body, auth: init.headers.Authorization, redirect: init.redirect });
    if (denied) return new Response('', { status: 401 });
    if (body) {
      attempts++;
      return Response.json({ uploadId: 'upload' + attempts, uploadUrl: 'https://upload.videodelivery.net/tus/' + attempts,
        protocol: 'tus', expiresAt: new Date(time + 5000).toISOString() });
    }
    return Response.json({ uploadId: new URL(url).searchParams.get('uploadId'), status, reason: 'test reason' });
  }, upload: async ({ uploadUrl, expectedSize }) => {
    assert.match(uploadUrl, /^https:\/\/upload\.videodelivery\.net/);
    assert.equal(expectedSize, 8);
  } };
  return { queue: new UploadQueue(store, options), options, store, recording, grant, calls,
    setStatus: value => { status = value; }, advance: ms => { time += ms; }, deny: value => { denied = value; } };
}

test('no live pairing is required for a verified offline backup, including review after restart', async t => {
  const h = await prepare(t);
  await h.queue.pump();
  assert.equal(h.queue.jobs.length, 1);
  assert.equal(h.queue.jobs[0].status, 'PENDING_REVIEW');
  assert.equal(h.calls[0].body.action, 'prepare');
  assert.equal(h.calls[0].body.fileName, 'Pitch 1.mkv');
  assert.match(h.calls[0].body.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(h.calls[0].body.connectionGaps, h.recording.connectionGaps);
  assert.ok(h.calls.every(call => call.auth === 'Bearer ' + h.grant.uploadToken && call.redirect === 'error'));
  assert.ok(!JSON.stringify(h.queue.summaries()).includes(h.grant.uploadToken));
  const restart = new UploadQueue(h.store, h.options);
  h.setStatus('ATTACHED');
  h.advance(180_000);
  await restart.pump();
  assert.equal(restart.jobs[0].status, 'ATTACHED');
  assert.equal(h.calls.filter(call => call.body).length, 1);
  assert.equal(await fs.readFile(h.recording.path, 'utf8'), 'original');
});

test('pause persists across restart, checks an expired link, then prepares a new session', async t => {
  const h = await prepare(t);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  h.queue.upload = async ({ signal }) => {
    ready();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const run = h.queue.pump();
  await started;
  const id = h.queue.jobs[0].id;
  await h.queue.control(id, 'pause');
  await run;
  const restart = new UploadQueue(h.store, h.options);
  h.advance(10_000);
  await restart.pump();
  assert.equal(h.calls.length, 1);
  await restart.control(id, 'resume');
  h.setStatus('EXPIRED');
  await restart.pump();
  assert.match(h.calls[1].url, /uploadId=upload1/);
  h.advance(10_000);
  h.setStatus('PENDING_REVIEW');
  await restart.pump();
  assert.equal(restart.jobs[0].uploadId, 'upload2');
  assert.equal(h.calls[0].body.fingerprint, h.calls[2].body.fingerprint);
});

test('changed, foreign and mismatched recordings do not reach the upload service', async t => {
  const h = await prepare(t);
  await assert.rejects(h.queue.enqueue(h.recording, { ...h.grant, server: PRODUCTION_ORIGIN }), /same match/);
  await assert.rejects(h.queue.enqueue(h.recording, { ...h.grant, matchId: 'match-2' }), /same match/);
  await assert.rejects(h.queue.enqueue({ ...h.recording, path: '/private/movie.mkv' }, h.grant), /same match/);
  await fs.appendFile(h.recording.path, 'modified');
  await h.queue.pump();
  assert.equal(h.queue.jobs[0].status, 'ACTION_REQUIRED');
  assert.match(h.queue.jobs[0].reason, /changed/);
  assert.equal(h.calls.length, 0);
});

test('expired grant keeps the original, retry honors reupload request, rejection never auto-retries', async t => {
  const h = await prepare(t);
  h.deny(true);
  await h.queue.pump();
  const id = h.queue.jobs[0].id;
  assert.match(h.queue.jobs[0].reason, /admin/);
  h.deny(false);
  await h.queue.control(id, 'resume');
  h.setStatus('REUPLOAD_REQUESTED');
  await h.queue.pump();
  assert.equal(h.queue.jobs[0].status, 'REUPLOAD_REQUESTED');
  h.setStatus('REJECTED');
  await h.queue.control(id, 'resume');
  await h.queue.pump();
  assert.equal(h.queue.jobs[0].status, 'REJECTED');
  const n = h.calls.length;
  h.advance(600_000);
  await h.queue.pump();
  assert.equal(h.calls.length, n);
  assert.equal(h.queue.jobs[0].reason, 'test reason');
  assert.equal(h.queue.jobs[0].uploadId, 'upload2');
  assert.equal(await fs.readFile(h.recording.path, 'utf8'), 'original');
});

test('complete live video stays out of the queue and a gap triggers review', async t => {
  const h = await prepare(t);
  h.recording.fromOffline = false;
  const gaps = h.recording.connectionGaps;
  h.recording.connectionGaps = [];
  await h.queue.pump();
  assert.equal(h.calls.length, 0);
  h.recording.connectionGaps = gaps;
  await h.queue.pump();
  assert.equal(h.queue.jobs[0].status, 'PENDING_REVIEW');
});

test('idle updater defers checking and rejects a restart when the laptop becomes busy', async () => {
  let idle = false;
  const calls = [];
  const updater = {
    on() {}, checkForUpdates: async () => { calls.push('check'); return { isUpdateAvailable: true, updateInfo: { version: '0.5.0' } }; },
    downloadUpdate: async () => { calls.push('download'); idle = false; return ['installer']; },
    quitAndInstall: () => calls.push('quit'),
  };
  const updates = new IdleUpdates(updater, () => idle);
  await updates.check();
  assert.deepEqual(calls, []);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.autoDownload, false);
  idle = true;
  await updates.check();
  assert.deepEqual(calls, ['check']);
  await assert.rejects(updates.install(), /idle/);
  assert.deepEqual(calls, ['check', 'download']);
  assert.match(updates.state.error, /unchanged/);
});

