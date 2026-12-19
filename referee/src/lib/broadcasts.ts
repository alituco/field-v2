import type { SupabaseClient } from "@supabase/supabase-js";

import {
  cloudflareHlsUrl,
  createCloudflareLiveInput,
  getCloudflareLifecycle,
  getCloudflareLiveInput,
  getCloudflareVideo,
  listCloudflareLiveInputVideos,
  setCloudflareLiveInputEnabled,
} from "./cloudflare-stream";
import { broadcastDeviceKey, broadcastDeviceName } from "./broadcast-agent-auth";
import { getPairedBroadcastDevice, type BroadcastMatchKind } from "./broadcast-pairing";

export type BroadcastStatus =
  | "NOT_CONFIGURED"
  | "READY"
  | "STARTING"
  | "LIVE"
  | "STOPPING"
  | "PROCESSING"
  | "REPLAY_READY"
  | "ERROR";

export type FixtureBroadcast = {
  attemptId?: string | null;
  needsReview?: boolean;
  checkingSegments?: boolean;
  deviceKey?: string | null;
  recoveryUploadId?: string | null;
  matchKind?: "CLAN" | "SOLO";
  fixtureId: string;
  openQueueGameId?: string | null;
  liveInputId: string | null;
  activeVideoId: string | null;
  status: BroadcastStatus;
  hlsUrl: string | null;
  replayHlsUrl: string | null;
  streamRequestedAt: string | null;
  streamStartedAt: string | null;
  streamStoppedAt: string | null;
  recordingReadyAt: string | null;
  errorMessage: string | null;
};

export type BroadcastDevice = {
  deviceKey: string;
  displayName: string;
  status: "OFFLINE" | "READY" | "STREAMING" | "ERROR";
  obsConnected: boolean;
  obsStreaming: boolean;
  currentFixtureId: string | null;
  currentOpenQueueGameId: string | null;
  lastSeenAt: string | null;
  errorMessage: string | null;
};

type FixtureForBroadcast = {
  id: string;
  status: string;
  homeClanId: string;
  awayClanId: string;
  homeName: string;
  awayName: string;
};

export async function getFixtureBroadcast(
  db: SupabaseClient,
  fixtureId: string,
) {
  const { data, error } = await db
    .from("fixture_broadcasts")
    .select("*")
    .eq("fixture_id", fixtureId)
    .maybeSingle();

  if (error) throw new Error(`Could not load broadcast: ${error.message}`);
  return data ? normalizeBroadcast(data) : null;
}

export async function getBroadcastDevice(db: SupabaseClient, kind?: BroadcastMatchKind, matchId?: string) {
  if (kind && matchId) return getPairedBroadcastDevice(db, kind, matchId);
  const key = broadcastDeviceKey();
  const { data, error } = await db
    .from("broadcast_devices")
    .select("*")
    .eq("device_key", key)
    .maybeSingle();

  if (error) throw new Error(`Could not load camera device: ${error.message}`);
  if (!data) return null;

  const device = normalizeDevice(data);
  if (
    device.lastSeenAt &&
    Date.now() - new Date(device.lastSeenAt).getTime() > 15_000
  ) {
    return { ...device, status: "OFFLINE" as const, obsStreaming: false };
  }
  return device;
}

export async function ensureBroadcastDevice(db: SupabaseClient) {
  const deviceKey = broadcastDeviceKey();
  const { error } = await db.from("broadcast_devices").upsert(
    {
      device_key: deviceKey,
      display_name: broadcastDeviceName(),
    },
    { onConflict: "device_key" },
  );

  if (error) throw new Error(`Could not configure camera device: ${error.message}`);
  return deviceKey;
}

export async function ensureFixtureBroadcast(
  db: SupabaseClient,
  fixtureId: string,
  requestedBy: string,
) {
  const fixture = await loadFixtureForBroadcast(db, fixtureId);
  assertBroadcastableFixture(fixture);

  const existing = await getFixtureBroadcast(db, fixtureId);
  if (existing) return existing;
  // Prepare only the local record. The provider is contacted after reservation.
  const { data, error } = await db.from("fixture_broadcasts").upsert({
    fixture_id: fixtureId, status: "READY", created_by: requestedBy,
  }, { onConflict: "fixture_id", ignoreDuplicates: true }).select("*").maybeSingle();
  if (error) throw new Error(error.message);
  return data ? normalizeBroadcast(data) : getFixtureBroadcast(db, fixtureId);
}

