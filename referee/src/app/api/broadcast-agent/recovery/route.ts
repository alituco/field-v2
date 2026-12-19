import { NextRequest, NextResponse } from "next/server";
import { hashBroadcastCredential } from "@/lib/broadcast-pairing";
import { createSupabaseAdmin } from "@/lib/supabase-admin";
import { cloudflareRecoveryProvider, inspectBroadcastRecovery, prepareBroadcastRecovery } from "@/lib/broadcast-recovery";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });

async function handle(request: NextRequest, inspect: boolean) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!token || !tokenPattern.test(token)) return reply({ error: "Prepare recording access first." }, 401);
  try {
    const db = createSupabaseAdmin();
    const tokenHash = hashBroadcastCredential(token);
    const body = inspect ? {} : await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Choose a recovery action.");
    if (body.action === "authorize") {
      if (typeof body.uploadToken !== "string" || !tokenPattern.test(body.uploadToken) || body.uploadToken === token) {
        throw new Error("Use a separate recording credential.");
      }
      const { data, error } = await db.rpc("authorize_broadcast_upload", {
        credential_hash: tokenHash, upload_hash: hashBroadcastCredential(body.uploadToken),
      });
      if (error || !data) return reply({ error: error?.code === "42501" ? "Pair this laptop with the match first." : "Could not authorize recording access." }, error?.code === "42501" ? 401 : 400);
      return reply(data);
    }
    if (!inspect && body.action !== "prepare") return reply({ error: "An admin must review and publish this upload in Field Ops." }, 403);
    const { data, error } = await db.rpc("broadcast_upload_session", { credential_hash: tokenHash, inspect_only: inspect });
    if (error || !data?.deviceKey) {
      if (error?.code === "42501" || error?.code === "P0001") return reply({ error: error.message }, 401);
      return reply({ error: "Could not check upload access. Try again." }, 503);
    }
    const context = { ...data, db, tokenHash };
    const provider = cloudflareRecoveryProvider();
    return reply(inspect ? await inspectBroadcastRecovery(context, request.nextUrl.searchParams.get("uploadId"), provider)
      : await prepareBroadcastRecovery(context, body, provider));
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : "Could not recover this recording." }, 400);
  }
}

export const GET = (request: NextRequest) => handle(request, true);
export const POST = (request: NextRequest) => handle(request, false);
