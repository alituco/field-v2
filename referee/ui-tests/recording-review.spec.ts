import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const env = existsSync(".env.local") ? parseEnv(readFileSync(".env.local", "utf8")) : {};
const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL ?? "https://nfdkdhdevpstfspazbfn.supabase.co").hostname;
const matchId = "c0000000-0000-4000-8000-000000000001";
const uploadId = "c0000000-0000-4000-8000-000000000002";
const previewKey = "c0000000-0000-4000-8000-000000000003";
const start = "2026-12-15T12:20:00Z";
const end = "2026-12-15T13:20:00Z";

async function setup(page: Page, gameStatus = "FINAL") {
  const writes: Record<string, unknown>[] = [];
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
    access_token: "mock-token", refresh_token: "mock-refresh", token_type: "bearer", expires_at: 4102444800,
    user: { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", app_metadata: { fieldrush_account_type: "staff" } },
  })), "fieldrush-staff-" + project + "-auth-v1");
  await page.route("**/*.supabase.co/**", route => route.fulfill({ json: {} }));
  await page.route("https://preview.invalid/**", route => route.fulfill({ contentType: "text/html", body: "Video" }));
  await page.route("**/api/referee/admin/recordings**", async route => {
    const request = route.request();
    expect(request.headers().authorization).toBe("Bearer mock-token");
    if (request.method() === "GET") {
      expect(new URL(request.url()).searchParams.get("matchId")).toBe(matchId);
      return route.fulfill({ json: { hasNext: false, items: [{
        uploadId, status: "PENDING_REVIEW", start, end, name: "backup.mp4", size: 8000000000,
        fingerprint: "a".repeat(64), clockUncertaintyMs: 50, referee: "Test Ref", laptop: "Pitch Mac",
        gaps: [{ start, end }], history: [{ start, end, reason: "Laptop replaced" }],
        game: { matchId, pitch: "Pitch 4", matchLabel: "White vs Black", startsAt: start, timezone: "Asia/Bahrain", city: "Bahrain" },
      }] } });
    }
    const input = request.postDataJSON();
    writes.push(input);
    if (input.action === "preview") return route.fulfill({ json: {
      uploadId, previewKey, status: "PENDING_REVIEW", gameStatus, kickoff: start, finalWhistle: end,
      existingReplay: "https://preview.invalid/current", previewUrl: "https://preview.invalid/signed/iframe",
      duration: 3600, goals: [], positions: {},
    } });
    return route.fulfill({ json: { attached: true } });
  });
  await page.goto("/admin/recordings?matchId=" + matchId);
  await expect(page.getByText(/Bahrain · Pitch 4/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Preview recording" }).click();
  await expect(page.getByTitle("Recording preview")).toHaveAttribute("src", "https://preview.invalid/signed/iframe");
  return writes;
}

test("admin confirms replacement after preview and submits only the reviewed upload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const writes = await setup(page);
  await page.getByText("Earlier broadcast attempts (1)").click();
  await expect(page.getByText("Laptop replaced")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const approve = page.getByRole("button", { name: "Approve and replace replay" });
  page.once("dialog", dialog => dialog.dismiss());
  await approve.click();
  expect(writes).toEqual([{ action: "preview", uploadId }]);
  page.once("dialog", dialog => dialog.accept());
  await approve.click();
  await expect(page.getByText(/Replay published/)).toBeVisible();
  expect(writes.at(-1)).toMatchObject({ uploadId, previewKey, action: "approve", confirmReplace: true });
});

test("unfinished game blocks publishing and requests to reupload require a reason", async ({ page }) => {
  const writes = await setup(page, "LIVE");
  await expect(page.getByRole("button", { name: /Approve/ })).toBeDisabled();
  const request = page.getByRole("button", { name: "Request new upload" });
  await expect(request).toBeDisabled();
  await page.getByLabel("Reason for the referee").fill("Please include kickoff");
  page.once("dialog", dialog => dialog.accept());
  await request.click();
  await expect(page.getByText("New upload requested.")).toBeVisible();
  expect(writes.at(-1)).toMatchObject({ uploadId, previewKey, action: "request", reason: "Please include kickoff" });
});