export async function queueBroadcastStart(
  db: SupabaseClient,
  fixtureId: string,
  requestedBy: string,
  expectedKey: string,
) {
  await ensureFixtureBroadcast(db, fixtureId, requestedBy);
  const { error } = await db.rpc("reserve_paired_broadcast", {
    expected_key: expectedKey,
    actor_id: requestedBy, kind: "CLAN", target_id: fixtureId,
  });

  if (error) throw new Error(`Could not start broadcast: ${error.message}`);
  return getFixtureBroadcast(db, fixtureId);
}

export async function queueBroadcastStop(
  db: SupabaseClient,
  fixtureId: string,
  requestedBy: string,
  delaySeconds = 0,
  expectedAttempt?: string,
) {
  const broadcast = await getFixtureBroadcast(db, fixtureId);
  if (!broadcast?.deviceKey || broadcast.streamStoppedAt) return broadcast;
  const { error } = await db.rpc("queue_broadcast_stop", {
    actor_id: requestedBy, kind: "CLAN", target_id: fixtureId,
    expected_attempt: expectedAttempt ?? broadcast.attemptId, delay_seconds: delaySeconds,
  });
  if (error) throw new Error("Could not queue stream stop. " + error.message);
  return getFixtureBroadcast(db, fixtureId);
}

export async function syncBroadcastFromCloudflare(
  db: SupabaseClient,
  fixtureId: string,
  throwOnError = false,
) {
  const broadcast = await getFixtureBroadcast(db, fixtureId);
  if (!broadcast?.liveInputId || broadcast.recoveryUploadId ||
    (broadcast.streamStoppedAt && broadcast.status === "REPLAY_READY")) return broadcast;

  try {
    const lifecycle = await getCloudflareLifecycle(broadcast.liveInputId);
    if (lifecycle.live && !broadcast.streamStoppedAt) {
      // Cloudflare can report the previous live lifecycle briefly after OBS stops.
      // Once our stop is recorded, LIVE is no longer valid. A ready segment
      // alone is not terminal: Cloudflare may finalize one during a disconnect.
      if (broadcast.status === "STOPPING") {
        return broadcast;
      }
      let providerStartedAt: string | null = null;
      if (
        lifecycle.videoUID &&
        broadcast.activeVideoId !== lifecycle.videoUID
      ) {
        const liveVideo = await getCloudflareVideo(lifecycle.videoUID);
        providerStartedAt = validRecordingTimestamp(liveVideo?.created);
      }
      const { error } = await db
        .from("fixture_broadcasts")
        .update({
          status: "LIVE",
          active_video_id: lifecycle.videoUID ?? broadcast.activeVideoId,
          ...(broadcast.activeVideoId && lifecycle.videoUID && lifecycle.videoUID !== broadcast.activeVideoId ? { needs_review: true } : {}),
          replay_hls_url: null,
          recording_ready_at: null,
          stream_started_at:
            providerStartedAt ??
            broadcast.streamStartedAt ??
            new Date().toISOString(),
          error_message: null,
        })
        .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId)
        .is("recovery_upload_id", null)
        .is("stream_stopped_at", null)
        .neq("status", "STOPPING");
      if (error) throw error;
      return getFixtureBroadcast(db, fixtureId);
    }

    // A provider disconnect can finish a segment while OBS is still reconnecting.
    // Keep the session stoppable until the laptop acknowledges an intentional stop.
    if (!broadcast.streamStoppedAt) {
      if (["STARTING", "LIVE", "PROCESSING", "REPLAY_READY"].includes(broadcast.status)) {
        const { error } = await db.from("fixture_broadcasts")
          .update({ status: "STARTING", replay_hls_url: null, recording_ready_at: null })
          .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId)
          .is("recovery_upload_id", null)
          .is("stream_stopped_at", null)
          .neq("status", "STOPPING");
        if (error) throw error;
      }
      return getFixtureBroadcast(db, fixtureId);
    }

    const activeVideoId = await refreshStoppedRecording(
      db, "fixture_broadcasts", "fixture_id", fixtureId, broadcast,
    );

    if (activeVideoId && !broadcast.needsReview &&
        (!broadcast.activeVideoId || activeVideoId === broadcast.activeVideoId)) {
      const video = await getCloudflareVideo(activeVideoId);
      const isReady = video?.readyToStream === true ||
        video?.status?.state === "ready";
      const replayUrl = video?.playback?.hls ??
        cloudflareHlsUrl(activeVideoId);

      if (video?.status?.state === "error") {
        const { error } = await db
          .from("fixture_broadcasts")
          .update({
            status: "ERROR",
            active_video_id: activeVideoId,
            error_message:
              video.status.errorReasonText ?? "Cloudflare could not process the recording.",
          })
          .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
        if (error) throw error;
        return getFixtureBroadcast(db, fixtureId);
      }

      if (isReady) {
        const readyAt = new Date().toISOString();
        const { error } = await db.rpc("sync_broadcast_replay", {
          kind: "CLAN", target_id: fixtureId, video_id: activeVideoId,
          replay_url: replayUrl, ready_at: readyAt,
          recording_started_at: validRecordingTimestamp(video?.created),
          expected_requested_at: broadcast.streamRequestedAt,
          expected_input_id: broadcast.liveInputId,
        });
        if (error) throw error;
        return getFixtureBroadcast(db, fixtureId);
      }

      if (
        ["LIVE", "STOPPING", "PROCESSING"].includes(broadcast.status)
      ) {
        const { error } = await db
          .from("fixture_broadcasts")
          .update({ status: "PROCESSING", replay_hls_url: broadcast.needsReview ? null : replayUrl })
          .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
        if (error) throw error;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Stream status failed.";
    await db
      .from("fixture_broadcasts")
      .update({ error_message: message })
      .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
    if (throwOnError) throw error;
  }

  return getFixtureBroadcast(db, fixtureId);
}

