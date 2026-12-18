import assert from "node:assert/strict";
import test from "node:test";
import { parseRecoveryInput, parseRecordingStart, prepareBroadcastRecovery, inspectBroadcastRecovery, reviewBroadcastRecovery, cloudflareRecoveryProvider } from "../src/lib/broadcast-recovery.ts";

const id = "b1000000-0000-4000-8000-000000000001";
const gameId = "c1000000-0000-4000-8000-000000000001";
const uid = "abcdef1234567890abcdef1234567890";
const startedAt = new Date(Date.now() - 7_200_000).toISOString();
const input = { fileName: "match-backup.mkv", size: 1024 * 1024 * 1024, recordingStartedAt: startedAt };

function harness(options = {}) {
  const calls = [];
  const row = { id, device_key: "paired-mac", match_kind: "SOLO", match_id: gameId, recording_started_at: startedAt,
    file_name: input.fileName, file_size: input.size, status: "UPLOADING", provider_video_id: uid,
    upload_url: "https://upload.videodelivery.net/private-upload", expires_at: new Date(Date.now() + 6 * 3_600_000).toISOString(), ...options.row };
  const db = {
    from(table) {
      assert.equal(table, "broadcast_recording_recoveries");
      const filters = []; let update;
      const query = {
        select() { return query; }, update(value) { update = value; return query; },
        eq(key, value) { filters.push([key, value]); return query; },
        async maybeSingle() {
          calls.push(["read", filters]);
          return { data: filters.every(([key,value]) => row[key] === value) ? { ...row } : null, error: null };
        },
        then(resolve) { calls.push(["update", update, filters]); if (filters.every(([key,value]) => row[key] === value)) Object.assign(row, update); resolve({ error: null }); },
      }; return query;
    },
    async rpc(name, params) {
      calls.push([name, params]);
      if (options.rpcError) return { data: null, error: { message: options.rpcError } };
      if (name === "begin_broadcast_recovery") return { data: { ...row }, error: null };
      if (name === "store_broadcast_recovery_upload") { row.status = "UPLOADING"; return { error: options.storeError ? { message: "save failed" } : null }; }
      if (name === "review_broadcast_recording") {
        if (params.decision === "preview") return { data: { previewKey: gameId, uploadId: params.recovery_id } };
        if (params.decision === "request" || params.decision === "reject") {
          row.status = params.decision === "request" ? "REUPLOAD_REQUESTED" : "REJECTED";
          row.review_reason = params.reason;
          return { data: { status: row.status } };
        }
        if (params.decision === "reserve") {
          if (options.reserveError) return { error: { message: options.reserveError } };
          row.status = "ATTACHING";
          return { data: { reserved: true, attached: false }, error: null };
        }
        if (params.decision === "finalize") {
          if (!options.attachError || options.commitOnError) row.status = "ATTACHED";
          return options.attachError ? { error: { message: "Replay changed" } } : { data: { attached: true }, error: null };
        }
      }
      throw new Error(`Unexpected RPC ${name}`);
    },
  };
  const provider = {
    async create(...args) { calls.push(["create", ...args]); return { uid, uploadUrl: row.upload_url }; },
    async video(videoId) { calls.push(["video", videoId]); return options.video === null ? null : { uid, readyToStream: true, requireSignedURLs: true, status: { state: "ready" }, duration: 7_000, ...options.video }; },
    async preview(videoId) { calls.push(["preview", videoId]); return "https://customer-example.cloudflarestream.com/signed-preview/manifest/video.m3u8"; },
    async publish(videoId, visible) { calls.push(["publish", videoId, visible]); if (options.publishError) throw new Error(options.publishError); },
    playback(videoId) { return `https://customer-example.cloudflarestream.com/${videoId}/manifest/video.m3u8`; },
  };
  return { row, calls, provider, admin: { db, referee: { profileId: gameId, role: "admin", isActive: true } }, context: { db, tokenHash: "hash", deviceKey: "paired-mac", matchKind: "SOLO", matchId: gameId } };
}

