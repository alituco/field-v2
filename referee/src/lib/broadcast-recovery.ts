import type { BroadcastAgentContext } from "./broadcast-pairing";

import type { RefereeRequestContext } from "./referee-session";

export type RecoveryContext = Pick<BroadcastAgentContext,"deviceKey" | "matchKind" | "matchId" | "db" | "tokenHash">;
export type Recovery = {
  id: string; device_key: string; match_kind: string; match_id: string;
  recording_started_at: string; file_name: string; file_size: number;
  status: "PREPARING" | "UPLOADING" | "ATTACHING" | "ATTACHED" | "FAILED" | "PENDING_REVIEW" | "REJECTED" | "REUPLOAD_REQUESTED";
  review_reason: string | null;
  provider_video_id: string | null; upload_url: string | null; expires_at: string;
};
type RecoveryVideo = { uid: string; readyToStream?: boolean; requireSignedURLs?: boolean; duration?: number; status?: { state?: string } };
export type RecoveryProvider = {
  create: (fileName: string, size: number, expiresAt: string) => Promise<{ uid: string; uploadUrl: string }>;
  video: (uid: string) => Promise<RecoveryVideo | null>;
  preview: (uid: string) => Promise<string>;
  publish: (uid: string, visible: boolean) => Promise<void>;
  playback: (uid: string) => string;
};

export function parseRecoveryInput(body: Record<string, unknown>, now = Date.now()) {
  if (typeof body.fileName !== "string" || body.fileName.length < 1 || body.fileName.length > 180
    || /[/\\\x00-\x1f]/.test(body.fileName) || !/\.(mkv|mp4|mov)$/i.test(body.fileName)) {
    throw new Error("Choose the original MKV, MP4, or MOV recording; a local path is not accepted.");
  }
  if (typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 1 || body.size > 20 * 1024 ** 3) {
    throw new Error("Choose a complete recording of at most 20 GiB.");
  }
  const recordingStartedAt = parseRecordingStart(body.recordingStartedAt, now);
  const recordingStoppedAt = body.recordingStoppedAt == null ? null : parseRecordingStart(body.recordingStoppedAt, now);
  if (recordingStoppedAt && (recordingStoppedAt <= recordingStartedAt ||
      Date.parse(recordingStoppedAt) - Date.parse(recordingStartedAt) > 21_600_000)) {
    throw new Error("Choose a complete recording up to six hours long.");
  }
  const fingerprint = body.fingerprint ?? null;
  if (fingerprint !== null && (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new Error("The file fingerprint is invalid.");
  }
  const clockUncertaintyMs = body.clockUncertaintyMs ?? null;
  if (clockUncertaintyMs !== null && (typeof clockUncertaintyMs !== "number" || !Number.isSafeInteger(clockUncertaintyMs)
    || clockUncertaintyMs < 0 || clockUncertaintyMs > 2147483647)) throw new Error("Invalid recording clock uncertainty.");
  const gaps = body.connectionGaps ?? [];
  if (!Array.isArray(gaps) || gaps.length > 500) throw new Error("Invalid recording connection gaps.");
  const connectionGaps = gaps.map(gap => {
    const start = parseRecordingStart(gap?.start, now);
    const end = parseRecordingStart(gap?.end, now);
    if (end < start) throw new Error("Invalid recording connection gap.");
    return { start, end };
  });
  return { fileName: body.fileName, size: body.size, recordingStartedAt, recordingStoppedAt, fingerprint, clockUncertaintyMs, connectionGaps };
}

export function parseRecordingStart(value: unknown, now = Date.now()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || Date.parse(value) > now + 120_000) {
    throw new Error("The original recording's saved start time is required. Do not estimate it.");
  }
  if (new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) throw new Error("The original recording's saved start time is invalid.");
  return new Date(value).toISOString();
}

export function recoveryId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new Error("Choose a valid recovery upload.");
  return value;
}

async function ownRecovery(context: RecoveryContext, id: unknown): Promise<Recovery> {
  const { data, error } = await context.db.from("broadcast_recording_recoveries").select("*")
    .eq("id", recoveryId(id)).eq("device_key", context.deviceKey).eq("match_kind", context.matchKind).eq("match_id", context.matchId).maybeSingle();
  if (error || !data) throw new Error("This recovery upload is unavailable for the paired match.");
  return data as Recovery;
}

