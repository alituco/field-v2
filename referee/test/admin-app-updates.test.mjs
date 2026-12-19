import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import * as policies from "../src/lib/admin-app-updates.ts";

const actor = "10000000-0000-4000-8000-000000000001";
const source = readFileSync(new URL("../src/app/api/referee/admin/app-updates/route.ts", import.meta.url), "utf8");
const ts = createRequire(import.meta.url)("typescript");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const current = { platform: "ios", mode: "normal", target_version: null, target_build: null, revision: 1 };
const request = { ...current, mode: "mandatory", target_version: "1.0.6", target_build: 701, confirmedTarget: "ios:1.0.6+701" };

function route({ role = "admin", result } = {}) {
  const calls = [];
  const modules = {
    "next/server": { NextResponse: { json: (body, init) => ({ body, status: init.status ?? 200, headers: init.headers }) } },
    "@/lib/admin-app-updates": policies,
    "@/lib/referee-session": {
      requireReferee: async () => role ? { referee: { role, profileId: actor }, db: { rpc: async (name, args) => {
        calls.push([name, { ...args }]);
        if (result instanceof Error) throw result;
        return result ?? { data: name === "get_player_update_policy" ? current : {
          platform: args.p_platform, mode: args.p_mode, target_version: args.p_target_version,
          target_build: args.p_target_build, revision: args.p_expected_revision + 1,
        } };
      } } } : { status: 401 },
      isRefereeContext: value => "referee" in value,
      adminOnly: value => value.role === "admin" ? null : { status: 403 },
    },
  };
  const routes = {};
  vm.runInNewContext(compiled, { exports: routes, require: name => modules[name] });
  return {
    calls,
    get: (platform = "ios") => routes.GET({ nextUrl: new URL("https://example.test/?platform=" + platform) }),
    save: (body = request) => routes.POST({ json: async () => body }),
  };
}

test("only a signed-in admin can load or change app updates through Field Ops", async () => {
  for (const [role, status] of [[null, 401], ["referee", 403]]) {
    const api = route({ role });
    assert.equal((await api.get()).status, status);
    assert.equal((await api.save()).status, status);
    assert.deepEqual(api.calls, []);
  }
});

test("reads verify the platform and return only the policy, never a cached fallback", async () => {
  const api = route({ result: { data: { ...current, private: "secret" } } });
  assert.equal((await api.get("web")).status, 400);
  const result = await api.get();
  assert.equal(result.status, 200);
  assert.match(result.headers["Cache-Control"], /no-store/);
  assert.deepEqual(result.body.policy, current);
  assert.deepEqual(api.calls, [["get_player_update_policy", { p_platform: "ios" }]]);
  assert.equal((await api.get("android")).status, 503);
  assert.equal((await route({ result: { data: null } }).get()).status, 503);
});

test("saves bind the administrator, confirmation and exact revision to each platform", async () => {
  const api = route();
  assert.equal((await api.save()).status, 200);
  assert.deepEqual(api.calls[0], ["admin_save_player_update_policy", {
    p_admin_id: actor, p_platform: "ios", p_mode: "mandatory", p_target_version: "1.0.6",
    p_target_build: 701, p_expected_revision: 1,
  }]);
  const android = { ...current, platform: "android", confirmedTarget: null };
  assert.equal((await api.save({ ...android, mode: "recommended", target_version: "1.2.0" })).status, 200);
  const reset = await api.save({ ...android, revision: 2 });
  assert.deepEqual(reset.body.policy, { ...current, platform: "android", revision: 3 });
  assert.match(reset.headers["Cache-Control"], /no-store/);
});

test("invalid version, build, revision, unknown fields or stale confirmation never write", async () => {
  const api = route();
  for (const changes of [
    { confirmedTarget: null }, { confirmedTarget: true }, { confirmedTarget: "ios:1.0.6" },
    { platform: "android" }, { target_build: 702 }, { target_version: "1.0.7" },
    { mode: "normal", confirmedTarget: null }, { mode: "skip" }, { platform: "windows" },
    { adminId: "someone" }, { url: "https://example.test" }, { revision: 0 }, { revision: "2" },
  ]) assert.equal((await api.save({ ...request, ...changes })).status, 400);
  const optional = { ...request, mode: "recommended", confirmedTarget: null };
  for (const target_version of [null, "0.01.0", "1.0.05", "v1.0.5", "1.0", "1.2.3.4", "1.2.3+1", "1.2.3\n", "1000000000.0.0"]) {
    assert.equal((await api.save({ ...optional, target_version })).status, 400);
  }
  for (const target_build of [true, "2", -1, 0, 0.5, 2147483648]) {
    assert.equal((await api.save({ ...optional, target_build })).status, 400);
  }
  assert.equal(api.calls.length, 0);
});

test("conflicts, denied writes, invalid acknowledgements and uncertain saves do not report success", async () => {
  for (const [result, status] of [
    [{ error: { code: "40001", message: "private" } }, 409],
    [{ error: { code: "42501", message: "private" } }, 403],
    [{ error: { code: "22023", message: "private" } }, 400],
    [{ data: { ...request, revision: 2, platform: "android" } }, 503],
    [{ data: { ...request, revision: 2, target_build: 702 } }, 503],
    [{ data: request }, 503], [new Error("private"), 503],
  ]) {
    const reply = await route({ result }).save();
    assert.equal(reply.status, status);
    assert.doesNotMatch(JSON.stringify(reply.body), /private/);
  }
});