test("recovery accepts only a basename, bounded size and an exact recent UTC start", () => {
  assert.equal(parseRecoveryInput(input).recordingStartedAt, startedAt);
  for (const changed of [{ fileName: "/Users/ref/private.mkv" }, { fileName: "C:\\files\\backup.mkv" }, { fileName: "secret\n.mkv" }, { fileName: "photo.png" }, { size: "100" }, { size: 0 }, { size: 21 * 1024 ** 3 }, { size: 1.1 }, { recordingStartedAt: "yesterday" }, { recordingStartedAt: new Date(Date.now() + 3_600_000).toISOString() }]) {
    assert.throws(() => parseRecoveryInput({ ...input, ...changed }));
  }
  assert.throws(() => parseRecordingStart("2026-02-31T12:00:00Z", Date.parse("2026-03-03T13:00:00Z")), /invalid/);
});

test("prepare authorizes and reserves before provisioning a private TUS upload", async () => {
  const h = harness({ row: { status: "PREPARING", provider_video_id: null } });
  const result = await prepareBroadcastRecovery(h.context, input, h.provider);
  assert.equal(result.protocol, "tus"); assert.equal(result.uploadId, id);
  assert.deepEqual(h.calls.map(c => c[0]), ["begin_broadcast_recovery", "create", "store_broadcast_recovery_upload"]);
  assert.equal(h.calls[0][1].credential_hash, "hash");
  assert.equal(h.calls[2][1].video_id, uid);
  assert.equal(JSON.stringify(result).includes("hash"), false);
});

test("prepare reuses the same upload after an interrupted response", async () => {
  const h = harness();
  const first = await prepareBroadcastRecovery(h.context, input, h.provider);
  const second = await prepareBroadcastRecovery(h.context, input, h.provider);
  assert.deepEqual(first, second);
  assert.equal(h.calls.some(c => c[0] === "create"), false);
});

test("authorization errors never reach Cloudflare", async () => {
  const h = harness({ rpcError: "Stop the stream first" });
  await assert.rejects(prepareBroadcastRecovery(h.context, input, h.provider), /Stop the stream/);
  assert.deepEqual(h.calls.map(c => c[0]), ["begin_broadcast_recovery"]);
});

test("offline uploads can be days old, persist clock information and reject malformed metadata", async () => {
  const h = harness();
  const body = { ...input, recordingStartedAt: new Date(Date.now() - 5 * 86400000).toISOString(), fingerprint: "a".repeat(64),
    recordingStoppedAt: new Date(Date.now() - 5 * 86400000 + 14400000).toISOString(), clockUncertaintyMs: 900 };
  body.connectionGaps = [{ start: body.recordingStartedAt, end: body.recordingStoppedAt }];
  await prepareBroadcastRecovery(h.context, body, h.provider);
  assert.deepEqual(h.calls[0][1].gaps, body.connectionGaps);
  assert.equal(h.calls[0][1].uncertainty_ms, 900);
  assert.equal(h.calls[0][1].input_fingerprint, body.fingerprint);
  for (const bad of [{ fingerprint: "not SHA" }, { clockUncertaintyMs: -1 }, { connectionGaps: [{}] },
    { recordingStoppedAt: body.recordingStartedAt }, { recordingStoppedAt: startedAt }]) {
    assert.throws(() => parseRecoveryInput({ ...body, ...bad }));
  }
});