export async function getOpenQueueBroadcast(
  db: SupabaseClient,
  gameId: string,
) {
  const { data, error } = await db
    .from("open_queue_broadcasts")
    .select("*")
    .eq("game_id", gameId)
    .maybeSingle();
  if (error) throw new Error(`Could not load solo broadcast: ${error.message}`);
  return data ? normalizeOpenQueueBroadcast(data) : null;
}

export async function ensureOpenQueueBroadcast(
  db: SupabaseClient,
  gameId: string,
  requestedBy: string,
) {
  if (!await isOpenQueueStreamReady(db, gameId)) {
    throw new Error("Assign teams and reach this game’s minimum within its start window before streaming.");
  }

  const existing = await getOpenQueueBroadcast(db, gameId);
  if (existing) return existing;
  // Prepare only the local record. The provider is contacted after reservation.
  const { data, error } = await db.from("open_queue_broadcasts").upsert({
    game_id: gameId, status: "READY", created_by: requestedBy,
  }, { onConflict: "game_id", ignoreDuplicates: true }).select("*").maybeSingle();
  if (error) throw new Error(error.message);
  return data ? normalizeOpenQueueBroadcast(data) : getOpenQueueBroadcast(db, gameId);
}

export async function isOpenQueueStreamReady(db: SupabaseClient, gameId: string): Promise<boolean> {
  const { data, error } = await db.rpc("solo_game_stream_ready", { game_id_to_use: gameId });
  if (error) throw new Error(`Could not check solo stream readiness: ${error.message}`);
  if (typeof data !== "boolean") throw new Error("The solo stream readiness response was invalid. Refresh the match.");
  return data;
}

export async function queueOpenQueueBroadcastStart(
  db: SupabaseClient,
  gameId: string,
  requestedBy: string,
  expectedKey: string,
) {
  await ensureOpenQueueBroadcast(db, gameId, requestedBy);
  const { error } = await db.rpc("reserve_paired_broadcast", {
    expected_key: expectedKey,
    actor_id: requestedBy, kind: "SOLO", target_id: gameId,
  });
  if (error) throw new Error(`Could not start solo broadcast: ${error.message}`);
  return getOpenQueueBroadcast(db, gameId);
}

