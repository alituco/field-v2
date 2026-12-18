import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveFieldEnvironment } from "./app-environment";

// Staff SMS and player authentication have separate credentials, numbers and consent.
export function staffSmsConfig() {
  const { environment, error } = resolveFieldEnvironment();
  const origin = process.env.STAFF_OPS_URL?.replace(/\/$/, "");
  const account = process.env.STAFF_TWILIO_ACCOUNT_SID;
  const token = process.env.STAFF_TWILIO_AUTH_TOKEN;
  const verify = process.env.STAFF_TWILIO_VERIFY_SID;
  const messaging = process.env.STAFF_TWILIO_MESSAGING_SID;
  const allowlist = (process.env.STAFF_SMS_ALLOWLIST ?? "").split(",").map(x => x.trim()).filter(Boolean);
  if (error || process.env.STAFF_SMS_ENABLED !== "true" || !origin || !account || !token || !verify || !messaging ||
      !/^AC[a-f\d]{32}$/i.test(account) || !/^VA[a-f\d]{32}$/i.test(verify) || !/^MG[a-f\d]{32}$/i.test(messaging)) return null;
  if (environment === "staging" && origin === "https://ops-staging.field.bh" && allowlist.length > 0 ||
      environment === "production" && ["https://field-ops-production.vercel.app", "https://ops.field.bh"].includes(origin)) {
    return { account, token, verify, messaging, origin, allowlist };
  }
  return null;
}

type Config = NonNullable<ReturnType<typeof staffSmsConfig>>;
export function allowedPhone(config: Config, phone: string) {
  return /^\+(1[2-9]\d{9}|973\d{8})$/.test(phone) &&
    (!config.allowlist.length || config.allowlist.includes(phone));
}

async function twilio(config: Config, url: string, fields?: Record<string, string>) {
  const response = await fetch(url, {
    method: fields ? "POST" : "GET",
    headers: { "Authorization": "Basic " + Buffer.from(config.account + ":" + config.token).toString("base64") },
    body: fields ? new URLSearchParams(fields) : undefined,
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6500),
  });
  const data = await response.json() as { sid?: string; to?: string; status?: string; code?: number; error_code?: number };
  return { data, ok: response.ok, status: response.status };
}

export async function verifyStaffPhone(config: Config, phone: string, code?: string) {
  if (!allowedPhone(config, phone)) return false;
  const resource = code ? "VerificationCheck" : "Verifications";
  const result = await twilio(config, "https://verify.twilio.com/v2/Services/" + config.verify + "/" + resource,
    code ? { To: phone, Code: code } : { To: phone, Channel: "sms" });
  return result.ok && result.data.to === phone && result.data.status === (code ? "approved" : "pending");
}

type StaffMessage = {
  id: string; ticket: string; phone: string | null; providerId: string | null; target: string;
  title: string; kind: "CLAN" | "SOLO"; description: string; review: boolean;
  audience: "ADMIN" | "FORMER" | "SHIFT" | "UPLOAD";
};

export function smsText(origin: string, message: StaffMessage) {
  const link = message.review ? "/admin/recordings?matchId=" + message.target :
    message.audience === "ADMIN" ? "/admin/monitor" :
    message.audience === "SHIFT" ? "/?game=" + message.kind + ":" + message.target : "/?inbox=1";
  return ["Fieldrush", message.title, message.description, origin + link, "Reply STOP to opt out."].join("\n");
}

async function deliver(config: Config, job: StaffMessage) {
  const endpoint = "https://api.twilio.com/2010-04-01/Accounts/" + config.account + "/Messages";
  try {
    if (!job.providerId && (!job.phone || !allowedPhone(config, job.phone))) return { outcome: "BLOCKED" };
    if (job.providerId && !/^SM[\da-f]{32}$/i.test(job.providerId)) return { outcome: "UNKNOWN" };
    const { data, ok, status } = job.providerId ?
      await twilio(config, endpoint + "/" + job.providerId + ".json") :
      await twilio(config, endpoint + ".json", {
        MessagingServiceSid: config.messaging, To: job.phone!, Body: smsText(config.origin, job),
      });
    if (data.code === 21610 || data.error_code === 21610) return { outcome: "OPTED_OUT" };
    // A 429 explicitly rejects submission. On timeouts or ambiguous responses we
    // cannot know if the request was accepted, so never send a duplicate.
    if (status === 429) return { outcome: "RETRY" };
    if (!ok) return { outcome: status >= 500 ? "UNKNOWN" : "FAILED" };
    if (!data.sid || !/^SM[\da-f]{32}$/i.test(data.sid) ||
       (job.providerId && data.sid !== job.providerId)) return { outcome: "UNKNOWN" };
    const outcome = data.status === "delivered" ? "DELIVERED" :
      ["failed", "undelivered", "canceled"].includes(data.status ?? "") ? "FAILED" : "ACCEPTED";
    return { outcome, providerId: data.sid };
  } catch {
    return { outcome: "UNKNOWN" };
  }
}

export async function dispatchStaffSms(db: SupabaseClient, config: Config) {
  const deadline = Date.now() + 25_000;
  let processed = 0;
  while (processed < 30 && Date.now() < deadline) {
    const { data, error } = await db.rpc("ops_sms_claim");
    if (error) throw new Error("Could not read the delivery queue.");
    if (!data) break;
    const job = data as StaffMessage;
    const result = await deliver(config, job);
    const { error: writeError } = await db.rpc("ops_sms_finish", {
      message_id: job.id, ticket: job.ticket, outcome: result.outcome, provider_id: result.providerId ?? null,
    });
    if (writeError) throw new Error("Could not confirm the delivery attempt.");
    processed++;
  }
  return processed;
}
