import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as announcements from "../src/lib/admin-announcements.ts";

const actorId = "10000000-0000-4000-8000-000000000001";
const publicationId = "20000000-0000-4000-8000-000000000001";
const draft = {
  publicationId, audience: "bahrain", confirmedAudience: "bahrain",
  title: " Upcoming games ", body: "See Fixtures\nfor dates.", reason: "Bahrain opening week",
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};
const source = readFileSync(new URL("../src/app/api/referee/admin/announcements/route.ts", import.meta.url), "utf8");
const ts = createRequire(import.meta.url)("typescript");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function route({ role = "admin", result } = {}) {
  const calls = [];
  const modules = {
    "next/server": { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers }) } },
    "@/lib/admin-announcements": announcements,
    "@/lib/referee-session": {
      requireReferee: async () => role ? { referee: { role, profileId: actorId }, db: { rpc: async (name, args) => {
        calls.push([name, { ...args }]);
        if (result instanceof Error) throw result;
        return result ?? { data: { id: publicationId, audience: args.audience_to_use, recipients: 2, already_published: calls.length > 1, reason: draft.reason } };
      } } } : { status: 401 },
      isRefereeContext: (value) => "referee" in value,
      adminOnly: (value) => value.role === "admin" ? null : { status: 403 },
    },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: (name) => modules[name] });
  return { calls, publish: (body = draft) => exports.POST({ json: async () => body }) };
}

test("announcement publication requires the authenticated admin", async () => {
  for (const [role, status] of [[null, 401], ["referee", 403]]) {
    const api = route({ role });
    assert.equal((await api.publish()).status, status);
    assert.equal(api.calls.length, 0);
  }
});

test("announcement publication rejects implicit or changed audiences, expired drafts and invalid messages", async () => {
  const api = route();
  for (const changes of [
    { audience: "" }, { confirmedAudience: true }, { audience: "global" }, { audience: null, confirmedAudience: null },
    { audience: "Bahrain", confirmedAudience: "Bahrain" }, { actorAdminId: "forged" }, { publicationId: "" },
    { title: "x".repeat(121) }, { body: "x".repeat(301) }, { reason: "    " }, { reason: "short" },
    { body: "Oops\u0000" }, { expiresAt: "tomorrow" }, { expiresAt: new Date(0).toISOString() },
    { expiresAt: new Date(Date.now() + 31 * 86_400_000).toISOString() },
  ]) assert.equal((await api.publish({ ...draft, ...changes })).status, 400);
  assert.equal(api.calls.length, 0);
});

test("city and global publications retain a stable request ID, reason and expiry on retry", async () => {
  for (const audience of ["bahrain", "global"]) {
    const api = route();
    const input = { ...draft, audience, confirmedAudience: audience };
    const result = await api.publish(input);
    assert.equal(result.status, 200);
    assert.match(result.headers["Cache-Control"], /no-store/);
    assert.deepEqual({ ...result.body }, { id: publicationId, audience, recipients: 2, alreadyPublished: false });
    assert.equal((await api.publish(input)).body.alreadyPublished, true);
    assert.deepEqual(api.calls[0], api.calls[1]);
    assert.deepEqual(api.calls[0], ["admin_publish_fieldrush_news", {
      actor_admin_id: actorId, publication_id_to_use: publicationId, title_to_use: "Upcoming games",
      body_to_use: "See Fixtures for dates.", reason_to_use: draft.reason, expires_at_to_use: draft.expiresAt,
      confirmed_to_use: true, audience_to_use: audience,
    }]);
  }
});

test("inactive city and permission failures are safe, uncertain results are never acknowledged", async () => {
  for (const [result, status] of [
    [{ error: { code: "42501", message: "private" } }, 403],
    [{ error: { code: "22023", message: "private" } }, 400],
    [{ error: { code: "08006", message: "private" } }, 503],
    [new Error("private"), 503], [{ data: null }, 503],
    [{ data: { id: publicationId, audience: "global", recipients: 42, already_published: false } }, 503],
  ]) {
    const reply = await route({ result }).publish();
    assert.equal(reply.status, status);
    assert.doesNotMatch(JSON.stringify(reply.body), /private|recipients/);
  }
});
