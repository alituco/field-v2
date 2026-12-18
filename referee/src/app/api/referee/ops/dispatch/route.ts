import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase-admin";
import { dispatchStaffSms, staffSmsConfig } from "@/lib/staff-sms";

export const maxDuration = 45;

export async function POST(request: NextRequest) {
  const secret = process.env.STAFF_OPS_CRON_SECRET;
  const expected = Buffer.from("Bearer " + secret);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  if (!secret || secret.length < 32 || supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const config = staffSmsConfig();
  if (!config) return NextResponse.json({ enabled: false, processed: 0 });
  try {
    const processed = await dispatchStaffSms(createSupabaseAdmin(), config);
    return NextResponse.json({ enabled: true, processed });
  } catch {
    return NextResponse.json({ error: "SMS dispatch unavailable." }, { status: 503 });
  }
}
