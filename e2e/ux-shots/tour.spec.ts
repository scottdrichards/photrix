import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

// Throwaway (ux-tour branch only): a screen-by-screen tour of the app against
// demo/library with sign-in on, for a UI review. Every step is best effort: a
// failed step is recorded and the tour goes on.

const OUT = "ux-shots-out";
const BASE = "http://localhost:5273";
const PASSWORD = process.env.UX_PASSWORD ?? "demo-pass";
const report: Record<string, unknown> = { steps: [] as unknown[], console: [] as unknown[] };
const steps = report.steps as unknown[];
const consoleLog = report.console as unknown[];

const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

const saveReport = () => writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2)).catch(() => undefined);

const shot = async (page: Page, name: string, fullPage = false) => {
  await mkdir(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage });
};

const step = async (page: Page, name: string, fn: () => Promise<void>, fullPage = false) => {
  const started = Date.now();
  try {
    await fn();
    await page.waitForTimeout(500);
    await shot(page, name, fullPage);
    steps.push({ name, ok: true, ms: Date.now() - started });
    await saveReport();
  } catch (error) {
    steps.push({ name, ok: false, error: String(error).slice(0, 600) });
    await saveReport();
    await shot(page, `${name}--FAILED`).catch(() => undefined);
  }
};

const watch = (page: Page, label: string) => {
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") consoleLog.push({ label, type: m.type(), text: m.text().slice(0, 400) });
  });
  page.on("pageerror", (e) => consoleLog.push({ label, type: "pageerror", text: String(e).slice(0, 400) }));
  page.on("response", (r) => {
    if (r.status() >= 400) consoleLog.push({ label, type: "http", text: `${r.status()} ${r.url()}` });
  });
};

let passkeyShot = false;
const login = async (page: Page) => {
  await page.goto(`${BASE}/`);
  const user = page.getByPlaceholder("Username");
  await expect(user.or(page.getByTestId("thumbnail-grid"))).toBeVisible({ timeout: 60_000 });
  if (await user.isVisible()) {
    await user.fill("admin");
    await page.getByPlaceholder("Password").fill(PASSWORD);
    await page.getByPlaceholder("Password").press("Enter");
    const skip = page.getByRole("button", { name: "Skip" });
    await expect(skip.or(page.getByTestId("thumbnail-grid"))).toBeVisible({ timeout: 60_000 });
    if (await skip.isVisible()) {
      if (!passkeyShot) await shot(page, "03b-passkey-prompt-desktop");
      passkeyShot = true;
      await skip.click();
    }
    await expect(page.getByTestId("thumbnail-grid")).toBeVisible({ timeout: 60_000 });
  }
};

