type ReplayArguments = {
  kind: "CLAN" | "SOLO";
  target_id: string;
  video_id: string;
  replay_url: string;
  ready_at: string;
  expected_requested_at: string | null;
  recording_started_at: string | null;
  expected_input_id: string | null;
};

export type ReplayClient = {
  rpc(
    name: "sync_broadcast_replay",
    args: ReplayArguments,
  ): PromiseLike<{ data: unknown; error: unknown }>;
};

/** The RPC locks and updates both rows together; a recovered replay always wins. */
export async function syncFinishedRecording(
  client: ReplayClient,
  args: ReplayArguments,
): Promise<"updated" | "stale" | "error"> {
  try {
    const result = await client.rpc("sync_broadcast_replay", args);
    if (result.error || typeof result.data !== "boolean") return "error";
    return result.data ? "updated" : "stale";
  } catch {
    return "error";
  }
}

// The signed callback can complete private processing while the laptop is
// offline. Only the admin route can reserve or publish an uploaded recording.
export function privateUploadUpdate(
  status: string,
  payload: {
    readyToStream?: unknown;
    requireSignedURLs?: unknown;
    duration?: unknown;
    status?: { state?: unknown };
  },
) {
  if (status !== "UPLOADING") return null;
  if (payload.status?.state === "error") {
    return { status: "FAILED", upload_url: null };
  }
  if (
    payload.status?.state === "ready" && payload.readyToStream === true &&
    payload.requireSignedURLs === true &&
    typeof payload.duration === "number" && payload.duration > 0 &&
    payload.duration <= 21600
  ) {
    return {
      status: "PENDING_REVIEW",
      verified_duration: payload.duration,
      upload_url: null,
    };
  }
  return null;
}