export async function prepareBroadcastRecovery(context: RecoveryContext, body: Record<string, unknown>, provider: RecoveryProvider) {
  const input = parseRecoveryInput(body);
  const { data, error } = await context.db.rpc("begin_broadcast_recovery", {
    credential_hash: context.tokenHash, recorded_started_at: input.recordingStartedAt,
    input_file_name: input.fileName, input_size: input.size, recorded_stopped_at: input.recordingStoppedAt,
    input_fingerprint: input.fingerprint, gaps: input.connectionGaps, uncertainty_ms: input.clockUncertaintyMs,
  });
  if (error) throw new Error(error.message ?? "Could not prepare this recovery.");
  const recovery = data as Recovery;
  if (!recovery?.id || !Number.isFinite(Date.parse(recovery.expires_at))) throw new Error("Could not verify the recovery upload.");
  if (recovery.status === "ATTACHED") return { uploadId: recovery.id, status: "ATTACHED", attached: true };
  if (["PENDING_REVIEW","REJECTED","REUPLOAD_REQUESTED"].includes(recovery.status)) return uploadState(recovery);
  if (recovery.status === "ATTACHING") return { uploadId: recovery.id, status: "ATTACHING", uploaded: true, expiresAt: recovery.expires_at };
  if (recovery.status === "UPLOADING" && recovery.upload_url && recovery.provider_video_id) {
    return { uploadId: recovery.id, uploadUrl: recovery.upload_url, protocol: "tus", expiresAt: recovery.expires_at };
  }
  if (recovery.status !== "PREPARING") throw new Error("This recovery upload is unavailable.");
  try {
    const upload = await provider.create(input.fileName, input.size, recovery.expires_at);
    const saved = await context.db.rpc("store_broadcast_recovery_upload", {
      credential_hash: context.tokenHash, recovery_id: recovery.id, video_id: upload.uid, upload_destination: upload.uploadUrl,
    });
    if (saved.error) throw new Error("Could not save the recording upload. Try preparing it again.");
    return { uploadId: recovery.id, uploadUrl: upload.uploadUrl, protocol: "tus", expiresAt: recovery.expires_at };
  } catch (error) {
    await context.db.from("broadcast_recording_recoveries").update({ status: "FAILED" })
      .eq("id", recovery.id).eq("device_key", context.deviceKey).eq("status", "PREPARING");
    throw error;
  }
}

async function verifiedVideo(recovery: Recovery, provider: RecoveryProvider) {
  if (!recovery.provider_video_id || !/^[a-f0-9]{32}$/.test(recovery.provider_video_id)) throw new Error("This recovery has no valid recording upload.");
  const video = await provider.video(recovery.provider_video_id);
  if (video && video.uid !== recovery.provider_video_id) throw new Error("The uploaded recording could not be verified.");
  return video;
}

export function cloudflareRecoveryProvider(): RecoveryProvider {
  const account = requiredEnvironment("CLOUDFLARE_ACCOUNT_ID");
  const token = requiredEnvironment("CLOUDFLARE_STREAM_API_TOKEN");
  const configuredCustomer = requiredEnvironment("CLOUDFLARE_STREAM_CUSTOMER_CODE").replace(/^https?:\/\//i, "").split("/")[0].replace(/^customer-/, "").replace(/\.cloudflarestream\.com$/, "");
  if (!/^[a-z0-9-]+$/i.test(configuredCustomer)) throw new Error("Recording recovery is not configured.");
  const api = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/stream`;
  const base = `https://customer-${configuredCustomer}.cloudflarestream.com`;
  const request = async (path: string, init: RequestInit = {}, allowMissing = false) => {
    const response = await fetch(`${api}${path}`, { ...init, cache: "no-store", headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers } });
    if (allowMissing && response.status === 404) return null;
    const payload = await response.json();
    if (!response.ok || payload.success !== true) throw new Error("The video service could not complete recovery. Try again.");
    return payload.result;
  };
  return {
    async create(fileName, size, expiresAt) {
      const metadata = { name: fileName, maxDurationSeconds: "21600", expiry: expiresAt };
      const response = await fetch(`${api}?direct_user=true`, { method: "POST", cache: "no-store", redirect: "error", headers: {
        authorization: `Bearer ${token}`, "Tus-Resumable": "1.0.0", "Upload-Length": String(size),
        "Upload-Metadata": `${Object.entries(metadata).map(([key, value]) => `${key} ${Buffer.from(value).toString("base64")}`).join(",")},requiresignedurls`,
      } });
      const uid = response.headers.get("stream-media-id");
      const uploadUrl = response.headers.get("location");
      if (!response.ok || !uid || !/^[a-f0-9]{32}$/.test(uid) || !uploadUrl) throw new Error("The video service could not prepare a recording upload.");
      const destination = new URL(uploadUrl);
      if (destination.protocol !== "https:" || !["upload.videodelivery.net", "upload.cloudflarestream.com"].includes(destination.hostname) ||
          destination.username || destination.password || destination.port || destination.hash || destination.pathname === "/") throw new Error("The video service returned an unsupported upload destination.");
      return { uid, uploadUrl };
    },
    async video(uid) { return await request(`/${uid}`, {}, true) as RecoveryVideo | null; },
    async preview(uid) {
      const result = await request(`/${uid}/token`, { method: "POST", body: JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 3_600, downloadable: false }) });
      if (typeof result.token !== "string" || !/^[A-Za-z0-9_.-]+$/.test(result.token)) throw new Error("The recording preview is unavailable.");
      return `${base}/${result.token}/iframe`;
    },
    async publish(uid, visible) { await request(`/${uid}`, { method: "POST", body: JSON.stringify({ requireSignedURLs: !visible }) }); },
    playback(uid) { return `${base}/${uid}/manifest/video.m3u8`; },
  };
}

