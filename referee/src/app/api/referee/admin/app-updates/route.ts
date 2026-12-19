import { NextRequest, NextResponse } from "next/server";
import { isPlayerPlatform, readPolicyChange, readUpdatePolicy } from "@/lib/admin-app-updates";
import { adminOnly, isRefereeContext, requireReferee } from "@/lib/referee-session";

const headers = { "Cache-Control": "private, no-store" };
const fail = (status: number, error: string) => NextResponse.json({ error }, { status, headers });
const unavailable = () => fail(503, "Unable to verify the current update policy. Reload before editing.");

export async function GET(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const denied = adminOnly(context.referee);
  if (denied) return denied;

  const platform = request.nextUrl.searchParams.get("platform");
  if (!isPlayerPlatform(platform)) return fail(400, "Choose iOS or Android.");
  try {
    const { data, error } = await context.db.rpc("get_player_update_policy", { p_platform: platform });
    const policy = readUpdatePolicy(data);
    if (error || policy?.platform !== platform) return unavailable();
    return NextResponse.json({ policy }, { headers });
  } catch {
    return unavailable();
  }
}

export async function POST(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const denied = adminOnly(context.referee);
  if (denied) return denied;

  const change = readPolicyChange(await request.json().catch(() => null));
  if (!change) return fail(400, "Check the update details and confirm availability for mandatory updates.");
  try {
    const { data, error } = await context.db.rpc("admin_save_player_update_policy", {
      p_admin_id: context.referee.profileId,
      p_platform: change.platform,
      p_mode: change.mode,
      p_target_version: change.target_version,
      p_target_build: change.target_build,
      p_expected_revision: change.revision,
    });
    if (error?.code === "42501") return fail(403, "An active admin account is required.");
    if (error?.code === "40001") return fail(409, "Another admin changed this policy. Reload to see the latest settings.");
    if (error?.code === "22023") return fail(400, "Check the target version and build.");
    const policy = readUpdatePolicy(data);
    if (error || policy?.platform !== change.platform || policy.mode !== change.mode ||
        policy.target_version !== change.target_version || policy.target_build !== change.target_build ||
        policy.revision !== change.revision + 1) return unavailable();
    return NextResponse.json({ policy }, { headers });
  } catch {
    return unavailable();
  }
}