export async function queueOpenQueueBroadcastStop(
  db: SupabaseClient,
  gameId: string,
  requestedBy: string,
  delaySeconds = 0,
  expectedAttempt?: string,
) {
  const broadcast = await getOpenQueueBroadcast(db, gameId);
  if (!broadcast?.deviceKey || broadcast.streamStoppedAt) return broadcast;
  const { error } = await db.rpc("queue_broadcast_stop", {
    actor_id: requestedBy, kind: "SOLO", target_id: gameId,
    expected_attempt: expectedAttempt ?? broadcast.attemptId, delay_seconds: delaySeconds,
  });
  if (error) throw new Error("Could not queue stream stop. " + error.message);
  return getOpenQueueBroadcast(db, gameId);
}

export async function syncOpenQueueBroadcastFromCloudflare(
  db: SupabaseClient,
  gameId: string,
  throwOnError = false,
) {
  const broadcast = await getOpenQueueBroadcast(db, gameId);
  if (!broadcast?.liveInputId || broadcast.recoveryUploadId ||
    (broadcast.streamStoppedAt && broadcast.status === "REPLAY_READY")) return broadcast;

  try {
    const lifecycle = await getCloudflareLifecycle(broadcast.liveInputId);
    if (lifecycle.live && !broadcast.streamStoppedAt) {
      if (broadcast.status === "STOPPING") {
        return broadcast;
      }
      let providerStartedAt: string | null = null;
      if (lifecycle.videoUID && broadcast.activeVideoId !== lifecycle.videoUID) {
        const video = await getCloudflareVideo(lifecycle.videoUID);
        providerStartedAt = validRecordingTimestamp(video?.created);
      }
      const { error } = await db.from("open_queue_broadcasts").update({
        status: "LIVE",
        active_video_id: lifecycle.videoUID ?? broadcast.activeVideoId,
          ...(broadcast.activeVideoId && lifecycle.videoUID && lifecycle.videoUID !== broadcast.activeVideoId ? { needs_review: true } : {}),
        replay_hls_url: null,
        recording_ready_at: null,
        stream_started_at:
          providerStartedAt ?? broadcast.streamStartedAt ?? new Date().toISOString(),
        error_message: null,
      })
        .eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId)
        .is("recovery_upload_id", null)
        .is("stream_stopped_at", null)
        .neq("status", "STOPPING");
      if (error) throw error;
      return getOpenQueueBroadcast(db, gameId);
    }

    // A provider disconnect can finish a segment while OBS is still reconnecting.
    // Keep the session stoppable until the laptop acknowledges an intentional stop.
    if (!broadcast.streamStoppedAt) {
      if (["STARTING", "LIVE", "PROCESSING", "REPLAY_READY"].includes(broadcast.status)) {
        const { error } = await db.from("open_queue_broadcasts")
          .update({ status: "STARTING", replay_hls_url: null, recording_ready_at: null })
          .eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId)
          .is("recovery_upload_id", null)
          .is("stream_stopped_at", null)
          .neq("status", "STOPPING");
        if (error) throw error;
      }
      return getOpenQueueBroadcast(db, gameId);
    }

    const activeVideoId = await refreshStoppedRecording(
      db, "open_queue_broadcasts", "game_id", gameId, broadcast,
    );

    if (activeVideoId && !broadcast.needsReview &&
        (!broadcast.activeVideoId || activeVideoId === broadcast.activeVideoId)) {
      const video = await getCloudflareVideo(activeVideoId);
      const replayUrl = video?.playback?.hls ?? cloudflareHlsUrl(activeVideoId);
      if (video?.status?.state === "error") {
        const { error } = await db.from("open_queue_broadcasts").update({
          status: "ERROR",
          active_video_id: activeVideoId,
          error_message:
            video.status.errorReasonText ?? "Cloudflare could not process the recording.",
        }).eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
        if (error) throw error;
        return getOpenQueueBroadcast(db, gameId);
      }

      if (video?.readyToStream === true || video?.status?.state === "ready") {
        const { error } = await db.rpc("sync_broadcast_replay", {
          kind: "SOLO", target_id: gameId, video_id: activeVideoId,
          replay_url: replayUrl, ready_at: new Date().toISOString(),
          recording_started_at: validRecordingTimestamp(video?.created),
          expected_requested_at: broadcast.streamRequestedAt,
          expected_input_id: broadcast.liveInputId,
        });
        if (error) throw error;
        return getOpenQueueBroadcast(db, gameId);
      }

      if (["LIVE", "STOPPING", "PROCESSING"].includes(broadcast.status)) {
        const { error } = await db.from("open_queue_broadcasts")
          .update({ status: "PROCESSING", replay_hls_url: broadcast.needsReview ? null : replayUrl })
          .eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
        if (error) throw error;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Stream status failed.";
    await db.from("open_queue_broadcasts").update({ error_message: message })
      .eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId).is("recovery_upload_id", null);
    if (throwOnError) throw error;
  }
  return getOpenQueueBroadcast(db, gameId);
}

