import { createClient } from "https://esm.sh/@supabase/supabase-js@2.86.0";
import { scannedWindow } from "./scanned-window.ts";
import { creditedGoal } from "./credited-goals.ts";
import {
  type ClipRegistry,
  type ClipWindow,
  isLiveRecording,
  MissingStreamAsset,
  requestDigest,
  type StreamDownloads,
  type StreamRequest,
  type StreamVideo,
  uploadedMedia,
} from "./uploaded-replay.ts";

// deno-lint-ignore no-explicit-any
type SupabaseAnyClient = ReturnType<typeof createClient<any, "public", any>>;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const leadInSeconds = 10;
const followThroughSeconds = 20;

type JsonBody = {
  action?: unknown;
  source_type?: unknown;
  match_id?: unknown;
  event_id?: unknown;
  title?: unknown;
  highlight_id?: unknown;
  start_seconds?: unknown;
  end_seconds?: unknown;
  save_to_profile?: unknown;
  is_public?: unknown;
};

type ProfileHighlightRow = {
  id: string;
  profile_id: string;
  title: string;
  thumbnail_url: string | null;
  video_url: string | null;
  duration: string;
  views: number;
  clan_tag: string | null;
  source_type: "CLAN" | "SOLO" | null;
  source_match_id: string | null;
  source_event_id: string | null;
  provider_source_video_id: string | null;
  provider_source_duration_seconds: number | null;
  provider_video_id: string | null;
  provider_request_started_at: string | null;
  clip_start_seconds: number | null;
  clip_end_seconds: number | null;
  processing_status: "PROCESSING" | "READY" | "FAILED";
  processing_error: string | null;
  download_status:
    | "UNAVAILABLE"
    | "NOT_REQUESTED"
    | "PROCESSING"
    | "READY"
    | "FAILED";
  download_url: string | null;
  is_public: boolean;
  updated_at: string;
};

type GoalClipRequest = {
  highlight: ProfileHighlightRow;
  source_video_id: string;
  goal_occurred_at: string;
  goal_timestamps: unknown;
  stream_started_at: string;
  stream_stopped_at: string | null;
};

type CloudflareEnvelope<T> = {
  success?: boolean;
  result?: T;
  errors?: Array<{ message?: unknown }>;
};

type MatchSource = {
  sourceType: "CLAN" | "SOLO";
  matchId: string;
  sourceVideoId: string;
  streamStartedAt: string;
  streamStoppedAt: string | null;
};

type ReadyMatchSource = MatchSource & {
  durationSeconds: number;
  liveRecording: boolean;
};

type GoalSource = MatchSource & {
  goalOccurredAt: string;
  goalTimestamps: string[];
};