test("inspection is private and device scoped, and queues ready recordings even after TUS expiry", async () => {
  const h = harness({ row: { expires_at: new Date(Date.now() - 86400000).toISOString() } });
  const result = await inspectBroadcastRecovery(h.context, id, h.provider);
  assert.equal(result.status, "PENDING_REVIEW");
  assert.equal(h.row.upload_url, null);
  assert.equal("playbackUrl" in result, false);
  assert.deepEqual(h.calls[0], ["read", [["id",id],["device_key","paired-mac"],["match_kind","SOLO"],["match_id",gameId]]]);
  assert.equal(h.calls.some(c => ["preview","publish"].includes(c[0])), false);
  const processing = harness({ video: { readyToStream: false, status: { state: "inprogress" } } });
  assert.equal((await inspectBroadcastRecovery(processing.context, id, processing.provider)).status, "PROCESSING");
  const expired = harness({ row: { expires_at: new Date(Date.now()-1000).toISOString() }, video: null });
  assert.equal((await inspectBroadcastRecovery(expired.context, id, expired.provider)).status, "EXPIRED");
});

test("another device, game, or absent upload cannot be inspected", async () => {
  for (const changed of [{ deviceKey: "someone-else" }, { matchId: "different-game" }, { matchKind: "CLAN" }]) {
    const h = harness(); Object.assign(h.context, changed);
    await assert.rejects(inspectBroadcastRecovery(h.context, id, h.provider), /unavailable/);
    assert.equal(h.calls.some(c => ["video","publish"].includes(c[0])), false);
  }
});

const pending = { status: "PENDING_REVIEW" };
const approval = { uploadId: id, previewKey: gameId, action: "approve", confirmReplace: true };
const publish = h => reviewBroadcastRecovery(h.admin, approval, h.provider);
test("only an active admin can preview or publish the exact verified recording", async () => {
  for (const referee of [{ role: "referee" }, { isActive: false }]) {
    const h = harness({ row: pending });
    Object.assign(h.admin.referee, referee);
    await assert.rejects(publish(h), /Admin/);
    await assert.rejects(reviewBroadcastRecovery(h.admin, { action: "preview", uploadId: id }, h.provider), /Admin/);
    assert.equal(h.calls.length, 0);
  }
  for (const video of [null, { uid: "wrong-id" }, { readyToStream: false }, { status: { state: "inprogress" } },
    { requireSignedURLs: false }, { duration: 0 }, { duration: NaN }, { duration: 21601 }, { duration: undefined }]) {
    const h = harness({ video, row: pending });
    await assert.rejects(publish(h));
    assert.equal(h.calls.some(c => c[0] === "publish"), false);
  }
  const h = harness({ row: pending, video: { duration: 14100 } });
  await assert.rejects(reviewBroadcastRecovery(h.admin, { ...approval, previewKey: null }, h.provider), /Choose/);
  const preview = await reviewBroadcastRecovery(h.admin, { action: "preview", uploadId: id }, h.provider);
  assert.match(preview.previewUrl, /signed-preview/);
  assert.equal(h.calls.some(c => c[0] === "publish"), false);
  assert.equal((await publish(h)).attached, true);
  assert.deepEqual(h.calls.filter(c => c[0] === "publish"), [["publish",uid,true]]);
  const reserve = h.calls.find(c => c[1]?.decision === "reserve");
  assert.equal(reserve[1].video_id, uid); assert.equal(reserve[1].provider_duration, 14100);
  assert.equal(reserve[1].preview_key, gameId); assert.equal(reserve[1].confirm_replace, true);
  assert.deepEqual(h.calls.slice(-3).map(c => c[1]?.decision || c[0]), ["reserve","publish","finalize"]);
  assert.equal((await publish(h)).attached, true);
  assert.equal(h.calls.filter(c => c[0] === "publish").length, 1);
});

test("a rejection or reupload request requires a reason and keeps the file private", async () => {
  for (const action of ["request","reject"]) {
    const h = harness({ row: pending });
    await assert.rejects(reviewBroadcastRecovery(h.admin, { ...approval, action }, h.provider), /reason/);
    await reviewBroadcastRecovery(h.admin, { ...approval, action, reason: "Wrong game" }, h.provider);
    const state = await inspectBroadcastRecovery(h.context, id, h.provider);
    assert.equal(state.reason, "Wrong game");
    assert.equal(state.status, action === "request" ? "REUPLOAD_REQUESTED" : "REJECTED");
    await assert.rejects(publish(h),/unavailable/);
    assert.equal(h.calls.some(c => c[0] === "publish"), false);
  }
});

