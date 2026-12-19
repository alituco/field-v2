import { NextRequest, NextResponse } from "next/server";
import { hashBroadcastCredential, publicBroadcastSession } from "@/lib/broadcast-pairing";
import { issueLink } from "@/lib/broadcast-link";
import { createSupabaseAdmin } from "@/lib/supabase-admin";

const headers = { "Cache-Control": "no-store" };
export async function POST(request: NextRequest) {
  try {
    if (Number(request.headers.get("content-length")) > 2048) throw new Error();
    const { deviceToken, displayName, action } = await request.json();
    if (typeof deviceToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(deviceToken)) throw new Error();
    const digest = hashBroadcastCredential(deviceToken);
    if (action === "create") return NextResponse.json(issueLink(request.nextUrl.origin, digest, displayName), { headers });
    if (action !== "poll") throw new Error();
    const { data, error } = await createSupabaseAdmin().rpc("broadcast_device_session", { credential_hash: digest });
    if (error && error.code !== "42501") return NextResponse.json({ error: "Unable to check pairing. Try again." }, { status: 503 });
    return NextResponse.json(data?.deviceKey ? { pending: false, session: publicBroadcastSession(data) } : { pending: true }, { headers });
  } catch {
    return NextResponse.json({ error: "Could not open laptop link. Refresh the QR code." }, { status: 400 });
  }
}
