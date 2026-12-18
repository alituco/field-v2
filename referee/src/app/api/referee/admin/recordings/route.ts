import { NextRequest, NextResponse } from "next/server";
import { adminOnly, isRefereeContext, requireReferee } from "@/lib/referee-session";
import { cloudflareRecoveryProvider, recoveryId, reviewBroadcastRecovery } from "@/lib/broadcast-recovery";

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const denied = adminOnly(context.referee);
  if (denied) return denied;
  const query = request.nextUrl.searchParams;
  const page = Number(query.get("page") ?? 0);
  if (!Number.isInteger(page) || page < 0 || page > 100000) return reply({ error: "Invalid page." }, 400);
  try {
    const { data, error } = await context.db.rpc("list_broadcast_recordings", {
      actor_id: context.referee.profileId, queue_name: query.get("view") ?? "queue", offset_rows: 20 * page,
      target_match: query.has("matchId") ? recoveryId(query.get("matchId")) : null,
      target_upload: query.has("uploadId") ? recoveryId(query.get("uploadId")) : null,
    });
    if (error || !Array.isArray(data)) return reply({ error: "Could not load recordings. Please refresh." }, 500);
    return reply({ items: data.slice(0, 20), hasNext: data.length > 20 });
  } catch {
    return reply({ error: "Check the game and upload IDs." }, 400);
  }
}

export async function POST(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const denied = adminOnly(context.referee);
  if (denied) return denied;
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Choose a review action.");
    if (body.action === "extend") {
      if (typeof body.deviceKey !== "string" || !/^paired-[a-f0-9-]{36}$/i.test(body.deviceKey)) throw new Error("Choose a prepared laptop.");
      const { data, error } = await context.db.rpc("extend_broadcast_upload", {
        actor_id: context.referee.profileId, target_device: body.deviceKey,
      });
      if (error || !data) throw new Error(error?.message ?? "Could not renew upload access.");
      return reply({ expiresAt: data });
    }
    return reply(await reviewBroadcastRecovery(context, body, cloudflareRecoveryProvider()));
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : "Could not review this upload." }, 400);
  }
}