type FunctionContext = {
  admin: SupabaseAnyClient;
  accountId: string;
  apiToken: string;
  customerCode: string;
  userId: string;
};

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("FIELD_SUPABASE_SECRET_KEY") ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const accountId = Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = Deno.env.get("CLOUDFLARE_STREAM_API_TOKEN");
  const customerCode = normalizedCustomerCode(
    Deno.env.get("CLOUDFLARE_STREAM_CUSTOMER_CODE"),
  );
  if (
    !supabaseUrl ||
    !anonKey ||
    !serviceRoleKey ||
    !accountId ||
    !apiToken ||
    !customerCode
  ) {
    return json({ error: "Goal clip processing is not configured." }, 500);
  }

  const bearerToken = readBearerToken(request.headers.get("Authorization"));
  if (!bearerToken) {
    return json({ error: "Sign in to use match clips." }, 401);
  }

  let body: JsonBody;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as SupabaseAnyClient;
  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${bearerToken}` } },
  }) as SupabaseAnyClient;

  const { data: authData, error: authError } = await admin.auth.getUser(
    bearerToken,
  );
  if (authError || !authData.user) {
    return json({ error: "Your session has expired. Sign in again." }, 401);
  }

  const context: FunctionContext = {
    admin,
    accountId,
    apiToken,
    customerCode,
    userId: authData.user.id,
  };

  try {
    const action = normalizedString(body.action)?.toLowerCase();
    if (action === "create") {
      return await createGoalClip(context, userClient, body);
    }
    if (action === "status") {
      return await refreshGoalClip(
        context,
        requireUuid(
          body.highlight_id,
          "Choose a valid clip.",
        ),
      );
    }
    if (action === "goal_download") {
      return await downloadGoalClip(context, body);
    }
    if (action === "custom_clip") {
      return await createCustomClip(context, body);
    }
    if (action === "full_game_download") {
      return await prepareFullGameDownload(context, body);
    }
    if (action === "update_visibility") {
      return await updateHighlightVisibility(context, body);
    }
    if (action === "delete") {
      return await deleteHighlight(context, body);
    }
    throw new HttpError("Choose a valid match clip action.", 400);
  } catch (error) {
    if (error instanceof HttpError) {
      return json({ error: error.message }, error.status);
    }
    console.error("profile-goal-clip failed", error);
    return json({ error: errorMessage(error) }, 500);
  }
});

async function createGoalClip(
  context: FunctionContext,
  userClient: SupabaseAnyClient,
  body: JsonBody,
) {
  const sourceType = normalizedString(body.source_type)?.toUpperCase();
  if (sourceType !== "CLAN" && sourceType !== "SOLO") {
    throw new HttpError("Choose a valid match type.", 400);
  }
  const matchId = requireUuid(body.match_id, "Choose a valid match.");
  const eventId = requireUuid(body.event_id, "Choose a valid goal.");
  const title = normalizedString(body.title);
  if (!title || title.length < 2 || title.length > 80) {
    throw new HttpError("Clip title must be between 2 and 80 characters.", 400);
  }

  const { data, error } = await userClient.rpc("request_profile_goal_clip", {
    source_type_to_use: sourceType,
    source_match_id_to_use: matchId,
    source_event_id_to_use: eventId,
    title_to_use: title,
  });
  if (error) {
    throw new HttpError(error.message, 400);
  }

  const clipRequest = goalClipRequest(data);
  let highlight = clipRequest.highlight;
  if (
    highlight.processing_status === "READY" && highlight.provider_video_id &&
    highlight.video_url &&
    highlight.download_url
  ) {
    return json({ highlight });
  }
  if (
    highlight.provider_source_video_id &&
    highlight.clip_start_seconds != null &&
    highlight.clip_end_seconds != null
  ) {
    return await refreshGoalClip(context, highlight.id);
  }
  if (highlight.processing_status === "FAILED") {
    const { data: retried, error: retryError } = await context.admin
      .from("profile_highlights")
      .update({
        processing_status: "PROCESSING",
        processing_error: null,
        provider_request_started_at: null,
      })
      .eq("id", highlight.id)
      .eq("profile_id", context.userId)
      .is("provider_video_id", null)
      .select(highlightSelect)
      .single();
    if (retryError) throw retryError;
    highlight = profileHighlightRow(retried);
  }

  const { data: claimed, error: claimError } = await context.admin.rpc(
    "claim_profile_goal_clip_provider_request",
    { highlight_id_to_use: highlight.id },
  );
  if (claimError) throw claimError;
  if (claimed !== true) {
    const current = await loadOwnedHighlight(context, highlight.id);
    return json({ highlight: current }, 202);
  }

  try {
    const sourceVideo = await cloudflareRequest<StreamVideo>(
      context,
      `/stream/${encodeURIComponent(clipRequest.source_video_id)}`,
    );
    const sourceDuration = positiveNumber(sourceVideo.duration);
    if (!sourceDuration) {
      throw new HttpError(
        "The match recording duration is not ready yet.",
        409,
      );
    }
    const sourceState = normalizedString(sourceVideo.status?.state)
      ?.toLowerCase();
    if (
      sourceVideo.readyToStream !== true &&
      sourceState !== "ready"
    ) {
      throw new HttpError("The match recording is still processing.", 409);
    }

    const bounds = await goalClipBounds(
      context,
      sourceType,
      matchId,
      eventId,
      clipRequest.source_video_id,
      {
        sourceDuration,
        goalOccurredAt: clipRequest.goal_occurred_at,
        goalTimestamps: timestampList(clipRequest.goal_timestamps),
        streamStartedAt: clipRequest.stream_started_at,
        streamStoppedAt: clipRequest.stream_stopped_at,
      },
    );
    const clipDuration = bounds.end - bounds.start;
    const urls = liveInstantClipUrls(
      context.customerCode,
      clipRequest.source_video_id,
      bounds.start,
      clipDuration,
      clamp(bounds.goal, 0, sourceDuration),
      highlight.title,
    );

    const live = isLiveRecording(sourceVideo);
    const updated = await updateOwnedHighlight(context, highlight.id, {
      provider_source_video_id: clipRequest.source_video_id,
      provider_source_duration_seconds: roundMilliseconds(sourceDuration),
      clip_start_seconds: roundMilliseconds(bounds.start),
      clip_end_seconds: roundMilliseconds(bounds.end),
      duration: formattedDuration(clipDuration),
      thumbnail_url: urls.thumbnail,
      video_url: live ? urls.playback : null,
      processing_status: live ? "READY" : "PROCESSING",
      processing_error: null,
      download_status: live ? "READY" : "PROCESSING",
      download_url: live ? urls.download : null,
    });
    return live
      ? json({ highlight: updated })
      : await startSavedUpload(context, updated);
  } catch (error) {
    await context.admin
      .from("profile_highlights")
      .update({
        processing_status: "FAILED",
        processing_error: errorMessage(error),
        provider_request_started_at: null,
      })
      .eq("id", highlight.id)
      .eq("profile_id", context.userId)
      .is("provider_video_id", null);
    throw error;
  }
}

async function refreshGoalClip(
  context: FunctionContext,
  highlightId: string,
) {
  let highlight = await loadVisibleHighlight(context, highlightId);
  if (
    highlight.source_event_id && highlight.source_type &&
    highlight.source_match_id
  ) {
    const credit = await creditedGoal(
      context.admin,
      highlight.source_type,
      highlight.source_match_id,
      highlight.source_event_id,
    );
    if (!credit) {
      throw new HttpError(
        "That goal was removed from the official score.",
        404,
      );
    }
  }
  if (!highlight.source_type) {
    throw new HttpError("That legacy highlight cannot be processed.", 400);
  }
  const complete = highlight.processing_status === "READY" &&
    highlight.download_status === "READY" && highlight.video_url &&
    highlight.download_url;
  if (
    complete &&
    (highlight.provider_video_id || !highlight.provider_source_video_id)
  ) {
    return json({ highlight });
  }
  if (
    highlight.provider_source_video_id &&
    highlight.clip_start_seconds != null &&
    highlight.clip_end_seconds != null &&
    highlight.clip_end_seconds > highlight.clip_start_seconds
  ) {
    // Existing instant links may belong to an uploaded replacement replay.
    // Bind every incomplete upload to its own asset, including older saved rows.
    if (
      highlight.provider_video_id ||
      !isLiveRecording(
        await cloudflareRequest<StreamVideo>(
          context,
          "/stream/" + encodeURIComponent(highlight.provider_source_video_id),
        ),
      )
    ) {
      return uploadResponse(await syncSavedUpload(context, highlight));
    }
    if (complete || highlight.profile_id !== context.userId) {
      return json({ highlight }, complete ? 200 : 202);
    }
    const clipDuration = highlight.clip_end_seconds -
      highlight.clip_start_seconds;
    const thumbnailTime = highlight.clip_start_seconds +
      Math.min(leadInSeconds, clipDuration / 2);
    const urls = liveInstantClipUrls(
      context.customerCode,
      highlight.provider_source_video_id,
      highlight.clip_start_seconds,
      clipDuration,
      thumbnailTime,
      highlight.title,
    );
    highlight = await updateOwnedHighlight(context, highlight.id, {
      thumbnail_url: urls.thumbnail,
      video_url: urls.playback,
      processing_status: "READY",
      processing_error: null,
      download_status: "READY",
      download_url: urls.download,
    });
    return json({ highlight });
  }
  return json(
    { highlight },
    highlight.processing_status === "FAILED" ? 200 : 202,
  );
}

async function updateHighlightVisibility(
  context: FunctionContext,
  body: JsonBody,
) {
  const highlightId = requireUuid(
    body.highlight_id,
    "Choose a valid clip.",
  );
  if (typeof body.is_public !== "boolean") {
    throw new HttpError("Choose whether the clip is public or private.", 400);
  }
  const highlight = await updateOwnedHighlight(context, highlightId, {
    is_public: body.is_public,
  });
  return json({ highlight });
}

async function deleteHighlight(
  context: FunctionContext,
  body: JsonBody,
) {
  const highlightId = requireUuid(
    body.highlight_id,
    "Choose a valid clip.",
  );
  const { data, error } = await context.admin
    .from("profile_highlights")
    .delete()
    .eq("id", highlightId)
    .eq("profile_id", context.userId)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError("Clip not found.", 404);
  return json({ deleted: true, highlight_id: highlightId });
}

async function downloadGoalClip(
  context: FunctionContext,
  body: JsonBody,
) {
  const sourceType = requireSourceType(body.source_type);
  const matchId = requireUuid(body.match_id, "Choose a valid match.");
  const eventId = requireUuid(body.event_id, "Choose a valid goal.");
  const goalSource = await loadGoalSource(
    context,
    sourceType,
    matchId,
    eventId,
  );
  const source = await readyMatchSource(context, goalSource);
  const bounds = await goalClipBounds(
    context,
    sourceType,
    matchId,
    eventId,
    source.sourceVideoId,
    {
      sourceDuration: source.durationSeconds,
      goalOccurredAt: goalSource.goalOccurredAt,
      goalTimestamps: goalSource.goalTimestamps,
      streamStartedAt: goalSource.streamStartedAt,
      streamStoppedAt: goalSource.streamStoppedAt,
    },
  );
  return await prepareClipDownload(
    context,
    source,
    bounds,
    clamp(bounds.goal, 0, source.durationSeconds),
    "Field goal clip",
  );
}

async function createCustomClip(
  context: FunctionContext,
  body: JsonBody,
) {
  const sourceType = requireSourceType(body.source_type);
  const matchId = requireUuid(body.match_id, "Choose a valid match.");
  const start = requiredSeconds(
    body.start_seconds,
    "Choose a valid clip start time.",
  );
  const end = requiredSeconds(
    body.end_seconds,
    "Choose a valid clip end time.",
  );
  if (typeof body.save_to_profile !== "boolean") {
    throw new HttpError("Choose whether to save or download the clip.", 400);
  }
  const saveToProfile = body.save_to_profile;
  const requestedTitle = normalizedString(body.title);
  if (
    saveToProfile &&
    (!requestedTitle || requestedTitle.length < 2 || requestedTitle.length > 80)
  ) {
    throw new HttpError("Clip title must be between 2 and 80 characters.", 400);
  }
  if (requestedTitle && requestedTitle.length > 80) {
    throw new HttpError("Clip title must be 80 characters or fewer.", 400);
  }

  const source = await readyMatchSource(
    context,
    await loadMatchSource(context, sourceType, matchId),
  );
  const bounds = customClipBounds(start, end, source.durationSeconds);
  const title = requestedTitle || "Field match clip";
  const thumb = bounds.start + ((bounds.end - bounds.start) / 2);
  if (!saveToProfile) {
    return await prepareClipDownload(context, source, bounds, thumb, title);
  }
  const media = instantMedia(
    context.customerCode,
    source.sourceVideoId,
    bounds.start,
    bounds.end,
    thumb,
    title,
  );
  const live = source.liveRecording;
  const { data: latest, error: latestError } = await context.admin
    .from("profile_highlights")
    .select("sort_order")
    .eq("profile_id", context.userId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestError) throw latestError;
  const latestSortOrder = typeof latest?.sort_order === "number"
    ? latest.sort_order
    : Number(latest?.sort_order ?? -1);
  const sortOrder = Number.isFinite(latestSortOrder) ? latestSortOrder + 1 : 0;

  const values = {
    profile_id: context.userId,
    title,
    thumbnail_url: media.thumbnail_url,
    video_url: live ? media.video_url : null,
    duration: media.duration,
    views: 0,
    clan_tag: null,
    sort_order: sortOrder,
    source_type: source.sourceType,
    source_match_id: source.matchId,
    source_event_id: null,
    provider_source_video_id: source.sourceVideoId,
    provider_source_duration_seconds: roundMilliseconds(
      source.durationSeconds,
    ),
    provider_video_id: null,
    provider_request_started_at: new Date().toISOString(),
    clip_start_seconds: bounds.start,
    clip_end_seconds: bounds.end,
    processing_status: live ? "READY" : "PROCESSING",
    processing_error: null,
    download_status: live ? "READY" : "PROCESSING",
    download_url: live ? media.download_url : null,
  };
  if (live) {
    const { data, error } = await context.admin.from("profile_highlights")
      .insert(values)
      .select(highlightSelect).single();
    if (error) throw error;
    return json({ highlight: profileHighlightRow(data) });
  }
  // Existing app versions do not send an idempotency key. The same upload,
  // title, owner and selection identify a retry of the same saved custom clip.
  const key = JSON.stringify([
    context.userId,
    source.sourceType,
    source.matchId,
    source.sourceVideoId,
    bounds.start,
    bounds.end,
    title,
  ]);
  const digest = await requestDigest(key);
  const id = [
    digest.slice(0, 8),
    digest.slice(8, 12),
    "5" + digest.slice(13, 16),
    "8" + digest.slice(17, 20),
    digest.slice(20, 32),
  ].join("-");
  const { error } = await context.admin.from("profile_highlights")
    .upsert({ ...values, id }, { onConflict: "id", ignoreDuplicates: true });
  if (error) throw error;
  return await startSavedUpload(context, await loadOwnedHighlight(context, id));
}

function provider(context: FunctionContext): StreamRequest {
  return (path, method, body) => cloudflareRequest(context, path, method, body);
}

function registry(context: FunctionContext, key: string): ClipRegistry {
  const table = () => context.admin.from("uploaded_replay_clip_requests");
  return {
    async read() {
      const { data, error } = await table().select("provider_video_id").eq(
        "request_key",
        key,
      ).maybeSingle();
      if (error) throw error;
      return normalizedString(data?.provider_video_id);
    },
    async claim(token) {
      const { data, error } = await context.admin.rpc(
        "claim_uploaded_replay_clip",
        {
          request_key_to_use: key,
          token_to_use: token,
        },
      );
      if (error) throw error;
      return data === true;
    },
    async save(token, uid) {
      const { data, error } = await table().update({
        provider_video_id: uid,
        claim_token: null,
        claimed_at: null,
      }).eq("request_key", key).eq("claim_token", token).is(
        "provider_video_id",
        null,
      )
        .select("provider_video_id").maybeSingle();
      if (error) throw error;
      return normalizedString(data?.provider_video_id) ?? await this.read();
    },
    async forget(uid) {
      const { error } = await table().update({
        provider_video_id: null,
        claim_token: null,
        claimed_at: null,
      }).eq("request_key", key).eq("provider_video_id", uid);
      if (error) throw error;
    },
  };
}

async function startSavedUpload(
  context: FunctionContext,
  highlight: ProfileHighlightRow,
) {
  if (
    highlight.provider_video_id && highlight.video_url &&
    highlight.download_url &&
    highlight.processing_status === "READY"
  ) return json({ highlight });
  let current = highlight;
  try {
    current = await syncSavedUpload(context, highlight);
  } catch (error) {
    // Creation is already durable. Status and background polling can resume
    // this same selection after a transient provider or network failure.
    if (highlight.processing_status !== "PROCESSING") throw error;
    console.error("Uploaded clip preparation will retry", errorMessage(error));
  }
  const runtime = (globalThis as typeof globalThis & {
    EdgeRuntime?: { waitUntil(task: Promise<void>): void };
  }).EdgeRuntime;
  if (runtime && needsClipRefresh(current)) {
    runtime.waitUntil(
      finishSavedUpload(context, current).catch((error) =>
        console.error(
          "Uploaded clip remains available for status polling",
          errorMessage(error),
        )
      ),
    );
  }
  return uploadResponse(current);
}

function uploadResponse(row: ProfileHighlightRow) {
  return json(
    { highlight: row },
    row.processing_status === "PROCESSING" ? 202 : 200,
  );
}

function needsClipRefresh(row: ProfileHighlightRow) {
  return row.processing_status === "PROCESSING" ||
    (row.processing_status === "READY" && row.download_status === "PROCESSING");
}

async function finishSavedUpload(
  context: FunctionContext,
  row: ProfileHighlightRow,
) {
  const deadline = Date.now() + 110_000;
  while (needsClipRefresh(row) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    row = await syncSavedUpload(context, row);
  }
}

async function syncSavedUpload(
  context: FunctionContext,
  highlight: ProfileHighlightRow,
) {
  const window = {
    source: highlight.provider_source_video_id!,
    start: highlight.clip_start_seconds!,
    end: highlight.clip_end_seconds!,
  };
  const key = "highlight:" + highlight.id;
  const result = await uploadedMedia(
    provider(context),
    registry(context, key),
    key,
    window,
    highlight.provider_video_id,
  );
  const ready = result.state === "ready";
  const failed = result.state === "failed";
  const values = {
    provider_video_id: result.uid,
    processing_status: ready ? "READY" : failed ? "FAILED" : "PROCESSING",
    processing_error: failed ? result.reason : null,
    video_url: ready ? result.playback : null,
    download_url: ready && result.download
      ? namedDownloadUrl(result.download, highlight.title)
      : null,
    download_status: ready && result.download
      ? "READY"
      : failed || (ready && result.downloadFailed)
      ? "FAILED"
      : "PROCESSING",
  };
  // Concurrent polls and goal removal can update this post while Stream is
  // replying. Never overwrite a newer readiness state or a withdrawn goal.
  const { data, error } = await context.admin.from("profile_highlights").update(
    values,
  )
    .eq("id", highlight.id).eq("updated_at", highlight.updated_at).select(
      highlightSelect,
    ).maybeSingle();
  if (error) throw error;
  return data
    ? profileHighlightRow(data)
    : await loadVisibleHighlight(context, highlight.id);
}

async function prepareClipDownload(
  context: FunctionContext,
  source: ReadyMatchSource,
  bounds: { start: number; end: number },
  thumb: number,
  title: string,
) {
  const media = instantMedia(
    context.customerCode,
    source.sourceVideoId,
    bounds.start,
    bounds.end,
    thumb,
    title,
  );
  if (source.liveRecording) return json({ media });
  const window: ClipWindow = {
    source: source.sourceVideoId,
    start: media.start_seconds,
    end: media.end_seconds,
  };
  const key = [
    "download",
    window.source,
    Math.round(window.start * 1000),
    Math.round(window.end * 1000),
  ].join(":");
  const store = registry(context, key);
  let uid: string | null = null;
  // Released apps require a finished MP4 in the response and do not poll this
  // action. Keep its UID across requests if encoding outlasts this invocation.
  const deadline = Date.now() + 110_000;
  do {
    const result = await uploadedMedia(
      provider(context),
      store,
      key,
      window,
      uid,
    );
    uid = result.uid;
    if (result.state === "failed") throw new HttpError(result.reason, 502);
    if (result.state === "ready") {
      if (result.download) {
        return json({
          media: {
            ...media,
            video_url: result.playback,
            download_url: namedDownloadUrl(result.download, title),
          },
        });
      }
      if (result.downloadFailed) {
        throw new HttpError(
          "The provider could not prepare this clip download. Try again.",
          502,
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
  } while (Date.now() < deadline);
  throw new HttpError(
    "Your clip is still processing. Try downloading it again in a moment.",
    409,
  );
}

async function prepareFullGameDownload(
  context: FunctionContext,
  body: JsonBody,
) {
  const sourceType = requireSourceType(body.source_type);
  const matchId = requireUuid(body.match_id, "Choose a valid match.");
  const source = await readyMatchSource(
    context,
    await loadMatchSource(context, sourceType, matchId),
  );
  let downloads = await cloudflareRequest<StreamDownloads>(
    context,
    `/stream/${encodeURIComponent(source.sourceVideoId)}/downloads`,
  );
  if (!downloads.default) {
    downloads = await cloudflareRequest<StreamDownloads>(
      context,
      `/stream/${encodeURIComponent(source.sourceVideoId)}/downloads`,
      "POST",
    );
  }
  const result = downloads.default;
  if (!result) {
    return json({ status: "PROCESSING" }, 202);
  }
  const providerStatus = normalizedString(result?.status)?.toLowerCase();
  const providerUrl = normalizedString(result?.url);
  if (providerStatus === "ready" && providerUrl) {
    return json({
      status: "READY",
      download_url: namedDownloadUrl(providerUrl, "Field_full_match"),
    });
  }
  if (providerStatus === "error") {
    return json({
      status: "FAILED",
      error: "Cloudflare could not prepare this match download.",
    });
  }
  if (providerStatus === "inprogress") {
    return json({ status: "PROCESSING" }, 202);
  }
  throw new HttpError("Cloudflare returned an invalid download status.", 502);
}

async function loadGoalSource(
  context: FunctionContext,
  sourceType: "CLAN" | "SOLO",
  matchId: string,
  eventId: string,
): Promise<GoalSource> {
  const source = await loadMatchSource(context, sourceType, matchId);
  const credit = await creditedGoal(
    context.admin,
    sourceType,
    matchId,
    eventId,
  );
  if (!credit) {
    throw new HttpError("That goal is not available in this replay.", 404);
  }
  return {
    ...source,
    goalOccurredAt: credit.occurredAt,
    goalTimestamps: credit.timestamps,
  };
}

async function loadMatchSource(
  context: FunctionContext,
  sourceType: "CLAN" | "SOLO",
  matchId: string,
): Promise<MatchSource> {
  const matchTable = sourceType === "CLAN" ? "fixtures" : "open_queue_games";
  const broadcastTable = sourceType === "CLAN"
    ? "fixture_broadcasts"
    : "open_queue_broadcasts";
  const matchColumn = sourceType === "CLAN" ? "fixture_id" : "game_id";
  const { data: match, error: matchError } = await context.admin
    .from(matchTable)
    .select("id,status")
    .eq("id", matchId)
    .maybeSingle();
  if (matchError) throw matchError;
  if (normalizedString(match?.status)?.toUpperCase() !== "FINAL") {
    throw new HttpError("Clips are available after the match is final.", 409);
  }

  const { data: broadcast, error: broadcastError } = await context.admin
    .from(broadcastTable)
    .select(
      `${matchColumn},status,active_video_id,stream_started_at,stream_stopped_at`,
    )
    .eq(matchColumn, matchId)
    .maybeSingle();
  if (broadcastError) throw broadcastError;
  const sourceVideoId = normalizedString(broadcast?.active_video_id);
  const streamStartedAt = normalizedString(broadcast?.stream_started_at);
  if (
    normalizedString(broadcast?.status)?.toUpperCase() !== "REPLAY_READY" ||
    !sourceVideoId ||
    !streamStartedAt
  ) {
    throw new HttpError("The match recording is not ready yet.", 409);
  }
  return {
    sourceType,
    matchId,
    sourceVideoId,
    streamStartedAt,
    streamStoppedAt: normalizedString(broadcast?.stream_stopped_at),
  };
}

async function readyMatchSource(
  context: FunctionContext,
  source: MatchSource,
): Promise<ReadyMatchSource> {
  const sourceVideo = await cloudflareRequest<StreamVideo>(
    context,
    `/stream/${encodeURIComponent(source.sourceVideoId)}`,
  );
  const durationSeconds = positiveNumber(sourceVideo.duration);
  if (!durationSeconds) {
    throw new HttpError("The match recording duration is not ready yet.", 409);
  }
  const sourceState = normalizedString(sourceVideo.status?.state)
    ?.toLowerCase();
  if (sourceVideo.readyToStream !== true && sourceState !== "ready") {
    throw new HttpError("The match recording is still processing.", 409);
  }
  return {
    ...source,
    durationSeconds,
    liveRecording: isLiveRecording(sourceVideo),
  };
}

async function goalClipBounds(
  context: FunctionContext,
  sourceType: string,
  matchId: string,
  eventId: string,
  videoId: string,
  legacy: Parameters<typeof replayClipBounds>[0],
) {
  const { data, error } = await context.admin.from("replay_goal_scans")
    .select("status,goal_positions").match({
      source_type: sourceType,
      match_id: matchId,
      video_id: videoId,
    }).maybeSingle();
  if (error) throw error;
  if (!data) return replayClipBounds(legacy);
  if (data.status === "pending") {
    throw new HttpError("Goal highlights are still processing.", 409);
  }
  const offset = data.goal_positions?.[eventId];
  const bounds = typeof offset === "number"
    ? scannedWindow(offset, legacy.sourceDuration)
    : null;
  if (!bounds) {
    throw new HttpError(
      "That goal could not be located in the recording.",
      409,
    );
  }
  return bounds;
}

function replayClipBounds({
  sourceDuration,
  goalOccurredAt,
  goalTimestamps,
  streamStartedAt,
  streamStoppedAt,
}: {
  sourceDuration: number;
  goalOccurredAt: string;
  goalTimestamps: string[];
  streamStartedAt: string;
  streamStoppedAt: string | null;
}) {
  const startedOrigin = timestampSeconds(
    streamStartedAt,
    "The recording start time is invalid.",
  );
  const goal = timestampSeconds(
    goalOccurredAt,
    "The goal timestamp is invalid.",
  );
  const goals = goalTimestamps.map((value) =>
    timestampSeconds(value, "A goal timestamp is invalid.")
  );

  let replayOrigin = startedOrigin;
  if (streamStoppedAt && sourceDuration > 0) {
    const stoppedOrigin = timestampSeconds(
      streamStoppedAt,
      "The recording stop time is invalid.",
    ) - sourceDuration;
    const startedUsable = usableHighlightCount(
      goals,
      startedOrigin,
      sourceDuration,
    );
    const stoppedUsable = usableHighlightCount(
      goals,
      stoppedOrigin,
      sourceDuration,
    );
    // Match the app: on a tie, the stop-derived recording boundary wins.
    replayOrigin = startedUsable > stoppedUsable
      ? startedOrigin
      : stoppedOrigin;
  }

  const goalOffset = goal - replayOrigin;
  const start = Math.max(0, goalOffset - leadInSeconds);
  const end = Math.min(sourceDuration, goalOffset + followThroughSeconds);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new HttpError(
      "That goal falls outside the available match recording.",
      409,
    );
  }
  return { start, end, goal: goalOffset };
}

function customClipBounds(
  requestedStart: number,
  requestedEnd: number,
  sourceDuration: number,
) {
  const start = roundMilliseconds(requestedStart);
  const end = roundMilliseconds(requestedEnd);
  if (start < 0 || end <= start) {
    throw new HttpError("The clip end must be after its start.", 400);
  }
  if ((end - start) > 60) {
    throw new HttpError("A custom clip can be at most 60 seconds.", 400);
  }
  const roundedSourceDuration = roundMilliseconds(sourceDuration);
  if (start >= roundedSourceDuration || end > roundedSourceDuration) {
    throw new HttpError(
      "The selected clip falls outside the match recording.",
      400,
    );
  }
  return {
    start,
    end,
  };
}

function usableHighlightCount(
  goalTimestamps: number[],
  replayOrigin: number,
  replayDuration: number,
) {
  let count = 0;
  for (const goalTimestamp of goalTimestamps) {
    const offset = goalTimestamp - replayOrigin;
    const end = offset + followThroughSeconds;
    if (end <= 0) continue;
    const start = Math.max(0, offset - leadInSeconds);
    if (start < replayDuration) count += 1;
  }
  return count;
}

async function loadOwnedHighlight(
  context: FunctionContext,
  highlightId: string,
) {
  const { data, error } = await context.admin
    .from("profile_highlights")
    .select(highlightSelect)
    .eq("id", highlightId)
    .eq("profile_id", context.userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError("Goal clip not found.", 404);
  return profileHighlightRow(data);
}

async function loadVisibleHighlight(
  context: FunctionContext,
  highlightId: string,
) {
  const { data, error } = await context.admin
    .from("profile_highlights")
    .select(highlightSelect)
    .eq("id", highlightId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError("Goal clip not found.", 404);
  const highlight = profileHighlightRow(data);
  if (!highlight.is_public && highlight.profile_id !== context.userId) {
    throw new HttpError("Goal clip not found.", 404);
  }
  return highlight;
}

async function updateOwnedHighlight(
  context: FunctionContext,
  highlightId: string,
  values: Record<string, unknown>,
) {
  const { data, error } = await context.admin
    .from("profile_highlights")
    .update(values)
    .eq("id", highlightId)
    .eq("profile_id", context.userId)
    .select(highlightSelect)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError("Clip not found.", 404);
  return profileHighlightRow(data);
}

async function cloudflareRequest<T>(
  context: FunctionContext,
  path: string,
  method = "GET",
  body?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${context.accountId}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${context.apiToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
  if (
    response.status === 404 && method === "GET" &&
    /^\/stream\/[^/?]+$/.test(path)
  ) {
    throw new MissingStreamAsset("This recording is no longer available.");
  }
  const raw = await response.text();
  let payload: CloudflareEnvelope<T>;
  try {
    payload = raw ? JSON.parse(raw) as CloudflareEnvelope<T> : {};
  } catch {
    throw new HttpError("Cloudflare returned an invalid response.", 502);
  }
  if (!response.ok || payload.success === false || payload.result == null) {
    const providerMessage = payload.errors?.map((entry) =>
      normalizedString(entry.message)
    ).filter((value): value is string => value != null).join(" ");
    throw new HttpError(
      providerMessage || `Cloudflare request failed (${response.status}).`,
      response.status >= 500 ? 502 : 409,
    );
  }
  return payload.result;
}

function goalClipRequest(value: unknown): GoalClipRequest {
  const row = objectValue(value);
  const highlight = profileHighlightRow(row.highlight);
  const sourceVideoId = normalizedString(row.source_video_id);
  const goalOccurredAt = normalizedString(row.goal_occurred_at);
  const streamStartedAt = normalizedString(row.stream_started_at);
  if (!sourceVideoId || !goalOccurredAt || !streamStartedAt) {
    throw new Error("The goal clip request is incomplete.");
  }
  return {
    highlight,
    source_video_id: sourceVideoId,
    goal_occurred_at: goalOccurredAt,
    goal_timestamps: row.goal_timestamps,
    stream_started_at: streamStartedAt,
    stream_stopped_at: normalizedString(row.stream_stopped_at),
  };
}

function profileHighlightRow(value: unknown): ProfileHighlightRow {
  const row = objectValue(value);
  const id = normalizedString(row.id);
  const profileId = normalizedString(row.profile_id);
  const title = normalizedString(row.title);
  if (!id || !profileId || !title) {
    throw new Error("The goal clip response is invalid.");
  }
  return row as unknown as ProfileHighlightRow;
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object response.");
  }
  return value as Record<string, unknown>;
}

function timestampList(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map(normalizedString).filter((item): item is string =>
    item != null
  );
}

function timestampSeconds(value: string, message: string) {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new HttpError(message, 409);
  return milliseconds / 1000;
}

function positiveNumber(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function liveInstantClipUrls(
  customerCode: string,
  videoId: string,
  startSeconds: number,
  durationSeconds: number,
  thumbnailSeconds: number,
  title: string,
) {
  const base =
    `https://customer-${customerCode}.cloudflarestream.com/${videoId}`;
  const time = `${roundMilliseconds(startSeconds)}s`;
  const duration = `${roundMilliseconds(durationSeconds)}s`;
  const clipQuery = new URLSearchParams({ time, duration }).toString();
  const fileName = `${safeProviderName(title).replaceAll(" ", "_")}.mp4`;
  const downloadQuery = new URLSearchParams({
    time,
    duration,
    filename: fileName,
  }).toString();
  const thumbnailQuery = new URLSearchParams({
    time: `${roundMilliseconds(thumbnailSeconds)}s`,
  }).toString();
  return {
    playback: `${base}/manifest/clip.m3u8?${clipQuery}`,
    download: `${base}/clip.mp4?${downloadQuery}`,
    thumbnail: `${base}/thumbnails/thumbnail.jpg?${thumbnailQuery}`,
  };
}

