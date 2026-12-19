import { NextRequest, NextResponse } from "next/server";
import { adminOnly, isRefereeContext, requireReferee } from "@/lib/referee-session";
import { allowedPhone, staffSmsConfig, verifyStaffPhone } from "@/lib/staff-sms";

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const error = (message: string, status = 400) => NextResponse.json({ error: message }, { status });

export async function GET(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const monitor = request.nextUrl.searchParams.get("view") === "monitor";
  if (monitor) {
    const denied = adminOnly(context.referee);
    if (denied) return denied;
  }
  const result = await context.db.rpc(monitor ? "ops_monitor" : "ops_inbox", { actor: context.referee.profileId });
  if (result.error || !result.data) return error("Field Ops is temporarily unavailable.", 503);
  return NextResponse.json({ ...result.data, smsAvailable: Boolean(staffSmsConfig()) },
    { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const body = await request.json().catch(() => null);
  // Never forward arbitrary verbs, profile IDs, contacts or verification status to the RPC.
  if (!body || !["read", "arrive", "ack", "disable", "duty_on", "duty_off", "request", "confirm"].includes(body.action)) {
    return error("Choose an inbox action.");
  }
  if (body.action.startsWith("duty_")) {
    const denied = adminOnly(context.referee);
    if (denied) return denied;
  }
  const id = ["arrive", "ack"].includes(body.action) ? body.id : null;
  if (id !== null && (typeof id !== "string" || !uuid.test(id))) return error("Select a valid game or alert.");
  const kind = body.action === "arrive" ? body.kind : null;
  if (body.action === "arrive" && !["SOLO", "CLAN"].includes(kind)) return error("Select a valid game.");
  const act = (action: string, phone: string | null = null) => context.db.rpc("ops_action", {
    actor: context.referee.profileId, action_name: action, item: id, game_kind: kind, phone_to_use: phone,
  });
  if (body.action === "request" || body.action === "confirm") {
    const config = staffSmsConfig();
    if (!config) return error("Staff SMS is disabled in this environment.", 503);
    const phone = typeof body.phone === "string" ? body.phone.replace(/[() .-]/g, "") : "";
    if (!allowedPhone(config, phone)) return error("Use an approved US (+1) or Bahrain (+973) number.");
    const confirming = body.action === "confirm";
    if (!confirming && body.consent !== true) return error("Confirm you want to receive staff messages.");
    if (confirming && (typeof body.code !== "string" || !/^\d{4,10}$/.test(body.code))) return error("Enter the verification code.");
    const { error: limit } = await act(confirming ? "check" : "request", phone);
    if (limit) return error(confirming ? "Request a fresh code." : "Wait before requesting another code.", 429);
    try {
      if (!await verifyStaffPhone(config, phone, confirming ? body.code : undefined)) {
        return error(confirming ? "The verification code is invalid or expired." : "Could not send a verification code.");
      }
      if (confirming && (await act("verify", phone)).error) return error("Could not link this number to your staff account.");
    } catch {
      return error("The verification service is unavailable.", 503);
    }
  } else {
    const { error: failure } = await act(body.action);
    if (failure) return error("This action is no longer available. Refresh your inbox.", 409);
  }
  return NextResponse.json({ ok: true });
}
