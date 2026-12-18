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

test("tour", async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  await mkdir(OUT, { recursive: true });
  // Short run: just the empty-results and load-failure states.
  const { context, page } = await newPage(browser, { ...DESKTOP, colorScheme: "light" }, "states", true);
  await step(page, "C0-filtered-empty-desktop", async () => {
    await page.goto(`${BASE}/?rating=exact1`);
    await page.waitForTimeout(6_000);
  });
  await step(page, "C1-search-filtered-empty-desktop", async () => {
    await page.route(/\/api\/search\?/, (route) =>
      route.fulfill({ json: { items: [], total: 0, query: "lighthouse" } }),
    );
    await page.goto(`${BASE}/?q=lighthouse&rating=min4`);
    await page.waitForTimeout(6_000);
    await page.unroute(/\/api\/search\?/);
  });
  await step(page, "C2-grid-load-failed-desktop", async () => {
    await page.route(/\/api\/files\/\?/, (route) => route.fulfill({ status: 500, body: "boom" }));
    await page.goto(`${BASE}/`);
    await page.waitForTimeout(8_000);
  });
  await page.unroute(/\/api\/files\/\?/);
  const phone = await newPage(browser, PHONE, "states-phone", true);
  await step(phone.page, "C3-filtered-empty-phone", async () => {
    await phone.page.goto(`${BASE}/?rating=exact1`);
    await phone.page.waitForTimeout(6_000);
  });
  await step(phone.page, "C4-grid-load-failed-phone", async () => {
    await phone.page.route(/\/api\/files\/\?/, (route) => route.fulfill({ status: 500, body: "boom" }));
    await phone.page.goto(`${BASE}/`);
    await phone.page.waitForTimeout(8_000);
  });
  await saveReport();
  await phone.context.close();
  await context.close();
});