function requiredEnvironment(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Recording recovery is not configured.");
  return value;
}

function uploadState(row: Recovery) {
  return { uploadId: row.id, status: row.status, reason: row.review_reason ?? undefined, attached: row.status === "ATTACHED" };
}

function ready(video: RecoveryVideo | null): video is RecoveryVideo & { duration: number } {
  return video?.readyToStream === true && video.status?.state === "ready"
    && typeof video.duration === "number" && Number.isFinite(video.duration) && video.duration > 0 && video.duration <= 21600;
}

export async function inspectBroadcastRecovery(context: RecoveryContext, id: unknown, provider: RecoveryProvider) {
  const row = await ownRecovery(context, id);
  if (row.status !== "UPLOADING") return uploadState(row);
  const video = await verifiedVideo(row, provider);
  const failed = video?.status?.state === "error";
  // A TUS URL may expire while the complete file is processing at Cloudflare.
  // Never discard a ready file based on the upload deadline.
  if (!failed && !ready(video)) {
    const expired = Date.parse(row.expires_at) <= Date.now() && (!video || video.status?.state === "pendingupload");
    return { uploadId: row.id, status: expired ? "EXPIRED" : "PROCESSING" };
  }
  if (!failed && video?.requireSignedURLs !== true) throw new Error("The recording service could not confirm private access.");
  const status = failed ? "FAILED" : "PENDING_REVIEW";
  const { error } = await context.db.from("broadcast_recording_recoveries")
    .update({ status, upload_url: null, verified_duration: failed ? null : video!.duration })
    .eq("id", row.id).eq("provider_video_id", row.provider_video_id).eq("status", "UPLOADING");
  if (error) throw new Error("Could not confirm recording status. Try again.");
  return uploadState(await ownRecovery(context, id));
}

async function adminRecovery(context: RefereeRequestContext, id: unknown) {
  if (context.referee.role !== "admin" || !context.referee.isActive) throw new Error("Admin referee access required.");
  const { data, error } = await context.db.from("broadcast_recording_recoveries").select("*").eq("id", recoveryId(id)).maybeSingle();
  if (error || !data) throw new Error("This recording is unavailable.");
  return data as Recovery;
}

export async function reviewBroadcastRecovery(context: RefereeRequestContext, body: Record<string, unknown>, provider: RecoveryProvider) {
  const row = await adminRecovery(context, body.uploadId);
  const action = body.action;
  if (action === "approve" && row.status === "ATTACHED") return uploadState(row);
  if (!["PENDING_REVIEW","ATTACHING","ATTACHED"].includes(row.status)) throw new Error("This recording is unavailable for review.");
  if (action !== "preview" && action !== "approve" && action !== "reject" && action !== "request" && action !== "align") {
    throw new Error("Choose a valid recording review action.");
  }
  if ((action === "request" || action === "reject") &&
      (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500)) throw new Error("Enter a reason for the referee.");
  const params = {
    actor_id: context.referee.profileId, recovery_id: row.id, video_id: row.provider_video_id,
    preview_key: action === "preview" ? null : recoveryId(body.previewKey), confirm_replace: body.confirmReplace === true,
  };
  const review = async (decision: string, extra: Record<string, unknown>) => {
    const { data, error } = await context.db.rpc("review_broadcast_recording", { ...params, decision, ...extra });
    if (error || !data) throw new Error(error?.message ?? "Could not confirm the review. Refresh and try again.");
    return data;
  };
  if (action === "align") return await review(action, { positions: body.positions });
  if (action === "reject" || action === "request") return await review(action, { reason: body.reason });
  const video = await verifiedVideo(row, provider);
  if (!ready(video)) throw new Error("Wait for the complete recording to finish processing.");
  if (row.status === "PENDING_REVIEW" && video.requireSignedURLs !== true) {
    throw new Error("The recording service could not confirm private access.");
  }
  if (action === "preview") {
    const previewUrl = await provider.preview(video.uid);
    const details = await review("preview", { provider_duration: video.duration });
    return { ...details, previewUrl };
  }
  // Bind approval to the exact video and snapshot on the server. A failed or
  // uncertain publication leaves ATTACHING for a safe, explicit admin retry.
  const metadata = { provider_duration: video.duration, replay_url: provider.playback(video.uid) };
  const reserved = await review("reserve", metadata);
  if (reserved.attached === true) return reserved;
  if (reserved.reserved !== true) throw new Error("The replay replacement was not reserved.");
  await provider.publish(video.uid, true);
  try {
    const result = await review("finalize", metadata);
    if (result.attached !== true) throw new Error("Could not confirm publication. Check the match and try again.");
    return result;
  } catch (error) {
    const latest = await adminRecovery(context, row.id);
    if (latest.status === "ATTACHED") return uploadState(latest);
    throw error;
  }
}
