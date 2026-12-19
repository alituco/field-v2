import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { hashBroadcastCredential } from "./broadcast-pairing";

// The unauthenticated laptop cannot create database rows. Only the signed-in
// referee can redeem an opaque, short-lived request for an assigned game.
function key(origin: string) {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new Error("Laptop pairing is unavailable.");
  return createHmac("sha256", secret).update("fieldrush/laptop-link/v1/" + origin).digest();
}

export function issueLink(origin: string, tokenHash: string, displayName: string) {
  if (typeof displayName !== "string" || displayName.trim().length < 2 || displayName.trim().length > 120 ||
      /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(displayName)) throw new Error("Choose a laptop name between 2 and 120 characters.");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(origin), nonce);
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const payload = JSON.stringify([tokenHash, displayName.trim(), expiresAt]);
  const link = Buffer.concat([nonce, cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  return { url: origin + "/#link=" + link, expiresAt };
}

export function openLink(origin: string, link: unknown) {
  try {
    if (typeof link !== "string" || !/^[A-Za-z0-9_-]{120,1280}$/.test(link)) throw new Error();
    const bytes = Buffer.from(link, "base64url");
    if (bytes.toString("base64url") !== link) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key(origin), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(-16));
    const [tokenHash, displayName, expiresAt] = JSON.parse(Buffer.concat([
      decipher.update(bytes.subarray(12, -16)), decipher.final(),
    ]).toString("utf8"));
    if (!(Date.parse(expiresAt) > Date.now())) throw new Error();
    return { tokenHash, displayName, expiresAt, linkHash: hashBroadcastCredential(link) };
  } catch {
    throw new Error("This QR code is invalid or expired. Check the environment and refresh it on the laptop.");
  }
}
