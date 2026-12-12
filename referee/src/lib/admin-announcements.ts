import { parseCityId } from "./admin-cities.ts";

export type Announcement = {
  publicationId: string;
  audience: string;
  title: string;
  body: string;
  reason: string;
  expiresAt: string;
};

const keys = ["publicationId", "audience", "title", "body", "reason", "expiresAt"];

export function parseAnnouncement(value: unknown): Announcement {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))) throw new Error("Invalid announcement.");
  const input = value as Record<string, unknown>;
  if (typeof input.publicationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.publicationId)) {
    throw new Error("Invalid announcement ID.");
  }
  if (typeof input.expiresAt !== "string" || !Number.isFinite(Date.parse(input.expiresAt)) ||
    new Date(input.expiresAt).toISOString() !== input.expiresAt) throw new Error("Choose an expiry.");
  function text(key: string, label: string, min: number, max: number) {
    const raw = input[key];
    const result = typeof raw === "string" ? raw.trim().replace(/\s+/gu, " ") : "";
    if (result.length < min || result.length > max || /\p{Cc}/u.test(result)) {
      throw new Error(`${label} must be between ${min} and ${max} characters.`);
    }
    return result;
  }
  return {
    publicationId: input.publicationId,
    audience: parseCityId(input.audience),
    title: text("title", "Title", 2, 120),
    body: text("body", "Message", 2, 300),
    reason: text("reason", "Internal reason", 10, 1000),
    expiresAt: input.expiresAt,
  };
}