// A claim is specific to one game, attempt, device and command. Delayed provider
// responses cannot attach to a replacement, or release credentials after a stop.
export async function activateBroadcastInput(db: SupabaseClient, broadcast: FixtureBroadcast,
  deviceKey: string, commandId: string) {
  const solo = broadcast.matchKind === "SOLO";
  const matchId = broadcast.openQueueGameId ?? broadcast.fixtureId;
  const table = solo ? "open_queue_broadcasts" : "fixture_broadcasts";
  const column = solo ? "game_id" : "fixture_id";
  const attempt = broadcast.attemptId;
  if (!attempt || broadcast.deviceKey !== deviceKey) throw new Error("Stream assignment changed.");
  const { data: lease, error } = await db.rpc("lease_broadcast_input", {
    target_device_key: deviceKey, command_id: commandId, attempt,
  });
  if (error || !lease) throw new Error("Stream assignment changed or is still starting.");
  try {
    let inputId = broadcast.liveInputId;
    if (!inputId) {
      const input = await createCloudflareLiveInput({
        ...(solo ? { openQueueGameId: matchId } : { fixtureId: matchId }),
        name: "Fieldrush " + broadcast.matchKind + " · " + matchId, attempt,
      });
      const { data, error } = await db.from(table).update({
        live_input_id: input.uid, hls_url: cloudflareHlsUrl(input.uid),
      }).eq(column, matchId).eq("device_key", deviceKey).eq("attempt_id", attempt)
        .eq("status", "STARTING").is("live_input_id", null).select(column).maybeSingle();
      if (!data || error) throw new Error("Could not attach input. Refresh match status.");
      inputId = input.uid;
    }
    const credentials = await getStreamCredentials(inputId);
    await setCloudflareLiveInputEnabled(inputId, true);
    const { data: current, error: checkError } = await db.from("broadcast_commands")
      .select("id").eq("id", commandId).eq("device_key", deviceKey).eq("status", "CLAIMED").maybeSingle();
    if (checkError || !current) {
      await setCloudflareLiveInputEnabled(inputId, false);
      throw new Error("Start cancelled during setup.");
    }
    return credentials;
  } finally {
    await db.from("broadcast_device_credentials").update({ activating_until: null }).eq("device_key", deviceKey);
  }
}

export async function getStreamCredentials(inputId: string) {
  const input = await getCloudflareLiveInput(inputId);
  if (!input.rtmps?.url || !input.rtmps?.streamKey) {
    throw new Error("Cloudflare did not return stream credentials.");
  }
  return input.rtmps;
}

export async function markBroadcastStopped(
  db: SupabaseClient,
  fixtureId: string,
  expectedDeviceKey?: string,
) {
  const broadcast = await getFixtureBroadcast(db, fixtureId);
  if (!broadcast?.liveInputId || (expectedDeviceKey && broadcast.deviceKey !== expectedDeviceKey)) return;
  if (broadcast.streamStoppedAt) {
    await syncBroadcastFromCloudflare(db, fixtureId, true);
    return;
  }

  await setCloudflareLiveInputEnabled(broadcast.liveInputId, false);
  const stoppedAt = new Date().toISOString();
  const { error } = await db
    .from("fixture_broadcasts")
    .update({
      status: "PROCESSING",
      stream_stopped_at: stoppedAt,
      checking_segments: true,
      replay_hls_url: null,
      error_message: null,
    })
    .eq("fixture_id", fixtureId).eq("live_input_id", broadcast.liveInputId)
    .is("stream_stopped_at", null);
  if (error) throw new Error(`Could not save stopped broadcast: ${error.message}`);
  // A ready callback may have arrived before the stop acknowledgement.
  // Reconcile here; a repeated acknowledgement retries any provider failure.
  await syncBroadcastFromCloudflare(db, fixtureId, true);
}

