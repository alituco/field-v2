import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const env = existsSync(".env.local") ? parseEnv(readFileSync(".env.local", "utf8")) : {};
const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL ?? "https://nfdkdhdevpstfspazbfn.supabase.co").hostname;
const gameId = "40000000-0000-4000-8000-000000000001";
const otherId = "40000000-0000-4000-8000-000000000002";
const issueId = "40000000-0000-4000-8000-000000000003";
const now = "2030-01-01T20:00:00Z";

async function mock(page: Page, denied = false) {
  const writes: Record<string, unknown>[] = [];
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
    access_token: "ui-test-token", refresh_token: "ui-test-refresh", token_type: "bearer", expires_at: 4102444800,
    user: { id: "40000000-0000-4000-8000-000000000001", aud: "authenticated", app_metadata: { fieldrush_account_type: "staff" } },
  })), "fieldrush-staff-" + project + "-auth-v1");
  await page.route("**/*.supabase.co/**", route => route.fulfill({ json: {} }));
  await page.route("**/api/referee/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    if (url.searchParams.get("view") === "monitor") {
      if (denied) return route.fulfill({ status: 403, json: { error: "Admin referee access required." } });
      const game = { kind: "SOLO", pitch: "North", status: "LIVE", startsAt: now, clock: "RUNNING",
        elapsed: 154, home: 3, away: 2, referee: "Ali", version: "0.4", recording: true, streaming: true };
      return route.fulfill({ json: { reportedAt: now, smsAvailable: false,
        games: [
          { ...game, id: otherId, issues: [], city: "Phoenix", timezone: "America/Phoenix", lastSeen: now },
          { ...game, id: gameId, city: "Bahrain", timezone: "Asia/Bahrain", lastSeen: "2030-01-01T19:58:00Z",
            issues: [{ id: issueId, title: "Laptop stopped reporting", urgent: true, acknowledged: writes.some(w => w.action === "ack"), since: now }] },
        ], history: [], delivery: [], staff: [{ name: "Ali", role: "referee", hasPhone: false }] } });
    }
    if (url.pathname.endsWith("/ops")) return route.fulfill({ json: {
      isAdmin: false, smsAvailable: false, shifts: [{
        kind: "SOLO", id: gameId, label: "Bahrain · North · Kit 1", canArrive: true, arrived: writes.some(w => w.action === "arrive"),
      }], messages: [{ id: issueId, title: "You are assigned", description: "Fieldrush", created: now, read: false,
        kind: "SOLO", targetId: gameId }],
    } });
    if (url.pathname.endsWith("/fixtures")) return route.fulfill({ json: {
      me: { profileId: gameId, displayName: "Ali", role: "referee" }, fixtures: [],
    } });
    return route.fulfill({ json: {} });
  });
  return writes;
}

test("admin monitor prioritizes incidents, marks stale backup unknown and links the correct pitch", async ({ page }) => {
  const writes = await mock(page);
  await page.goto("/admin/monitor");
  const first = page.getByRole("article").first();
  await expect(first).toContainText("Bahrain · North");
  await expect(first).toContainText("Asia/Bahrain");
  await expect(first).toContainText("Stale");
  await expect(first.locator("div").filter({ has: page.locator("dt", { hasText: "Local backup" }) }).last()).toContainText("Unknown");
  await expect(first.getByRole("link", { name: "Reassign" })).toHaveAttribute("href", "/admin/games/solo/" + gameId + "?assign=1");
  await first.getByRole("button", { name: "Acknowledge" }).click();
  await expect(page.getByRole("article").filter({ hasText: "Bahrain" })).toContainText("Acknowledged");
  expect(writes).toEqual([{ action: "ack", id: issueId }]);
  await page.getByText("Staff contacts and text delivery").click();
  await expect(page.getByText(/No verified number/)).toBeVisible();
});

test("an active referee cannot load admin monitor data", async ({ page }) => {
  await mock(page, true);
  await page.goto("/admin/monitor");
  await expect(page.getByText("Admin referee access required.")).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(0);
});

test("mobile inbox supports arrival independently of the camera or SMS", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const writes = await mock(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Staff inbox, 1 unread" }).click();
  const dialog = page.getByRole("dialog", { name: "Staff inbox" });
  await expect(dialog).toContainText("Bahrain · North · Kit 1");
  await dialog.getByRole("button", { name: "At venue" }).click();
  await expect(dialog.getByText("Checked in")).toBeVisible();
  await dialog.getByText(/Text alerts · Off/).click();
  await expect(dialog.getByText(/SMS is disabled/)).toBeVisible();
  expect(writes).toEqual([{ action: "arrive", kind: "SOLO", id: gameId }]);
});

test("live handover keeps the camera and requires a confirmed reason", async ({ page }) => {
  const writes = await mock(page);
  const referee = { profileId: gameId, displayName: "Ali", email: "ali@example.test" };
  const fixture = {
    id: gameId, matchKind: "SOLO", status: "LIVE", venue: "Bahrain North", assignedRefereeId: gameId, paired: true,
    revision: issueId, cameraLabel: "Kit A", matchDate: "2030-01-01", timeSlot: "20:00", timezone: "Asia/Bahrain",
    operationalState: null, operationalStateUpdatedAt: null, day: "Saturday", cancellationReason: null,
    cancellationCode: null, homeScore: 0, awayScore: 0, clock: null, events: [],
    homeClan: { id: "white", name: "White team", tag: "WHT", emblem: "W" },
    awayClan: { id: "black", name: "Black team", tag: "BLK", emblem: "B" },
  };
  await page.route("**/api/referee/assignments", async route => {
    if (route.request().method() === "POST") return route.fallback();
    return route.fulfill({ json: {
      fixtures: [fixture], referees: [referee, { profileId: otherId, displayName: "Sam", email: "sam@example.test" }],
    } });
  });
  await page.route("**/api/referee/admin/games/solo/" + gameId, route => route.fulfill({ json: { detail: {
    fixture, currency: "USD", pricing: null,
    participants: { matchKind: "SOLO", matchId: gameId, status: "LIVE", capacity: 14, capacityPerSide: 7,
      registeredPlayers: [], actualPlayers: [], withdrawnPlayers: [], counts: { registered: 0, actual: 0, withdrawn: 0 } },
    reserves: { active: [], history: [] }, assignedReferee: referee,
    ratingSummary: { kind: "SOLO", whiteAverageSr: null, blackAverageSr: null, matchAverageSr: null, teamSrSpread: null, ratedPlayers: 0 },
    audit: [], reports: [], stoppages: [], resolutionCase: null,
  } } }));
  await page.goto("/admin/games/solo/" + gameId + "?assign=1");
  const dialog = page.getByRole("dialog").filter({ hasText: "Assign referee" });
  await dialog.getByLabel("Assigned official").selectOption(otherId);
  await expect(dialog.getByLabel("Fieldrush camera")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Save assignment" })).toBeDisabled();
  await dialog.getByLabel("Reason for this change").fill("Staff handover");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Save assignment" }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ fixtureId: gameId, matchKind: "SOLO", refereeId: otherId, revision: issueId,
    cameraLabel: "Kit A", reason: "Staff handover", confirmHandover: true }]);
});
