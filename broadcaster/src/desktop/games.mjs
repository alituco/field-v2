import { randomBytes } from 'node:crypto';

const TWO_HOURS = 2 * 60 * 60_000;

export function gameSummary({ deviceKey, matchId, matchKind, matchLabel, pitch, venue, city, timezone, startsAt, endsAt, expiresAt }) {
  return { deviceKey, matchId, matchKind, matchLabel, pitch, venue, city, timezone, startsAt, endsAt, expiresAt };
}

export function describeGame(game) {
  const date = new Date(game?.startsAt || NaN);
  let kickoff = '';
  if (Number.isFinite(+date)) {
    try {
      kickoff = date.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZone: game.timezone || 'UTC', timeZoneName: 'short' });
    } catch { kickoff = date.toISOString(); }
  }
  return [game.matchLabel || game.matchKind, game.city, game.venue, game.pitch, kickoff].filter(Boolean).join(' · ');
}

export function matchesGame(item, game) {
  return Boolean(game && (!item.deviceKey || item.deviceKey === game.deviceKey) &&
    (game.matchKind === 'SOLO' ? item.openQueueGameId === game.matchId && !item.fixtureId
      : item.fixtureId === game.matchId && !item.openQueueGameId));
}

export function grantFor(value, game) {
  return (value.uploadGrants || []).find(item => item.server === value.server && item.authorized &&
    item.deviceKey === game?.deviceKey && item.matchKind === game.matchKind && item.matchId === game.matchId);
}

// Save the random capability before the request so a lost reply can be retried
// idempotently. This capability is never included in a renderer snapshot.
export async function prepareGame(agent) {
  const { store, origin } = agent;
  const pairing = store.value.pairing;
  if (!pairing || pairing.server !== origin) throw new Error('Pair this game online first.');
  const games = store.value.uploadGrants || [];
  const old = games.find(item => item.deviceKey === pairing.deviceKey);
  if (old && (old.server !== origin || old.matchId !== pairing.matchId || old.matchKind !== pairing.matchKind)) {
    throw new Error('The saved recording permission belongs to a different game.');
  }
  const item = { ...gameSummary(agent.publicSession()), server: origin, uploadToken: old?.uploadToken || randomBytes(32).toString('base64url') };
  const others = games.filter(game => game.deviceKey !== pairing.deviceKey);
  if (!old) await store.update({ uploadGrants: [...others, item] });
  const response = await agent.request('/api/broadcast-agent/recovery', { method: 'POST',
    body: { action: 'authorize', uploadToken: item.uploadToken } });
  if (response.deviceKey !== item.deviceKey || response.matchId !== item.matchId || response.matchKind !== item.matchKind ||
      !(Date.parse(response.expiresAt) > Date.now()) || !Number.isFinite(Date.parse(response.startsAt)) ||
      store.value.pairing?.token !== pairing.token || store.value.server !== origin) {
    throw new Error('Offline preparation did not match the selected game.');
  }
  const grant = { ...item, authorized: true, expiresAt: response.expiresAt, startsAt: response.startsAt,
    endsAt: response.endsAt || item.endsAt, clockUncertaintyMs: agent.clockUncertaintyMs ?? null };
  await store.update({ uploadGrants: [...others, grant] });
  return gameSummary(grant);
}

export function recordingPermission(value, now = Date.now()) {
  const game = value.pairing || value.selectedOffline;
  const grant = grantFor(value, game);
  if (!grant || grant.revoked || !(Date.parse(grant.expiresAt) > now)) return { reason: 'Prepare this match online before recording locally.' };
  const start = Date.parse(grant.startsAt);
  const end = Date.parse(grant.endsAt) || (start + TWO_HOURS);
  if (!(now >= start - TWO_HOURS && now <= end + TWO_HOURS)) {
    return { prepared: true, reason: 'Recording opens two hours before kickoff and closes two hours after the scheduled finish.' };
  }
  return { prepared: true, allowed: true };
}

// The caller stops the polling loop and serializes this with all setup and
// output operations. Each game keeps its own command acknowledgement history.
export async function selectGame(agent, deviceKey, forget = false) {
  const { store, obs, origin } = agent;
  if (agent.busy || store.value.server !== origin || store.value.recovery) throw new Error('Finish the current operation first.');
  const status = await obs.status();
  const owned = obs.getState();
  if (status.streaming || status.recording || owned.outputSessionId || owned.target || owned.recordIntent || owned.streamIntent ||
      owned.recordingOwned || owned.streamingOwned || owned.localTest || owned.testStream) {
    throw new Error('Stop this recording before changing games.');
  }
  const value = store.value;
  const selected = value.pairing || value.selectedOffline;
  const saved = value.preparedGames || [];
  const next = deviceKey && saved.find(game => game.deviceKey === deviceKey && game.server === origin);
  if (deviceKey && !next) throw new Error('Choose a game saved on this laptop.');
  const games = saved.filter(game => game.deviceKey !== selected?.deviceKey && game.deviceKey !== deviceKey);
  if (selected && !forget) {
    games.push({ ...selected, pendingAck: value.pendingAck, lastCommand: value.lastCommand });
  }
  let pairing = null, selectedOffline = null;
  if (next) {
    const { pendingAck, lastCommand, ...game } = next;
    if (game.token && Date.parse(game.expiresAt) > Date.now()) pairing = game;
    else {
      selectedOffline = { ...gameSummary(game), server: origin };
      if (!grantFor(value, game)) throw new Error('This pairing expired. Pair the match again.');
    }
  }
  await store.update({ pairing, selectedOffline, preparedGames: games, pendingLink: null, pendingPair: null,
    pendingAck: next?.pendingAck ?? null, lastCommand: next?.lastCommand ?? null, lastStreamTest: null });
  agent.session = null;
  agent.error = null;
  agent.reachable = false;
}