export async function markOpenQueueBroadcastStopped(
  db: SupabaseClient,
  gameId: string,
  expectedDeviceKey?: string,
) {
  const broadcast = await getOpenQueueBroadcast(db, gameId);
  if (!broadcast?.liveInputId || (expectedDeviceKey && broadcast.deviceKey !== expectedDeviceKey)) return;
  if (broadcast.streamStoppedAt) {
    await syncOpenQueueBroadcastFromCloudflare(db, gameId, true);
    return;
  }
  await setCloudflareLiveInputEnabled(broadcast.liveInputId, false);
  const stoppedAt = new Date().toISOString();
  const { error } = await db.from("open_queue_broadcasts").update({
    status: "PROCESSING",
    stream_stopped_at: stoppedAt,
    checking_segments: true,
      replay_hls_url: null,
    error_message: null,
  })
    .eq("game_id", gameId).eq("live_input_id", broadcast.liveInputId)
    .is("stream_stopped_at", null);
  if (error) throw new Error(`Could not save stopped solo broadcast: ${error.message}`);
  await syncOpenQueueBroadcastFromCloudflare(db, gameId, true);
}

async function loadFixtureForBroadcast(
  db: SupabaseClient,
  fixtureId: string,
): Promise<FixtureForBroadcast> {
  const { data, error } = await db
    .from("fixtures")
    .select(`
      id,
      status,
      home_clan_id,
      away_clan_id,
      home_clan:clans!fixtures_home_clan_id_fkey(name),
      away_clan:clans!fixtures_away_clan_id_fkey(name)
    `)
    .eq("id", fixtureId)
    .single();

  if (error) throw new Error(`Could not load fixture: ${error.message}`);
  const home = firstObject(data.home_clan);
  const away = firstObject(data.away_clan);
  return {
    id: String(data.id),
    status: String(data.status),
    homeClanId: String(data.home_clan_id),
    awayClanId: data.away_clan_id ? String(data.away_clan_id) : "",
    homeName: String(home.name ?? "Home"),
    awayName: String(away.name ?? "Away"),
  };
}

function assertBroadcastableFixture(fixture: FixtureForBroadcast) {
  if (!fixture.awayClanId) throw new Error("An opponent must join before streaming.");
  if (!["SCHEDULED", "LIVE"].includes(fixture.status)) {
    throw new Error("Only scheduled or live matches can be streamed.");
  }
}

// A reconnect may create a new segment before a live poll observes its UID.
// On stop, discover the latest recording in this generation rather than
// publishing the previously observed partial segment. Compare-and-set prevents
// a delayed provider response from replacing a newer or recovered source.
async function refreshStoppedRecording(
  db: SupabaseClient,
  table: "fixture_broadcasts" | "open_queue_broadcasts",
  idColumn: "fixture_id" | "game_id",
  matchId: string,
  broadcast: FixtureBroadcast,
): Promise<string | null> {
  const recordings = await listCloudflareLiveInputVideos(broadcast.liveInputId!);
  // Count every segment since this attempt started, even if a later live
  // poll has already overwritten the original stream_started_at timestamp.
  const earliest = broadcast.streamRequestedAt ? Date.parse(broadcast.streamRequestedAt) - 60_000 : 0;
  const segments = recordings.filter(video => Boolean(video.uid) &&
    (video.uid === broadcast.activeVideoId || !video.created || Date.parse(video.created) >= earliest))
    .sort((left, right) => (right.created ?? "").localeCompare(left.created ?? ""));
  const latest = segments[0];
  const ids = new Set(segments.map(video => video.uid));
  if (broadcast.activeVideoId) ids.add(broadcast.activeVideoId);
  const split = ids.size > 1;
  const videoId = latest?.uid ?? broadcast.activeVideoId;
  if (!broadcast.checkingSegments && !split && videoId === broadcast.activeVideoId) return videoId;
  let update = db.from(table).update({
    active_video_id: videoId,
    checking_segments: false,
    ...(split ? { needs_review: true } : {}),
    stream_started_at: validRecordingTimestamp(latest?.created) ?? broadcast.streamStartedAt,
    replay_hls_url: null,
    recording_ready_at: null,
  }).eq(idColumn, matchId).is("recovery_upload_id", null)
    .eq("stream_stopped_at", broadcast.streamStoppedAt!)
    .eq("live_input_id", broadcast.liveInputId!)
    .neq("status", "REPLAY_READY");
  update = broadcast.activeVideoId ? update.eq("active_video_id", broadcast.activeVideoId) : update.is("active_video_id", null);
  update = broadcast.streamRequestedAt ? update.eq("stream_requested_at", broadcast.streamRequestedAt) : update.is("stream_requested_at", null);
  const { data, error } = await update.select(idColumn).maybeSingle();
  if (error) throw error;
  return data && !split ? videoId : null;
}