test("incomplete coverage or stale review never makes the backup public", async () => {
  for (const reserveError of ["The match replay changed", "This file does not cover the complete match", "Preview expired"]) {
    const h = harness({ reserveError, row: pending });
    await assert.rejects(publish(h), new RegExp(reserveError));
    assert.equal(h.calls.some(c => c[0] === "publish" || c[1]?.decision === "finalize"), false);
    assert.equal(h.row.status, "PENDING_REVIEW");
  }
});

test("failed publication leaves a durable reservation that survives upload expiry and can be retried", async () => {
  const options = { publishError: "Lost publication response", row: { ...pending, expires_at: new Date(Date.now()-1000).toISOString() } };
  const h = harness(options);
  await assert.rejects(publish(h), /Lost publication/);
  assert.equal(h.row.status, "ATTACHING");
  assert.equal(h.calls.some(c => c[1]?.decision === "finalize"), false);
  const prepared = await prepareBroadcastRecovery(h.context,input,h.provider);
  assert.equal(prepared.uploaded, true);
  assert.equal(prepared.status, "ATTACHING");
  assert.equal("uploadUrl" in prepared, false);
  assert.equal((await inspectBroadcastRecovery(h.context,id,h.provider)).status,"ATTACHING");
  options.publishError = null;
  assert.equal((await publish(h)).attached, true);
  assert.deepEqual(h.calls.filter(c => c[0] === "publish"), [["publish",uid,true],["publish",uid,true]]);
});

test("uncertain finalization never makes a potentially committed replay private", async () => {
  const refused = harness({ attachError: true, row: pending });
  await assert.rejects(publish(refused), /Replay changed/);
  assert.equal(refused.row.status, "ATTACHING");
  assert.deepEqual(refused.calls.filter(c => c[0] === "publish"), [["publish",uid,true]]);
  const committed = harness({ attachError:true,commitOnError:true, row: pending });
  assert.equal((await publish(committed)).attached,true);
  assert.deepEqual(committed.calls.filter(c => c[0] === "publish"), [["publish",uid,true]]);
});

test("Cloudflare creation uses TUS size and private metadata and keeps the API token server-side", async (t) => {
  const keys = ["CLOUDFLARE_ACCOUNT_ID","CLOUDFLARE_STREAM_API_TOKEN","CLOUDFLARE_STREAM_CUSTOMER_CODE"];
  const previous = keys.map(key => process.env[key]);
  keys.forEach((key,i) => process.env[key] = ["fake-account","private-api-token","example"][i]);
  t.after(() => keys.forEach((key,i) => { if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i]; }));
  let request, location = "https://upload.cloudflarestream.com/tus/one-use";
  t.mock.method(globalThis,"fetch",async (url,options) => { request={url,options}; return new Response(null,{status:201,headers:{location, "stream-media-id":uid}}); });
  const result = await cloudflareRecoveryProvider().create(input.fileName,input.size,new Date(Date.now()+3600000).toISOString());
  assert.match(request.url,/\/stream\?direct_user=true$/);
  assert.equal(request.options.headers["Tus-Resumable"],"1.0.0");
  assert.equal(request.options.headers["Upload-Length"],String(input.size));
  assert.match(request.options.headers["Upload-Metadata"],/,requiresignedurls$/);
  assert.equal(JSON.stringify(result).includes("private-api-token"),false);
  assert.equal(result.uploadUrl, location);
  for (location of ["https://upload.cloudflarestream.com.evil.test/tus/abc", "https://user@upload.cloudflarestream.com/tus/abc",
    "https://upload.cloudflarestream.com:8080/tus/abc", "https://upload.cloudflarestream.com/tus/abc#x"]) {
    await assert.rejects(cloudflareRecoveryProvider().create(input.fileName,input.size,new Date(Date.now()+3600000).toISOString()), /unsupported upload/);
  }
});
