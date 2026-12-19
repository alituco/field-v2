import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import * as crypto from "node:crypto";

const ts = createRequire(import.meta.url)("typescript");
const refId = "40000000-0000-4000-8000-000000000001";
const gameId = "40000000-0000-4000-8000-000000000002";
const number = "+12025550101";
const allowed = "+97330000000";
const settings = {
  STAFF_SMS_ENABLED: "true", STAFF_SMS_ALLOWLIST: number + "," + allowed,
  STAFF_OPS_URL: "https://ops-staging.field.bh",
  STAFF_TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32), STAFF_TWILIO_AUTH_TOKEN: "mock-token",
  STAFF_TWILIO_VERIFY_SID: "VA" + "2".repeat(32), STAFF_TWILIO_MESSAGING_SID: "MG" + "3".repeat(32),
};
function load(path, modules, env = {}, fetch = async () => assert.fail("Unexpected network request")) {
  const source = readFileSync(new URL("../src/" + path + ".ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, Date, Buffer, AbortSignal, URLSearchParams, fetch, Error, process: { env },
    require: name => { assert.ok(name in modules, name); return modules[name]; } });
  return exports;
}

function sms(env = settings, fetch) {
  return load("lib/staff-sms", {
    "./app-environment": { resolveFieldEnvironment: () => ({ environment: "staging" }) },
  }, env, fetch);
}
function ops(role = "referee", provider = sms()) {
  const calls = [];
  const db = { rpc: async (name, args) => { calls.push({ name, args }); return { data: { ok: true } }; } };
  const modules = {
    "next/server": { NextResponse: Response },
    "@/lib/paginated-rows": {}, "@/lib/staff-identities": {},
    "@/lib/referee-session": {
      requireReferee: async () => ({ db, referee: { profileId: refId, role } }),
      isRefereeContext: () => true,
      adminOnly: r => r.role !== "admin" ? Response.json({}, { status: 403 }) : null,
    },
    "@/lib/staff-sms": provider,
  };
  const api = load("app/api/referee/ops/route", modules);
  const assign = load("app/api/referee/assignments/route", modules);
  return {
    calls, read: () => api.GET({ nextUrl: new URL("https://example.test/?view=monitor") }),
    act: body => api.POST({ json: async () => body }),
    assign: body => assign.POST({ json: async () => body }),
  };
}

test("staff SMS cannot send from staging without explicit enablement, project URL and allowlist", () => {
  assert.equal(sms({}).staffSmsConfig(), null);
  for (const overrides of [{ STAFF_SMS_ENABLED: "false" }, { STAFF_SMS_ALLOWLIST: "" },
    { STAFF_OPS_URL: "https://ops.field.bh" }, { STAFF_OPS_URL: "https://ops-staging.field.bh.example.org" },
    { STAFF_TWILIO_AUTH_TOKEN: "" }]) {
    assert.equal(sms({ ...settings, ...overrides }).staffSmsConfig(), null);
  }
  const service = sms(), config = service.staffSmsConfig();
  assert.equal(service.allowedPhone(config, allowed), true);
  assert.equal(service.allowedPhone(config, number), true);
  assert.equal(service.allowedPhone(config, "+12025550102"), false);
});

test("only admins read the monitor or assign, and clients cannot impersonate another staff ID or certify a phone", async () => {
  const api = ops();
  assert.equal((await api.read()).status, 403);
  assert.equal((await api.assign({})).status, 403);
  for (const body of [{ action: "verify", phone: allowed }, { action: "request", phone: allowed },
    { action: "request", consent: true, phone: "+97330000001" }, { action: "arrive", kind: "SOLO", id: "bad" },
    { action: "duty_on" }]) assert.ok((await api.act(body)).status >= 400);
  assert.equal(api.calls.length, 0);
  assert.equal((await api.act({ action: "arrive", actor: gameId, kind: "SOLO", id: gameId })).status, 200);
  assert.equal(api.calls[0].args.actor, refId);
  const admin = ops("admin");
  assert.equal((await admin.read()).status, 200);
  const input = { fixtureId: gameId, refereeId: refId, matchKind: "SOLO", revision: null, actor: gameId };
  assert.equal((await admin.assign(input)).status, 400);
  assert.equal((await admin.assign({ ...input, cameraLabel: " Camera A " })).status, 200);
  assert.equal(admin.calls[1].name, "ops_assign");
  assert.equal(admin.calls[1].args.actor, refId);
  assert.equal(admin.calls[1].args.camera, "Camera A");
});

test("verification requires an approved provider response bound to the exact staff phone", async () => {
  for (const destination of [number, allowed]) {
    const api = ops("referee", sms(settings, async (url, options) => {
      assert.match(url, /VerificationCheck$/);
      assert.equal(options.body.get("To"), number);
      return Response.json({ to: destination, status: "approved" });
    }));
    const result = await api.act({ action: "confirm", code: "123456", phone: number });
    assert.equal(result.status, destination === number ? 200 : 400);
    assert.deepEqual(api.calls.map(c => c.args.action_name), destination === number ? ["check", "verify"] : ["check"]);
  }
});

test("leased deliveries and status checks distinguish STOP, blocked phones, rate limits and ambiguous sends", async () => {
  const provider = "SM" + "4".repeat(32);
  const job = { id: "m", ticket: "t", target: gameId, phone: number, title: "Assigned", description: "Bahrain",
    audience: "SHIFT", kind: "SOLO" };
  for (const [status, payload, expected, extra] of [
    [201, { sid: provider, status: "queued" }, "ACCEPTED"],
    [200, { sid: provider, status: "delivered" }, "DELIVERED", { phone: null, providerId: provider }],
    [400, { code: 21610 }, "OPTED_OUT"], [429, {}, "RETRY"], [500, {}, "UNKNOWN"],
    [0, {}, "UNKNOWN"], [0, {}, "BLOCKED", { phone: "+12025550122" }],
  ]) {
    const queue = [{ ...job, ...extra }], requests = [], outcomes = [];
    const db = { rpc: async (name, args) => {
      if (name === "ops_sms_claim") return { data: queue.shift() };
      outcomes.push(args); return {};
    }};
    const service = sms(settings, async (url, options) => {
      requests.push({ url, options });
      if (!status) throw new Error("timeout");
      return Response.json(payload, { status });
    });
    assert.equal(await service.dispatchStaffSms(db, service.staffSmsConfig()), 1);
    assert.equal(outcomes[0].outcome, expected);
    assert.equal(outcomes[0].ticket, job.ticket);
    if (expected === "BLOCKED") assert.equal(requests.length, 0);
    else if (extra?.providerId) assert.equal(requests[0].options.method, "GET");
    else assert.ok(requests[0].options.body.get("Body").includes("/?game=SOLO:" + gameId));
  }
});

test("worker rejects invalid bearer before creating the service client", async () => {
  const secret = "z".repeat(42);
  const endpoint = load("app/api/referee/ops/dispatch/route", {
    "next/server": { NextResponse: Response }, "node:crypto": crypto,
    "@/lib/supabase-admin": { createSupabaseAdmin: () => assert.fail("Unexpected service access") },
    "@/lib/staff-sms": sms({}),
  }, { STAFF_OPS_CRON_SECRET: secret });
  for (const [authorization, expected] of [["", 401], ["Bearer " + "x".repeat(42), 401], ["Bearer " + secret, 200]]) {
    assert.equal((await endpoint.POST({ headers: new Headers({ authorization }) })).status, expected);
  }
});
