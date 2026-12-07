export type StreamVideo = {
  uid?: string;
  duration?: number;
  liveInput?: string | null;
  readyToStream?: boolean;
  status?: { state?: string; errorReasonText?: string };
  thumbnail?: string;
  playback?: { hls?: string };
  meta?: { name?: string };
  clippedFrom?: string;
};

export type StreamDownloads = {
  default?: { status?: string; url?: string; percentComplete?: number };
};

export type ClipWindow = { source: string; start: number; end: number };
export type StreamRequest = <T>(
  path: string,
  method?: string,
  body?: Record<string, unknown>,
) => Promise<T>;

export type ClipRegistry = {
  read(): Promise<string | null>;
  claim(token: string): Promise<boolean>;
  save(token: string, uid: string): Promise<string | null>;
  forget(uid: string): Promise<void>;
};

export class MissingStreamAsset extends Error {}

// Stream accepts an ASCII filename stem with letters, digits, "_" or "-".
export function streamDownloadName(title: string) {
  const stem = title.trim().replace(/\.mp4$/i, "")
    .replace(/[^a-z0-9_-]+/gi, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  return (stem || "Field_goal_clip") + ".mp4";
}

export function isLiveRecording(video: StreamVideo) {
  return Boolean(video.liveInput?.trim());
}

export async function requestDigest(key: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return Array.from(
    new Uint8Array(bytes),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function invalidClip(video: StreamVideo, window: ClipWindow) {
  if (
    video.uid === window.source ||
    (video.clippedFrom && video.clippedFrom !== window.source)
  ) {
    return "The provider returned the wrong recording for this clip.";
  }
  if (video.status?.state === "error") {
    return "The video provider could not encode this clip.";
  }
  if (video.readyToStream || video.status?.state === "ready") {
    // Allow a small rounding difference in the output frame duration.
    if (
      typeof video.duration !== "number" || !Number.isFinite(video.duration) ||
      video.duration <= 0 ||
      Math.abs(video.duration - (window.end - window.start)) >
        Math.max(0.1, Math.min(1, (window.end - window.start) * .1))
    ) {
      return "The encoded video does not match the selected clip duration.";
    }
  }
  return null;
}

// A lease serializes provider POSTs. The deterministic provider name also
// recovers a POST that succeeded before the function could persist its UID.
async function getOrCreate(
  request: StreamRequest,
  registry: ClipRegistry,
  key: string,
  window: ClipWindow,
) {
  const known = await registry.read();
  if (known) return known;
  const token = crypto.randomUUID();
  if (!await registry.claim(token)) return await registry.read();
  const name = "Fieldrush clip " + await requestDigest(key);
  const matches = await request<StreamVideo[]>(
    "/stream?search=" + encodeURIComponent(name),
  );
  const previous = matches.find((v) =>
    v.uid && v.meta?.name === name && !invalidClip(v, window)
  );
  const video = previous ?? await request<StreamVideo>("/stream/clip", "POST", {
    clippedFromVideoUID: window.source,
    startTimeSeconds: window.start,
    endTimeSeconds: window.end,
    meta: { name },
  });
  if (!video.uid || video.uid === window.source) {
    throw new Error("The provider did not return a separate clip.");
  }
  return await registry.save(token, video.uid);
}

export type UploadedMedia =
  | { state: "waiting"; uid: string | null }
  | { state: "failed"; uid: null; reason: string }
  | {
    state: "ready";
    uid: string;
    playback: string;
    download: string | null;
    downloadFailed: boolean;
  };

export async function uploadedMedia(
  request: StreamRequest,
  registry: ClipRegistry,
  key: string,
  window: ClipWindow,
  knownUid: string | null,
): Promise<UploadedMedia> {
  const uid = knownUid ?? await getOrCreate(request, registry, key, window);
  if (!uid) return { state: "waiting", uid: null };
  const path = "/stream/" + encodeURIComponent(uid);
  let video: StreamVideo;
  try {
    video = await request<StreamVideo>(path);
  } catch (error) {
    if (!(error instanceof MissingStreamAsset)) throw error;
    await registry.forget(uid);
    return {
      state: "failed",
      uid: null,
      reason: "This clip expired. Try preparing it again.",
    };
  }
  const reason = invalidClip(video, window);
  if (reason || video.uid !== uid) {
    await registry.forget(uid);
    return {
      state: "failed",
      uid: null,
      reason: reason ?? "The provider returned the wrong clip.",
    };
  }
  if (
    !(video.readyToStream || video.status?.state === "ready") ||
    !video.playback?.hls
  ) {
    return { state: "waiting", uid };
  }
  if (!onClipAsset(video.playback.hls, uid)) {
    await registry.forget(uid);
    return {
      state: "failed",
      uid: null,
      reason: "The provider returned a playback link for the wrong video.",
    };
  }
  // Readiness of a downloadable MP4 is independent from HLS readiness.
  let { default: mp4 } = await request<StreamDownloads>(path + "/downloads");
  if (!mp4 || mp4.status === "error") {
    ({ default: mp4 } = await request<StreamDownloads>(
      path + "/downloads",
      "POST",
    ));
  }
  if (mp4?.status === "ready" && (!mp4.url || !onClipAsset(mp4.url, uid))) {
    return {
      state: "ready",
      uid,
      playback: video.playback.hls,
      download: null,
      downloadFailed: true,
    };
  }
  return {
    state: "ready",
    uid,
    playback: video.playback.hls,
    download: mp4?.status === "ready" ? mp4.url ?? null : null,
    downloadFailed: mp4?.status === "error",
  };
}

function onClipAsset(address: string, uid: string) {
  const url = URL.parse(address);
  return url?.protocol === "https:" && url.pathname.startsWith("/" + uid + "/");
}
