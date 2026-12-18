import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentClient, STAGING_ORIGIN as server, PRODUCTION_ORIGIN } from '../src/agent-client.mjs';
import { selectGame, prepareGame, recordingPermission, describeGame, grantFor } from '../src/desktop/games.mjs';

const iso = offset => new Date(Date.now() + offset).toISOString();
const session = { deviceKey: 'laptop-a', matchKind: 'SOLO', matchId: 'ee000000-e000-4000-8000-000000000001',
  displayName: 'Laptop', expiresAt: iso(86400000), startsAt: iso(-30000), endsAt: iso(3000000),
  matchLabel: 'A vs B', city: 'Bahrain', pitch: 'Pitch 2', venue: 'Arena', timezone: 'Asia/Bahrain' };

function setup() {
  const store = { value: { server }, async update(patch) { this.value = { ...this.value, ...structuredClone(patch) }; } };
  const calls = [];
  const obs = { async status() { return { connected: true }; }, getState() { return {}; } };
  const fetcher = async (url, options) => {
    const input = JSON.parse(options.body || '{}');
    calls.push({ path: new URL(url).pathname, input, headers: options.headers });
    if (input.action === 'create') return Response.json({ url: server + '/#link=' + 'q'.repeat(180), expiresAt: iso(600_000) });
    if (input.action === 'poll') return Response.json({ pending: false, session });
    if (input.action === 'authorize') return Response.json({ ...session, expiresAt: iso(604800_000) });
    return Response.json(session);
  };
  return { store, client: new AgentClient({ store, obs, fetcher }), obs, calls };
}

test('QR redemption reuses one secret until the signed-in phone confirms and exposes no credential', async () => {
  const { client, store, calls } = setup();
  const url = await client.createLink('Field laptop');
  const token = store.value.pendingLink.token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!url.includes(token));
  const publicGame = await client.pollLink();
  assert.equal(store.value.pendingLink, null);
  assert.equal(publicGame.pitch, 'Pitch 2');
  assert.match(describeGame(publicGame), /Bahrain · Arena · Pitch 2/);
  assert.equal(calls[1].input.deviceToken, token);
  assert.ok(calls.every(item => !item.headers.Authorization));
  assert.equal(store.value.pairing.token, token);
  assert.equal(publicGame.token, undefined);
  assert.equal(await client.pollLink(), null);
});

test('foreign or expired QR links never poll a device secret', async () => {
  const { client, store, calls } = setup();
  await client.createLink('Field laptop');
  store.value.pendingLink.expiresAt = iso(-1);
  await assert.rejects(client.pollLink(), /expired/);
  assert.equal(calls.length, 1);
  client.fetcher = async () => Response.json({ url: PRODUCTION_ORIGIN, expiresAt: iso(100_000) });
  await assert.rejects(client.createLink('Field laptop'), /invalid pairing link/);
  assert.equal(store.value.pendingLink, null);
});

test('lost preparation response preserves a distinct secret, retried only for that device and match', async () => {
  const { client, store, calls } = setup();
  await client.pair('1234-5678-9012', 'Laptop');
  const fetcher = client.fetcher;
  client.fetcher = async () => { throw new Error('Offline'); };
  await assert.rejects(prepareGame(client), /Offline/);
  const token = store.value.uploadGrants[0].uploadToken;
  assert.notEqual(token, store.value.pairing.token);
  assert.equal(recordingPermission(store.value).allowed, undefined);
  client.fetcher = fetcher;
  await prepareGame(client);
  assert.equal(calls.at(-1).input.uploadToken, token);
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer ' + store.value.pairing.token);
  assert.equal(recordingPermission(store.value).allowed, true);
  assert.equal(recordingPermission(store.value, Date.now() + 36_000_000).allowed, undefined);
  assert.equal(grantFor(store.value, { ...session, matchKind: 'CLAN' }), undefined);
  assert.equal(grantFor({ ...store.value, server: PRODUCTION_ORIGIN }, session), undefined);
});

test('switching saved games keeps per-game acknowledgments and blocks active outputs', async () => {
  const { client, store, obs } = setup();
  await client.pair('1234-5678-9012', 'Laptop');
  await prepareGame(client);
  await store.update({ pendingAck: { commandId: 'last-a' } });
  await selectGame(client, null);
  assert.equal(store.value.pairing, null);
  assert.equal(store.value.preparedGames.length, 1);
  const other = { ...session, deviceKey: 'laptop-b', matchId: 'ee000000-e000-4000-8000-000000000002' };
  await client.acceptPairing(other, 'b'.repeat(43));
  obs.getState = () => ({ recordingOwned: true });
  await assert.rejects(selectGame(client, session.deviceKey), /Stop/);
  obs.getState = () => ({});
  await selectGame(client, session.deviceKey);
  assert.equal(store.value.pendingAck.commandId, 'last-a');
  assert.equal(store.value.pairing.deviceKey, session.deviceKey);
  assert.equal(store.value.preparedGames[0].deviceKey, other.deviceKey);
  await selectGame(client, other.deviceKey);
  store.value.preparedGames[0].expiresAt = iso(-10);
  await selectGame(client, session.deviceKey);
  assert.equal(store.value.pairing, null);
  assert.equal(store.value.selectedOffline.deviceKey, session.deviceKey);
  assert.equal(recordingPermission(store.value).allowed, true);
  await selectGame(client, null, true);
  assert.equal(store.value.selectedOffline, null);
  assert.equal(store.value.uploadGrants.length, 1);
});

test('local-only capture cannot be promoted by a stale or undated start command', async () => {
  const { client, obs, calls } = setup();
  await client.pair('1234-5678-9012', 'Laptop');
  obs.getState = () => ({ recordOnly: true, recordingStartedAt: session.startsAt });
  let started = 0;
  obs.start = async () => { started++; };
  const command = { id: 'stale', action: 'START_STREAM', openQueueGameId: session.matchId, createdAt: iso(-100_000) };
  await assert.rejects(client.execute(command), /predates/);
  assert.equal(calls.at(-1).input.ok, false);
  await assert.rejects(client.execute({ ...command, id: 'missing', createdAt: null }), /predates/);
  assert.equal(started, 0);
  await client.execute({ ...command, id: 'new', createdAt: iso(0) });
  assert.equal(started, 1);
});

