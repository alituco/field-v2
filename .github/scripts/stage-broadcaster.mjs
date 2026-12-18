import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const { GITHUB_SHA: sha, GITHUB_REF: ref, GITHUB_EVENT_NAME: event, PROJECT_REF: project, SERVICE_ROLE: secret } = process.env;
if (!secret || event !== "push" || ref !== "refs/heads/staging" || project !== "nfdkdhdevpstfspazbfn" || !/^[0-9a-f]{40}$/.test(sha)) {
  throw new Error("Private staging credentials and a staging branch push are required.");
}
const bucket = "broadcaster-lab";
const base = "https://nfdkdhdevpstfspazbfn.supabase.co/storage/v1/";
async function storage(path, body, mime = "application/json") {
  for (let retry = 0; retry < 4; retry++) {
    const r = await fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: { apikey: secret, Authorization: "Bearer " + secret, "Content-Type": mime, "x-upsert": "true", "cache-control": "0" },
      body,
    }).catch(() => null);
    if (r?.ok) return r;
    if (r && r.status < 500 && r.status !== 429) throw new Error("Storage returned " + r.status + " for " + path);
    await sleep(1000 * (retry+1));
  }
  throw new Error("Storage unavailable for " + path);
}
const buckets = await (await storage("bucket")).json();
const current = buckets.find(b => b.id === bucket);
if (current?.public) throw new Error("Refusing to upload to a public bucket.");
if (!current) await storage("bucket", JSON.stringify({ id: bucket, name: bucket, public: false }));

const { version } = JSON.parse(await readFile("broadcaster/package.json","utf8"));
const files = await readdir("installers");
const manifest = {};
const partSize = 16 * 1024 * 1024;
for (const [platform, ext] of [["mac-arm64","dmg"],["mac-x64","dmg"],["win-x64","exe"]]) {
  const name = "Fieldrush-Broadcaster-" + version + "-" + platform + "." + ext;
  if (!files.includes(name)) throw new Error("Missing " + name);
  const bytes = await readFile("installers/" + name);
  const magic = ext === "exe" ? bytes.subarray(0,2).toString() : bytes.subarray(-512,-508).toString();
  if (magic !== (ext === "exe" ? "MZ" : "koly") || bytes.length < 10_000_000) throw new Error("Invalid installer " + name);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const check = createHash("sha256");
  let count = 0;
  // Private parts fit staging storage limits. A single manifest swap commits the verified set.
  for (let start = 0; start < bytes.length; start += partSize) {
    const path = bucket + "/" + hash + "/" + count++;
    await storage("object/" + path, bytes.subarray(start,start+partSize), "application/octet-stream");
    check.update(new Uint8Array(await (await storage("object/authenticated/" + path)).arrayBuffer()));
  }
  if (check.digest("hex") !== hash) throw new Error("Readback mismatch for " + name);
  console.log(name, hash);
  manifest[platform] = { name, hash, count, size: bytes.length };
}
await storage("object/" + bucket + "/current.json", JSON.stringify({ sha, manifest }));
