import {
  type ClipRegistry,
  isLiveRecording,
  MissingStreamAsset,
  requestDigest,
  streamDownloadName,
  type StreamRequest,
  type StreamVideo,
  uploadedMedia,
} from "./uploaded-replay.ts";

const window = { source: "replay", start: 4618.927, end: 4630.253 };
const key = "download:replay:4618927:4630253";
const video: StreamVideo = {
  uid: "short",
  clippedFrom: "replay",
  duration: 11.33,
  readyToStream: true,
  playback: { hls: "https://cdn.test/short/manifest/video.m3u8" },
};
const download = "https://cdn.test/short/downloads/default.mp4";

function assert(
  value: unknown,
  reason = "Unexpected clip state",
): asserts value {
  if (!value) throw new Error(reason);
}
function memoryRegistry(initial: string | null = null): ClipRegistry {
  let id = initial, token: string | null = null;
  return {
    read: () => Promise.resolve(id),
    claim(next) {
      if (id || token) return Promise.resolve(false);
      token = next;
      return Promise.resolve(true);
    },
    save(owner, uid) {
      if (token === owner) {
        id = uid;
        token = null;
      }
      return Promise.resolve(id);
    },
    forget(uid) {
      if (uid === id) id = null;
      return Promise.resolve();
    },
  };
}

Deno.test("only a Stream Live source selects instant clipping", () => {
  assert(isLiveRecording({ liveInput: "live-id" }));
  assert(
    !isLiveRecording({ duration: 5117.5 }) &&
      !isLiveRecording({ liveInput: null }),
  );
});

Deno.test("a fractional window gets a distinct encoded asset; queued video and MP4 become ready separately", async () => {
  let creates = 0, polls = 0, downloads = 0, mp4Ready = false;
  const store = memoryRegistry();
  const request: StreamRequest = <T>(
    path: string,
    method = "GET",
    body?: Record<string, unknown>,
  ) => {
    let value: unknown;
    if (path.startsWith("/stream?search=")) value = [];
    else if (path === "/stream/clip") {
      assert(
        method === "POST" && body?.clippedFromVideoUID === "replay" &&
          body.startTimeSeconds === 4618.927 &&
          body.endTimeSeconds === 4630.253,
      );
      creates++;
      value = { uid: "short" };
    } else if (path === "/stream/short") {
      value = ++polls === 1
        ? { uid: "short", readyToStream: false, status: { state: "queued" } }
        : video;
    } else if (path === "/stream/short/downloads") {
      if (method === "POST") downloads++;
      value = mp4Ready
        ? { default: { status: "ready", url: download } }
        : downloads
        ? { default: { status: "inprogress", url: download } }
        : {};
    } else throw new Error(path);
    return Promise.resolve(value as T);
  };
  const one = await uploadedMedia(request, store, key, window, null);
  assert(one.state === "waiting" && one.uid === "short");
  const two = await uploadedMedia(request, store, key, window, null);
  assert(
    two.state === "ready" && two.playback === video.playback!.hls &&
      two.download === null,
  );
  mp4Ready = true;
  const three = await uploadedMedia(request, store, key, window, null);
  assert(three.state === "ready" && three.download === download);
  assert(creates === 1 && downloads === 1);
});

Deno.test("overlapping invocations share the lease and can recover an accepted request", async () => {
  const name = "Fieldrush clip " + await requestDigest(key);
  const store = memoryRegistry();
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => release = resolve);
  const request: StreamRequest = async <T>(path: string) => {
    if (path.startsWith("/stream?search=")) {
      await barrier;
      return [{ ...video, meta: { name } }] as T;
    }
    if (path === "/stream/short") return video as T;
    if (path === "/stream/short/downloads") {
      return { default: { status: "ready", url: download } } as T;
    }
    throw new Error("Repeated provider creation: " + path);
  };
  const first = uploadedMedia(request, store, key, window, null);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const concurrent = await uploadedMedia(request, store, key, window, null);
  assert(concurrent.state === "waiting" && !concurrent.uid);
  release();
  assert((await first).state === "ready");
});

Deno.test("wrong source, full-game duration and expired assets are not published and can be retried", async () => {
  for (
    const problem of [
      { ...video, clippedFrom: "other" },
      { ...video, duration: 5117.5 },
      { ...video, status: { state: "error" } },
      {
        ...video,
        playback: { hls: "https://cdn.test/replay/manifest/video.m3u8" },
      },
      null,
    ]
  ) {
    const store = memoryRegistry("short");
    const request: StreamRequest = <T>(path: string) => {
      assert(path === "/stream/short");
      if (!problem) throw new MissingStreamAsset();
      return Promise.resolve(problem as T);
    };
    const result = await uploadedMedia(request, store, key, window, "short");
    assert(
      result.state === "failed" && result.uid === null &&
        (await store.read()) === null,
    );
  }
});

Deno.test("an MP4 link to the parent match is never returned", async () => {
  const request: StreamRequest = <T>(path: string) =>
    Promise.resolve(
      (path.endsWith("/downloads")
        ? {
          default: {
            status: "ready",
            url: "https://cdn.test/replay/downloads/default.mp4",
          },
        }
        : video) as T,
    );
  const result = await uploadedMedia(
    request,
    memoryRegistry("short"),
    key,
    window,
    "short",
  );
  assert(
    result.state === "ready" && result.download === null &&
      result.downloadFailed,
  );
});

Deno.test("Stream MP4 filenames support released-app titles and already named full matches", () => {
  for (
    const [title, expected] of [
      ["Field match clip", "Field_match_clip.mp4"],
      ["White goal - 2:1!", "White_goal_-_2_1.mp4"],
      ["Field_full_match.mp4", "Field_full_match.mp4"],
      ["   هدف ⚽   ", "Field_goal_clip.mp4"],
    ]
  ) {
    const name = streamDownloadName(title);
    assert(name === expected && /^[a-zA-Z0-9_-]+\.mp4$/.test(name));
  }
});
