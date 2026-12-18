import { randomBytes } from 'node:crypto';

export const PRODUCTION_ORIGIN = 'https://field-ops-production.vercel.app';
export const STAGING_ORIGIN = 'https://ops-staging.field.bh';

export function serverOrigin(value, development = false) {
  const parsed = new URL(value);
  const allowed = [PRODUCTION_ORIGIN, STAGING_ORIGIN].includes(parsed.origin) ||
    (development && ['http://127.0.0.1:3000', 'http://localhost:3000'].includes(parsed.origin));
  if (!allowed || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Choose Fieldrush production or staging. Local development is available only in a development build.');
  }
  return parsed.origin;
}

export function safeMessage(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/(?:https?|rtmps?|wss?):\/\/\S+/gi, '[connection]')
    .replace(/[A-Za-z0-9_-]{40,}/g, '[private value]').slice(0, 250);
}

export class AgentClient {
  constructor({ store, obs, onChange = () => {}, fetcher = fetch, development = false, now = () => Date.now() }) {
    Object.assign(this, { store, obs, onChange, fetcher, development, now });
    this.origin = serverOrigin(store.value.server, development);
    this.running = false;
    this.busy = false;
    this.session = null;
    this.error = null;
    this.reachable = false;
    this.timer = null;
  }
  async request(path, { method = 'GET', body, token = this.store.value.pairing?.token } = {}) {
    const origin = serverOrigin(this.store.value.server, this.development);
    if (origin !== this.origin || (token && (this.store.value.pairing?.server !== origin || token !== this.store.value.pairing.token))) {
      throw new Error('The match credential does not belong to this environment. Pair this laptop again.');
    }
    const requested = this.now();
    const response = await this.fetcher(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const serverTime = Date.parse(response.headers?.get('date'));
    if (Number.isFinite(serverTime)) this.clockUncertaintyMs = Math.ceil(Math.max(Math.abs(this.now() - serverTime), Math.abs(requested - serverTime)) + 1000);
    const text = await response.text();
    const responseError = message => Object.assign(new Error(message), { status: response.status });
    if (text.length > 100_000) throw responseError('Fieldrush returned an invalid response.');
    let data;
    try { data = JSON.parse(text); } catch {
      if (response.status === 404 && path.startsWith('/api/broadcast-agent/')) {
        throw responseError('Broadcaster support is not deployed on the selected server. Update the referee server or use Local development for local testing.');
      }
      throw responseError('Fieldrush is unavailable. Try again shortly.');
    }
    if (!response.ok) {
      const error = new Error(typeof data.error === 'string' ? safeMessage(data.error) : `Fieldrush request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }
  async assertCanPair() {
    if (this.busy) throw new Error('Wait for the current camera operation to finish.');
    const status = await this.obs.status();
    const owned = this.obs.getState?.() || {};
    if (!status.connected && (owned.target || owned.testStream || owned.localTest || owned.recordingOwned || owned.streamingOwned)) throw new Error('Reconnect OBS and confirm it is stopped before pairing another match.');
    if (owned.target || owned.testStream || owned.localTest) throw new Error('Clear the previous camera session with Stop video and recording before pairing another match.');
    if (status.streaming || status.recording) throw new Error('Stop streaming and recording before pairing another match.');
    if (this.store.value.pairing || this.store.value.selectedOffline) throw new Error('Save the current match before pairing another game.');
  }
  async pair(code, displayName) {
    await this.assertCanPair();
    const normalized = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (normalized.length !== 12) throw new Error('Enter the 12-character code shown on your match page.');
    if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 80) throw new Error('Give this laptop a name between 2 and 80 characters.');
    const pending = this.store.value.pendingPair;
    const token = pending?.code === normalized && pending.server === this.origin ? pending.token : randomBytes(32).toString('base64url');
    // Save before issuing the request: retrying a lost response uses the same credential.
    await this.store.update({ pendingPair: { code: normalized, token, server: this.origin } });
    const result = await this.request('/api/broadcast-agent/pair', { method: 'POST', token: null, body: { code: normalized, displayName: displayName.trim(), deviceToken: token } });
    return this.acceptPairing(result, token);
  }
  async createLink(displayName) {
    await this.assertCanPair();
    if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 80) throw new Error('Give this laptop a name between 2 and 80 characters.');
    const token = randomBytes(32).toString('base64url');
    const link = await this.request('/api/broadcast-agent/link', { method: 'POST', token: null,
      body: { action: 'create', deviceToken: token, displayName: displayName.trim() } });
    const url = new URL(link.url);
    const expiry = Date.parse(link.expiresAt);
    if (url.origin !== this.origin || url.username || url.password || url.href.length > 2048 ||
        !(expiry > this.now() && expiry <= this.now() + 11 * 60_000) || url.href.includes(token)) {
      throw new Error('Field Ops returned an invalid pairing link.');
    }
    await this.store.update({ pendingLink: { token, server: this.origin, expiresAt: link.expiresAt, url: url.href }, pendingPair: null });
    return url.href;
  }
  async pollLink() {
    const link = this.store.value.pendingLink;
    if (!link || this.store.value.pairing) return null;
    if (link.server !== this.origin || !(Date.parse(link.expiresAt) > this.now())) {
      await this.store.update({ pendingLink: null });
      throw new Error('This QR code expired. Show a new code to pair.');
    }
    const result = await this.request('/api/broadcast-agent/link', { method: 'POST', token: null,
      body: { action: 'poll', deviceToken: link.token } });
    if (result.pending === true) return null;
    await this.assertCanPair();
    if (this.store.value.pendingLink?.token !== link.token) return null;
    return this.acceptPairing(result.session, link.token);
  }
  async acceptPairing(result, token) {
    this.validateSession(result);
    await this.store.update({ pairing: { ...result, token, server: this.origin }, pendingPair: null, pendingLink: null, pendingAck: null, lastCommand: null, lastStreamTest: null });
    this.session = result;
    this.reachable = true;
    this.error = null;
    return this.publicSession();
  }
  validateSession(session) {
    if (!session || typeof session.deviceKey !== 'string' || !session.deviceKey ||
        !['SOLO', 'CLAN'].includes(session.matchKind) || !/^[0-9a-f-]{36}$/i.test(session.matchId ?? '') ||
        !Number.isFinite(Date.parse(session.expiresAt)) || Date.parse(session.expiresAt) <= this.now()) {
      throw new Error('The laptop pairing is invalid or expired. Create a new code from the match page.');
    }
    const paired = this.store.value.pairing;
    if (paired && session.deviceKey === paired.deviceKey && (session.matchId !== paired.matchId || session.matchKind !== paired.matchKind)) {
      throw new Error('The paired match changed unexpectedly. Pair this laptop again.');
    }
  }
  publicSession() {
    const paired = this.session ?? this.store.value.pairing;
    if (!paired) return null;
    const { deviceKey, displayName, matchId, matchKind, matchLabel, venue, city, pitch, timezone, startsAt, endsAt, expiresAt, refereeName } = paired;
    return { deviceKey, displayName, matchId, matchKind, matchLabel, venue, city, pitch, timezone, startsAt, endsAt, expiresAt, refereeName };
  }
  start() {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }
  stop() { this.running = false; clearTimeout(this.timer); }
  async loop() {
    if (!this.running) return;
    await this.tick();
    if (this.running) this.timer = setTimeout(() => void this.loop(), 2_000);
  }
  async tick() {
    if (this.busy || !this.store.value.pairing) return;
    this.busy = true;
    try {
      const paired = this.store.value.pairing;
      if (Date.parse(paired.expiresAt) <= this.now()) {
        const error = new Error('Pairing expired. Get a new code from the match page.');
        error.status = 401;
        error.expiredLocally = true;
        throw error;
      }
      const session = await this.request('/api/broadcast-agent/session');
      this.validateSession(session);
      if (session.deviceKey !== paired.deviceKey || session.matchKind !== paired.matchKind || session.matchId !== paired.matchId) throw new Error('Pairing did not match this laptop.');
      this.session = session;
      this.reachable = true;
      await this.onSession?.();
      const status = await this.obs.status();
      await this.request('/api/broadcast-agent/heartbeat', { method: 'POST', body: {
        deviceKey: paired.deviceKey, displayName: paired.displayName,
        obsConnected: status.connected === true && status.configured === true && status.cameraAvailable !== false && status.microphoneAvailable !== false,
        obsStreaming: status.streaming === true && !status.reconnecting && !status.testing,
        currentFixtureId: status.currentFixtureId ?? null,
        currentOpenQueueGameId: status.currentOpenQueueGameId ?? null,
        errorMessage: status.error ? safeMessage(status.error) : status.warnings?.length ? safeMessage(status.warnings.join(' ')) : null,
        metadata: { agentVersion: this.version ?? '0.4.0', platform: process.platform, recording: status.recording === true,
          configured: status.configured === true, cameraAvailable: status.cameraAvailable === true,
          microphoneAvailable: status.microphoneAvailable === true, freeBytes: this.freeBytes ?? null,
          onBattery: this.onBattery, powerConnected: this.onBattery === false,
          minutesRemaining: this.minutesRemaining, bitrateKbps: status.quality === '720p' ? 3000 : 6000,
          overlayReady: status.overlayReady === true,
          droppedFrames: status.droppedFrames ?? 0, totalFrames: status.totalFrames ?? 0,
          lastLocalTest: this.store.value.lastLocalTest ?? null, lastStreamTest: this.store.value.lastStreamTest ?? null,
          reconnecting: status.reconnecting === true, offlineRecording: status.offlineRecording === true },
      } });
      const pending = this.store.value.pendingAck;
      if (pending) {
        await this.acknowledge(pending);
        await this.store.update({ pendingAck: null });
      }
      if (status.connected) {
        const result = await this.request(`/api/broadcast-agent/commands?deviceKey=${encodeURIComponent(paired.deviceKey)}`);
        if (result.command) await this.execute(result.command);
      }
      this.error = null;
    } catch (error) {
      this.error = safeMessage(error);
      this.reachable = false;
      if ([401, 403].includes(error.status)) {
        // Revoked devices stop transmitting. A network failure alone never stops
        // local recording or affects the referee's match clock.
        try {
          // Expiry cannot invalidate an in-progress private capture. A revoked
          // network stream must stop, including when OBS is reconnecting.
          if (!this.obs.getState?.().recordOnly) {
            if (this.obs.getState?.().target) await this.obs.noteCoverage?.({}, false).catch(() => {});
            await this.obs.stopCurrent();
          }
        } catch { this.error += ' Stop OBS manually if it is still broadcasting.'; }
        this.stop();
        this.session = null;
        const { pairing, uploadGrants } = this.store.value;
        const grant = uploadGrants?.find(game => game.deviceKey === pairing.deviceKey && game.authorized);
        const { token: _token, ...offline } = pairing;
        await this.store.update({ pairing: null, pendingAck: null,
          selectedOffline: grant && error.expiredLocally ? offline : null,
          uploadGrants: grant && !error.expiredLocally
            ? uploadGrants.map(item => item === grant ? { ...item, revoked: true } : item)
            : uploadGrants });
        if (grant && error.expiredLocally) this.error = null;
      }
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
  async execute(command) {
    const paired = this.store.value.pairing;
    const expectedFixture = paired.matchKind === 'CLAN' ? paired.matchId : null;
    const expectedSolo = paired.matchKind === 'SOLO' ? paired.matchId : null;
    if (!command.id || !['START_STREAM', 'STOP_STREAM'].includes(command.action) ||
        (command.fixtureId ?? null) !== expectedFixture || (command.openQueueGameId ?? null) !== expectedSolo) {
      throw new Error('Ignored a camera command for a different match.');
    }
    if (this.store.value.lastCommand?.commandId === command.id) {
      await this.acknowledge(this.store.value.lastCommand);
      return;
    }
    let result;
    try {
      const state = this.obs.getState?.();
      if (state?.recordOnly && !(Date.parse(command.createdAt) >= Date.parse(state.recordingStartedAt))) {
        throw new Error('This command predates the local recording. Send a new command from match controls.');
      }
      if (command.action === 'START_STREAM') {
        await this.beforeStart?.();
        await this.obs.start({ ...command, deviceKey: paired.deviceKey });
      }
      else await this.obs.stop(command);
      const status = await this.obs.status();
      result = { commandId: command.id, ok: true, errorMessage: null, obsStreaming: status.streaming === true };
    } catch (error) {
      result = { commandId: command.id, ok: false, errorMessage: safeMessage(error), obsStreaming: (await this.obs.status()).streaming === true };
    }
    // Persist the outcome BEFORE acknowledgment. Lost acknowledgments must never
    // execute an already-applied start/stop a second time after restart.
    await this.store.update({ pendingAck: result, lastCommand: result });
    await this.acknowledge(result);
    await this.store.update({ pendingAck: null });
    if (!result.ok) throw new Error(result.errorMessage);
  }
  acknowledge(result) { return this.request('/api/broadcast-agent/commands', { method: 'POST', body: result }); }
}
