import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const config = existsSync(".env.local") ? parseEnv(readFileSync(".env.local", "utf8")) : {};
const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? config.NEXT_PUBLIC_SUPABASE_URL ?? "https://nfdkdhdevpstfspazbfn.supabase.co").hostname;

async function mockAdmin(page: Page, conflict = false) {
  const writes: Record<string, unknown>[] = [];
  await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({
    access_token: "ui-test-token", refresh_token: "ui-test-refresh", token_type: "bearer", expires_at: 4102444800,
    user: { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", app_metadata: { fieldrush_account_type: "staff" } },
  })), `fieldrush-staff-${project}-auth-v1`);
  await page.route("**/*.supabase.co/**", route => route.fulfill({ json: {} }));
  await page.route("**/api/referee/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.endsWith("/app-updates")) {
      if (request.method() === "POST") {
        const body = request.postDataJSON();
        writes.push(body);
        if (conflict) return route.fulfill({ status: 409, json: { error: "Out of date." } });
        return route.fulfill({ json: { policy: { ...body, revision: body.revision + 1 } } });
      }
      const platform = searchParams.get("platform");
      return route.fulfill({ json: { policy: {
        platform, mode: "normal", target_version: null, target_build: null, revision: 1,
      } } });
    }
    if (pathname.endsWith("/fixtures")) return route.fulfill({ json: {
      me: { profileId: "admin", displayName: "Preview Admin", role: "admin" }, fixtures: [],
    } });
    if (pathname.endsWith("/assignments")) return route.fulfill({ json: { referees: [], fixtures: [] } });
    return route.fulfill({ json: {} });
  });
  return writes;
}

test("mobile requires fresh store confirmation and allows turning off iOS without changing Android", async ({ page }, info) => {
  const writes = await mockAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/app-updates");
  const ios = page.getByRole("form", { name: "iOS updates" });
  const android = page.getByRole("form", { name: "Android updates" });
  await expect(page.getByText(/1.0.4 or earlier/)).toBeVisible();
  await expect(android.getByLabel(/Normal/)).toBeChecked();
  await ios.getByLabel(/Mandatory/).check();
  const save = ios.getByRole("button", { name: "Require iOS update" });
  const version = ios.getByLabel("Target version");
  await version.fill("01.0.6");
  await expect(ios.getByRole("alert")).toBeVisible();
  await expect(save).toBeDisabled();
  await version.fill("1.0.6");
  const confirmation = ios.getByRole("checkbox", { name: /I verified/ });
  await expect(save).toBeDisabled();
  await confirmation.check();
  await ios.getByLabel(/Build/).fill("704");
  await expect(confirmation).not.toBeChecked();
  await expect(save).toBeDisabled();
  await confirmation.check();
  await expect(save).toBeEnabled();
  expect(writes).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("updates-mobile.png"), fullPage: true });
  await save.click();
  await expect(ios.getByRole("status")).toHaveText("iOS settings saved.");
  await expect(ios.getByText("Mandatory · 1.0.6 (build 704)")).toBeVisible();
  await ios.getByLabel(/Normal/).check();
  await ios.getByRole("button", { name: "Turn off iOS prompts" }).click();
  await expect(ios.getByRole("button", { name: "Save iOS" })).toBeDisabled();
  await expect(android.getByLabel(/Normal/)).toBeChecked();
  expect(writes).toEqual([
    { platform: "ios", mode: "mandatory", target_version: "1.0.6", target_build: 704, revision: 1, confirmedTarget: "ios:1.0.6+704" },
    { platform: "ios", mode: "normal", target_version: null, target_build: null, revision: 2, confirmedTarget: null },
  ]);
});

test("admin navigation opens app updates and an Android recommendation can omit the build", async ({ page }, info) => {
  const writes = await mockAdmin(page);
  await page.goto("/admin");
  await page.getByRole("button", { name: "App updates" }).click();
  await expect(page).toHaveURL(/\/admin\/app-updates$/);
  const android = page.getByRole("form", { name: "Android updates" });
  await android.getByLabel(/Recommended/).check();
  await android.getByLabel("Target version").fill("1.1.0");
  await expect(android.getByRole("checkbox")).toHaveCount(0);
  await android.getByRole("button", { name: "Save Android" }).click();
  await expect(android.getByRole("status")).toHaveText("Android settings saved.");
  expect(writes).toEqual([
    { platform: "android", mode: "recommended", target_version: "1.1.0", target_build: null, revision: 1, confirmedTarget: null },
  ]);
  await page.screenshot({ path: info.outputPath("updates-desktop.png"), fullPage: true });
});

test("a conflict requires a fresh read before the admin can submit again", async ({ page }) => {
  const writes = await mockAdmin(page, true);
  await page.goto("/admin/app-updates");
  const ios = page.getByRole("form", { name: "iOS updates" });
  await ios.getByLabel(/Recommended/).check();
  await ios.getByLabel("Target version").fill("1.0.6");
  await ios.getByRole("button", { name: "Save iOS" }).click();
  await expect(ios.getByRole("alert")).toContainText("Another admin");
  await expect(ios.getByRole("status")).toHaveCount(0);
  await expect(ios.getByLabel("Target version")).toBeDisabled();
  await ios.getByRole("button", { name: "Reload iOS" }).click();
  await expect(ios.getByLabel(/Normal/)).toBeChecked();
  expect(writes).toHaveLength(1);
});