const newPage = async (browser: Browser, options: object, label: string, signIn = false) => {
  const context: BrowserContext = await browser.newContext({
    ...options,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  watch(page, label);
  // Each context signs in for itself: a saved storage state did not carry the session.
  if (signIn) await login(page).catch((e) => consoleLog.push({ label, type: "login-failed", text: String(e).slice(0, 400) }));
  return { context, page };
};

const home = async (page: Page) => {
  await page.goto(`${BASE}/`);
  await expect(page.getByTestId("thumbnail-grid").getByRole("img").first())
    .toBeVisible({ timeout: 60_000 })
    .catch((e) => consoleLog.push({ label: "home", type: "home-failed", text: String(e).slice(0, 400) }));
  await page.waitForTimeout(1_500);
};

const openTile = async (page: Page, name: string) => {
  await page.getByLabel(name, { exact: true }).first().click();
  await page.waitForTimeout(2_500);
};

const closeViewer = async (page: Page) => {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
};

const filterBar = async (page: Page) => {
  // The toggle only shows on narrow screens; on desktop the bar is always open.
  const toggle = page.getByRole("button", { name: /^Filters/ });
  if (!(await toggle.isVisible())) return;
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
};

const openPanel = async (page: Page, label: string) => {
  await filterBar(page);
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.waitForTimeout(1_500);
};

const QUERIES = [
  "zzqxv purple elephant",
  "zzqxv",
  "spreadsheet invoice",
  "bird flying",
  "aurora",
  "night sky",
  "earth from space",
  "mountains",
  "sunset",
  "elephant",
];

const searchDebug = async (page: Page) => {
  const results: Record<string, unknown> = {};
  for (const q of QUERIES) {
    results[q] = await page.evaluate(async (query) => {
      const token = localStorage.getItem("photrix_auth_token");
      for (let attempt = 0; attempt < 6; attempt++) {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}&debug=1&limit=200`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (res.status === 503) {
          await new Promise((r) => setTimeout(r, 10_000));
          continue;
        }
        const body = await res.json();
        return {
          status: res.status,
          total: body.total,
          items: body.items?.length,
          noGoodMatch: body.noGoodMatch,
          closestOnly: body.closestOnly,
          diagnostics: body._diagnostics,
        };
      }
      return { status: 503 };
    }, q);
  }
  await writeFile(`${OUT}/search-debug.json`, JSON.stringify(results, null, 2));
};

const signOutLocally = async (page: Page) => {
  await page.evaluate(() => localStorage.removeItem("photrix_auth_token"));
};

const searchFor = async (page: Page, q: string) => {
  await page.goto(`${BASE}/?q=${encodeURIComponent(q)}`);
  await expect(page.getByTestId("thumbnail-grid").getByRole("img").first())
    .toBeVisible({ timeout: 90_000 })
    .catch(() => undefined);
  await page.waitForTimeout(3_000);
};

test("tour", async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  await mkdir(OUT, { recursive: true });

  // Passkey prompt: first password sign-in, Skip, then sign in again.
  const pk = await newPage(browser, { ...DESKTOP, colorScheme: "light" }, "passkey", false);
  await step(pk.page, "D0-passkey-first-login", async () => {
    await pk.page.goto(`${BASE}/`);
    await pk.page.getByPlaceholder("Username").fill("admin");
    await pk.page.getByPlaceholder("Password").fill(PASSWORD);
    await pk.page.getByPlaceholder("Password").press("Enter");
    await expect(
      pk.page.getByRole("button", { name: "Skip" }).or(pk.page.getByTestId("thumbnail-grid")),
    ).toBeVisible({ timeout: 60_000 });
  });
  await pk.page.getByRole("button", { name: "Skip" }).click().catch(() => undefined);
  await pk.page.waitForTimeout(2_000);
  await signOutLocally(pk.page);
  await step(pk.page, "D1-passkey-second-login", async () => {
    await pk.page.goto(`${BASE}/`);
    await pk.page.getByPlaceholder("Username").fill("admin");
    await pk.page.getByPlaceholder("Password").fill(PASSWORD);
    await pk.page.getByPlaceholder("Password").press("Enter");
    await expect(
      pk.page.getByRole("button", { name: "Skip" }).or(pk.page.getByTestId("thumbnail-grid")),
    ).toBeVisible({ timeout: 60_000 });
    await pk.page.waitForTimeout(2_000);
  });
  await pk.context.close();

  const { context, page } = await newPage(browser, { ...DESKTOP, colorScheme: "light" }, "desktop", true);
  await step(page, "D2-grid-desktop", async () => {
    await home(page);
  });
  await searchDebug(page).catch((e) => consoleLog.push({ label: "debug", type: "failed", text: String(e).slice(0, 400) }));
  await step(page, "D3-search-nonsense-desktop", async () => {
    await searchFor(page, "zzqxv purple elephant");
  });
  await step(page, "D4-search-real-desktop", async () => {
    await searchFor(page, "bird flying");
  });

  const phone = await newPage(browser, PHONE, "phone", true);
  await step(phone.page, "D5-grid-phone", async () => {
    await home(phone.page);
  });
  await step(phone.page, "D6-filters-open-phone", async () => {
    await filterBar(phone.page);
    await phone.page.waitForTimeout(1_000);
  });
  await step(phone.page, "D7-search-nonsense-phone", async () => {
    await searchFor(phone.page, "zzqxv purple elephant");
  });
  await step(phone.page, "D8-search-filters-open-phone", async () => {
    await filterBar(phone.page);
    await phone.page.waitForTimeout(1_000);
  });
  await saveReport();
  await phone.context.close();
  await context.close();
});
