import { NextRequest, NextResponse } from "next/server";
import { parseAnnouncement } from "@/lib/admin-announcements";
import { adminOnly, isRefereeContext, requireReferee } from "@/lib/referee-session";

const headers = { "Cache-Control": "private, no-store" };
const failed = (status: number, error: string) => NextResponse.json({ error }, { status, headers });
const unknown = () => failed(503, "Could not confirm publication. Retry this same announcement.");

export async function POST(request: NextRequest) {
  const context = await requireReferee(request);
  if (!isRefereeContext(context)) return context;
  const denied = adminOnly(context.referee);
  if (denied) return denied;

  let publication;
  try {
    const { confirmedAudience, ...draft } = await request.json();
    publication = parseAnnouncement(draft);
    const lifetime = Date.parse(publication.expiresAt) - Date.now();
    if (confirmedAudience !== publication.audience || lifetime <= 0 || lifetime > 30 * 86_400_000) {
      return failed(400, "Review the expiry and confirm the selected audience.");
    }
  } catch {
    return failed(400, "Check the announcement details and preview again.");
  }

  try {
    // The RPC checks city availability, consent and actor privileges in the same transaction.
    const { data, error } = await context.db.rpc("admin_publish_fieldrush_news", {
      actor_admin_id: context.referee.profileId,
      publication_id_to_use: publication.publicationId,
      title_to_use: publication.title,
      body_to_use: publication.body,
      reason_to_use: publication.reason,
      expires_at_to_use: publication.expiresAt,
      confirmed_to_use: true,
      audience_to_use: publication.audience,
    });
    if (error?.code === "42501") return failed(403, "An active admin account is required.");
    if (error?.code === "22023") return failed(400, "Check the audience and expiry, then review again.");
    if (error || data?.id !== publication.publicationId || data.audience !== publication.audience ||
      !Number.isSafeInteger(data.recipients) || data.recipients < 0 || typeof data.already_published !== "boolean") {
      return unknown();
    }
    return NextResponse.json({ id: data.id, audience: data.audience, recipients: data.recipients,
      alreadyPublished: data.already_published }, { headers });
  } catch {
    return unknown();
  }
}