function instantMedia(
  customerCode: string,
  videoId: string,
  startSeconds: number,
  endSeconds: number,
  thumbnailSeconds: number,
  title: string,
) {
  const start = roundMilliseconds(startSeconds);
  const end = roundMilliseconds(endSeconds);
  const durationSeconds = roundMilliseconds(end - start);
  const urls = liveInstantClipUrls(
    customerCode,
    videoId,
    start,
    durationSeconds,
    thumbnailSeconds,
    title,
  );
  return {
    video_url: urls.playback,
    download_url: urls.download,
    thumbnail_url: urls.thumbnail,
    duration: formattedDuration(durationSeconds),
    duration_seconds: durationSeconds,
    start_seconds: start,
    end_seconds: end,
  };
}

function namedDownloadUrl(url: string, fileName: string) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("filename", safeProviderName(fileName));
    return parsed.toString();
  } catch {
    throw new HttpError("Cloudflare returned an invalid download URL.", 502);
  }
}

function normalizedCustomerCode(value: unknown) {
  const raw = normalizedString(value);
  if (!raw) return null;
  const withoutProtocol = raw.replace(/^https?:\/\//i, "");
  const customerCode = withoutProtocol
    .split("/")[0]
    .replace(/\.$/, "")
    .replace(/^customer-/i, "")
    .replace(/\.cloudflarestream\.com$/i, "");
  return /^[a-z0-9-]+$/i.test(customerCode) ? customerCode : null;
}

function formattedDuration(seconds: number) {
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  return `${minutes}:${String(rounded % 60).padStart(2, "0")}`;
}

function safeProviderName(title: string) {
  return title.replace(/[^a-z0-9 _-]/gi, "").trim().slice(0, 80) ||
    "Field goal clip";
}

function roundMilliseconds(value: number) {
  return Math.round(value * 1000) / 1000;
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function requireUuid(value: unknown, message: string) {
  const string = normalizedString(value);
  if (!string || !isUuid(string)) throw new HttpError(message, 400);
  return string;
}

function requireSourceType(value: unknown): "CLAN" | "SOLO" {
  const sourceType = normalizedString(value)?.toUpperCase();
  if (sourceType !== "CLAN" && sourceType !== "SOLO") {
    throw new HttpError("Choose a valid match type.", 400);
  }
  return sourceType;
}

function requiredSeconds(value: unknown, message: string) {
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds)) throw new HttpError(message, 400);
  return seconds;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}

function normalizedString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readBearerToken(value: string | null) {
  const match = value?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return "Could not process this match clip.";
}

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    },
  });
}

const highlightSelect = `
  id,
  profile_id,
  title,
  thumbnail_url,
  video_url,
  duration,
  views,
  clan_tag,
  sort_order,
  source_type,
  source_match_id,
  source_event_id,
  provider_source_video_id,
  provider_source_duration_seconds,
  provider_video_id,
  provider_request_started_at,
  clip_start_seconds,
  clip_end_seconds,
  processing_status,
  processing_error,
  download_status,
  download_url,
  is_public,
  created_at,
  updated_at
`;