function normalizeBroadcast(row: Record<string, unknown>): FixtureBroadcast {
  return {
    deviceKey: nullableString(row.device_key),
    attemptId: nullableString(row.attempt_id),
    needsReview: row.needs_review === true,
    checkingSegments: row.checking_segments === true,
    recoveryUploadId: nullableString(row.recovery_upload_id),
    matchKind: "CLAN",
    fixtureId: String(row.fixture_id),
    openQueueGameId: null,
    liveInputId: nullableString(row.live_input_id),
    activeVideoId: nullableString(row.active_video_id),
    status: String(row.status) as BroadcastStatus,
    hlsUrl: nullableString(row.hls_url),
    replayHlsUrl: nullableString(row.replay_hls_url),
    streamRequestedAt: nullableString(row.stream_requested_at),
    streamStartedAt: nullableString(row.stream_started_at),
    streamStoppedAt: nullableString(row.stream_stopped_at),
    recordingReadyAt: nullableString(row.recording_ready_at),
    errorMessage: nullableString(row.error_message),
  };
}

function normalizeOpenQueueBroadcast(
  row: Record<string, unknown>,
): FixtureBroadcast {
  const gameId = String(row.game_id);
  return {
    deviceKey: nullableString(row.device_key),
    attemptId: nullableString(row.attempt_id),
    needsReview: row.needs_review === true,
    checkingSegments: row.checking_segments === true,
    recoveryUploadId: nullableString(row.recovery_upload_id),
    matchKind: "SOLO",
    fixtureId: gameId,
    openQueueGameId: gameId,
    liveInputId: nullableString(row.live_input_id),
    activeVideoId: nullableString(row.active_video_id),
    status: String(row.status) as BroadcastStatus,
    hlsUrl: nullableString(row.hls_url),
    replayHlsUrl: nullableString(row.replay_hls_url),
    streamRequestedAt: nullableString(row.stream_requested_at),
    streamStartedAt: nullableString(row.stream_started_at),
    streamStoppedAt: nullableString(row.stream_stopped_at),
    recordingReadyAt: nullableString(row.recording_ready_at),
    errorMessage: nullableString(row.error_message),
  };
}

function normalizeDevice(row: Record<string, unknown>): BroadcastDevice {
  return {
    deviceKey: String(row.device_key),
    displayName: String(row.display_name),
    status: String(row.status) as BroadcastDevice["status"],
    obsConnected: row.obs_connected === true,
    obsStreaming: row.obs_streaming === true,
    currentFixtureId: nullableString(row.current_fixture_id),
    currentOpenQueueGameId: nullableString(row.current_open_queue_game_id),
    lastSeenAt: nullableString(row.last_seen_at),
    errorMessage: nullableString(row.error_message),
  };
}

function firstObject(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return firstObject(value[0]);
  if (value && typeof value === "object") return value as Record<string, unknown>;
  return {};
}

function nullableString(value: unknown) {
  return value === null || value === undefined ? null : String(value);
}

function validRecordingTimestamp(value: string | undefined) {
  if (!value) return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds > Date.now() + 60_000) {
    return null;
  }
  return new Date(milliseconds).toISOString();
}
