import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const publicConfig = existsSync(".env.local") ? parseEnv(readFileSync(".env.local", "utf8")) : {};
const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? publicConfig.NEXT_PUBLIC_SUPABASE_URL ?? "https://nfdkdhdevpstfspazbfn.supabase.co").hostname;
const phoenix = { id: "phoenix", displayName: "Phoenix", state: "AZ", countryCode: "US", timezone: "America/Phoenix", active: true };

async function mockAdmin(page: Page, failSave = false) {
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  let cities = [phoenix];
  await page.addInitScript(({ key }) => localStorage.setItem(key, JSON.stringify({ access_token: "ui-test-token", refresh_token: "ui-test-refresh", token_type: "bearer", expires_at: 4102444800, user: { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", app_metadata: { fieldrush_account_type: "staff" } } })), { key: `fieldrush-staff-${project}-auth-v1` });
  await page.route("**/*.supabase.co/**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route("**/api/referee/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let data: unknown = {};
    let status = 200;
    if (request.method() !== "GET") {
      const body = request.postDataJSON(); writes.push({ path, body });
      if (failSave) { status = 400; data = { error: "City timezone is invalid." }; }
      else { const city = { ...phoenix, ...body, id: path.split("/").at(-1)! }; cities = [...cities.filter((item) => item.id !== city.id), city]; data = { city }; }
    } else if (path.endsWith("/cities")) data = { cities };
    else if (path === "/api/referee/fixtures") data = { me: { profileId: "00000000-0000-4000-8000-000000000001", displayName: "Preview Admin", role: "admin" }, fixtures: [] };
    else if (path.endsWith("/assignments")) data = { referees: [], fixtures: [] };
    else if (path.endsWith("/overview")) data = { metrics: {}, attention: [], audit: [] };
    else if (path.endsWith("/support")) data = { tickets: [], activeCount: 0 };
    else if (path.endsWith("/reports")) data = { reports: [] };
    else if (path.endsWith("/subjects")) data = { subjects: [] };
    else if (path.endsWith("/forfeits")) data = { forfeits: [] };
    else if (path.endsWith("/referees")) data = { staff: [] };
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
  });
  return writes;
}

test("city page starts with Phoenix only and creates new markets closed until explicitly opened", async ({ page }, info) => {
  const writes = await mockAdmin(page);
  await page.goto("/admin/cities");
  await expect(page.getByRole("heading", { name: "Phoenix, AZ" })).toBeVisible();
  await expect(page.getByText(/most games played across both positions/)).toBeVisible();
  await page.getByRole("button", { name: "Add a city" }).click();
  await page.getByLabel("City name", { exact: true }).fill("New York");
  await expect(page.getByLabel("Permanent city ID")).toHaveValue("new-york");
  await page.getByLabel("State / region").fill("NY");
  await page.getByLabel("IANA timezone").fill("America/New_York");
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await page.screenshot({ path: info.outputPath("city-editor-desktop.png"), fullPage: true });
  await page.getByRole("button", { name: "Save city", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New York, NY" })).toBeVisible();
  expect(writes).toEqual([{ path: "/api/referee/admin/cities/new-york", body: { displayName: "New York", state: "NY", countryCode: "US", timezone: "America/New_York", active: false } }]);
});

test("editing a city preserves its identity and mobile layout fits", async ({ page }, info) => {
  const writes = await mockAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/cities");
  await page.getByRole("button", { name: "Edit city" }).click();
  await expect(page.getByLabel("Permanent city ID")).toHaveAttribute("readonly", "");
  await expect(page.getByRole("checkbox")).toBeChecked();
  await page.getByLabel("City name", { exact: true }).fill("Phoenix Metro");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("city-editor-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Save city", exact: true }).click();
  expect(writes[0].path).toBe("/api/referee/admin/cities/phoenix");
  expect(writes[0].body.active).toBe(true);
});

test("failed city save retains entered details and does not pretend success", async ({ page }) => {
  await mockAdmin(page, true);
  await page.goto("/admin/cities");
  await page.getByRole("button", { name: "Edit city" }).click();
  await page.getByLabel("IANA timezone").fill("Unknown/City");
  await page.getByRole("button", { name: "Save city", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "City timezone is invalid." })).toBeVisible();
  await expect(page.getByLabel("IANA timezone")).toHaveValue("Unknown/City");
});

test("city cancellation settings validate cutoffs and preserve percent precision", async ({ page }) => {
  const writes = await mockAdmin(page);
  await page.goto("/admin/cities");
  await page.getByRole("button", { name: "Edit city" }).click();
  await page.getByLabel("Player cancellation refunds", { exact: true }).selectOption("custom");
  await page.getByLabel("Late cutoff (hours before kickoff)").fill("26");
  const save = page.getByRole("button", { name: "Save city", exact: true });
  await expect(save).toBeDisabled();
  await page.getByLabel("Late cutoff (hours before kickoff)").fill("2.5");
  await page.getByLabel("Between cutoffs", { exact: false }).fill("73.45");
  await save.click();
  await expect.poll(() => writes[0]?.body.cancellationPolicy).toEqual({
    earlyHours: 24, lateHours: 2.5, earlyRefundBps: 10000, lateRefundBps: 7345, veryLateRefundBps: 0,
  });
});

async function mockAnnouncements(page: Page, dropFirst = false) {
  await mockAdmin(page);
  const publications: Array<Record<string, unknown>> = [];
  await page.route("**/api/referee/admin/cities", (route) => route.fulfill({ json: { cities: [
    phoenix, { ...phoenix, id: "bahrain", displayName: "Bahrain", state: "BH", countryCode: "BH", timezone: "Asia/Bahrain" },
    { ...phoenix, id: "future", displayName: "Future", active: false },
    { ...phoenix, id: "global", displayName: "Reserved city" },
  ] } }));
  await page.route("**/api/referee/admin/announcements", (route) => {
    const body = route.request().postDataJSON();
    publications.push(body);
    if (dropFirst && publications.length === 1) return route.abort("failed");
    return route.fulfill({ json: { id: body.publicationId, audience: body.audience, recipients: 7, alreadyPublished: publications.length > 1 } });
  });
  await page.goto("/admin/cities");
  await page.getByRole("button", { name: "New announcement" }).click();
  return publications;
}

async function fillAnnouncement(page: Page, audience: string) {
  await page.getByRole("combobox", { name: "Audience" }).selectOption(audience);
  await page.getByLabel("Title", { exact: true }).fill("New fixtures");
  await page.getByLabel("Message", { exact: true }).fill("See the new games in Fixtures.");
  await page.getByLabel("Internal reason").fill("Internal launch schedule");
  await page.getByRole("button", { name: "Preview announcement" }).click();
}

test("announcements require active audience selection, private reason and final confirmation", async ({ page }, info) => {
  const publications = await mockAnnouncements(page);
  await expect(page.getByRole("combobox", { name: "Audience" })).toHaveValue("");
  await expect(page.getByRole("option", { name: "Future" })).toHaveCount(0);
  await expect(page.locator('option[value="global"]')).toHaveCount(1);
  await expect(page.locator('option[value="global"]')).toHaveText("All cities (global)");
  await expect(page.getByRole("combobox", { name: "Expires after preview" })).toHaveValue("24");
  await expect(page.getByRole("button", { name: "Preview announcement" })).toBeDisabled();
  await fillAnnouncement(page, "bahrain");
  await expect(page.getByRole("article", { name: "Player preview" })).toContainText("See the new games in Fixtures.");
  await expect(page.getByText("Internal launch schedule")).toHaveCount(0);
  const publish = page.getByRole("button", { name: "Publish announcement" });
  await expect(publish).toBeDisabled();
  await page.getByRole("checkbox", { name: /opted-in players in Bahrain/ }).check();
  await page.getByRole("button", { name: "Edit announcement" }).click();
  await page.getByRole("combobox", { name: "Audience" }).selectOption("global");
  await page.getByRole("combobox", { name: "Expires after preview" }).selectOption("6");
  await page.getByRole("button", { name: "Preview announcement" }).click();
  await expect(publish).toBeDisabled();
  expect(publications).toHaveLength(0);
  await page.getByRole("checkbox", { name: /opted-in players in all cities/ }).check();
  await page.screenshot({ path: info.outputPath("announcement-preview.png"), fullPage: true });
  await publish.click();
  await expect(page.getByText(/7 players received it in Activity/)).toBeVisible();
  expect(publications).toHaveLength(1);
  expect(publications[0]).toMatchObject({ audience: "global", confirmedAudience: "global", reason: "Internal launch schedule" });
  expect(Math.abs(Date.parse(String(publications[0].expiresAt)) - Date.now() - 6 * 3_600_000)).toBeLessThan(30_000);
});

test("a lost city publication response stays locked and retries the same ID after reload", async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const publications = await mockAnnouncements(page, true);
  await page.screenshot({ path: info.outputPath("announcement-mobile.png"), fullPage: true });
  await fillAnnouncement(page, "bahrain");
  const confirm = page.getByRole("checkbox", { name: /opted-in players in Bahrain/ });
  await confirm.check();
  await page.getByRole("button", { name: "Publish announcement" }).click();
  await expect(page.getByText(/Publication is unconfirmed/)).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "New announcement" }).click();
  await expect(page.getByText(/Publication is unconfirmed/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit announcement" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry same announcement" })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(publications).toHaveLength(1);
  await confirm.check();
  await page.getByRole("button", { name: "Retry same announcement" }).click();
  await expect(page.getByText(/already published to Bahrain/)).toBeVisible();
  expect(publications).toHaveLength(2);
  expect(publications[1]).toEqual(publications[0]);
  expect(publications[1]).toMatchObject({ audience: "bahrain", confirmedAudience: "bahrain" });
  await page.getByRole("button", { name: "New announcement" }).click();
  await expect(page.getByRole("combobox", { name: "Audience" })).toHaveValue("");
});
