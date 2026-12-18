# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: tour.spec.ts >> tour
- Location: ux-shots/tour.spec.ts:102:1

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: getByTestId('thumbnail-grid').getByRole('img').first()
Expected: visible
Timeout: 60000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" with timeout 60000ms
  - waiting for getByTestId('thumbnail-grid').getByRole('img').first()

```

```yaml
- switch "Theme"
- heading "Photrix" [level=2]
- paragraph: Sign in to continue
- textbox "Username"
- textbox "Password"
- button "Sign in" [disabled]
- button "Sign in with passkey"
```

# Test source

```ts
  1   | import { mkdir, writeFile } from "node:fs/promises";
  2   | import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
  3   | 
  4   | // Throwaway (ux-tour branch only): a screen-by-screen tour of the app against
  5   | // demo/library with sign-in on, for a UI review. Every step is best effort: a
  6   | // failed step is recorded and the tour goes on.
  7   | 
  8   | const OUT = "ux-shots-out";
  9   | const BASE = "http://localhost:5273";
  10  | const PASSWORD = process.env.UX_PASSWORD ?? "demo-pass";
  11  | const report: Record<string, unknown> = { steps: [] as unknown[], console: [] as unknown[] };
  12  | const steps = report.steps as unknown[];
  13  | const consoleLog = report.console as unknown[];
  14  | 
  15  | const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
  16  | const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
  17  | 
  18  | const shot = async (page: Page, name: string, fullPage = false) => {
  19  |   await mkdir(OUT, { recursive: true });
  20  |   await page.screenshot({ path: `${OUT}/${name}.png`, fullPage });
  21  | };
  22  | 
  23  | const step = async (page: Page, name: string, fn: () => Promise<void>, fullPage = false) => {
  24  |   const started = Date.now();
  25  |   try {
  26  |     await fn();
  27  |     await page.waitForTimeout(500);
  28  |     await shot(page, name, fullPage);
  29  |     steps.push({ name, ok: true, ms: Date.now() - started });
  30  |   } catch (error) {
  31  |     steps.push({ name, ok: false, error: String(error).slice(0, 600) });
  32  |     await shot(page, `${name}--FAILED`).catch(() => undefined);
  33  |   }
  34  | };
  35  | 
  36  | const watch = (page: Page, label: string) => {
  37  |   page.on("console", (m) => {
  38  |     if (m.type() === "error" || m.type() === "warning") consoleLog.push({ label, type: m.type(), text: m.text().slice(0, 400) });
  39  |   });
  40  |   page.on("pageerror", (e) => consoleLog.push({ label, type: "pageerror", text: String(e).slice(0, 400) }));
  41  |   page.on("response", (r) => {
  42  |     if (r.status() >= 400) consoleLog.push({ label, type: "http", text: `${r.status()} ${r.url()}` });
  43  |   });
  44  | };
  45  | 
  46  | const login = async (page: Page) => {
  47  |   await page.goto(`${BASE}/`);
  48  |   const user = page.getByPlaceholder("Username");
  49  |   await expect(user.or(page.getByTestId("thumbnail-grid"))).toBeVisible({ timeout: 60_000 });
  50  |   if (await user.isVisible()) {
  51  |     await user.fill("admin");
  52  |     await page.getByPlaceholder("Password").fill(PASSWORD);
  53  |     await page.getByPlaceholder("Password").press("Enter");
  54  |     const skip = page.getByRole("button", { name: "Skip" });
  55  |     await expect(skip.or(page.getByTestId("thumbnail-grid"))).toBeVisible({ timeout: 60_000 });
  56  |     if (await skip.isVisible()) {
  57  |       await shot(page, "03b-passkey-prompt-desktop");
  58  |       await skip.click();
  59  |     }
  60  |     await expect(page.getByTestId("thumbnail-grid")).toBeVisible({ timeout: 60_000 });
  61  |   }
  62  | };
  63  | 
  64  | const newPage = async (browser: Browser, options: object, label: string, storageState?: string) => {
  65  |   const context: BrowserContext = await browser.newContext({
  66  |     ...options,
  67  |     ...(storageState ? { storageState } : {}),
  68  |     permissions: ["clipboard-read", "clipboard-write"],
  69  |   });
  70  |   const page = await context.newPage();
  71  |   watch(page, label);
  72  |   return { context, page };
  73  | };
  74  | 
  75  | const home = async (page: Page) => {
  76  |   await page.goto(`${BASE}/`);
> 77  |   await expect(page.getByTestId("thumbnail-grid").getByRole("img").first()).toBeVisible({ timeout: 60_000 });
      |                                                                             ^ Error: expect(locator).toBeVisible() failed
  78  |   await page.waitForTimeout(1_500);
  79  | };
  80  | 
  81  | const openTile = async (page: Page, name: string) => {
  82  |   await page.getByLabel(name, { exact: true }).first().click();
  83  |   await page.waitForTimeout(2_500);
  84  | };
  85  | 
  86  | const closeViewer = async (page: Page) => {
  87  |   await page.keyboard.press("Escape");
  88  |   await page.waitForTimeout(600);
  89  | };
  90  | 
  91  | const filterBar = async (page: Page) => {
  92  |   const toggle = page.getByRole("button", { name: /^Filters/ });
  93  |   if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  94  | };
  95  | 
  96  | const openPanel = async (page: Page, label: string) => {
  97  |   await filterBar(page);
  98  |   await page.getByRole("button", { name: label, exact: true }).click();
  99  |   await page.waitForTimeout(1_500);
  100 | };
  101 | 
  102 | test("tour", async ({ browser }) => {
  103 |   test.setTimeout(60 * 60_000);
  104 |   await mkdir(OUT, { recursive: true });
  105 | 
  106 |   // --- Sign-in screens, before anything is indexed.
  107 |   {
  108 |     const { context, page } = await newPage(browser, DESKTOP, "login");
  109 |     await step(page, "01-login-desktop", async () => {
  110 |       await page.goto(`${BASE}/`);
  111 |       await expect(page.getByPlaceholder("Username")).toBeVisible({ timeout: 90_000 });
  112 |     });
  113 |     await step(page, "02-login-error-desktop", async () => {
  114 |       await page.getByPlaceholder("Username").fill("admin");
  115 |       await page.getByPlaceholder("Password").fill("wrong");
  116 |       await page.getByPlaceholder("Password").press("Enter");
  117 |       await page.waitForTimeout(1_500);
  118 |     });
  119 |     await context.close();
  120 |     const phone = await newPage(browser, PHONE, "login-phone");
  121 |     await step(phone.page, "03-login-phone", async () => {
  122 |       await phone.page.goto(`${BASE}/`);
  123 |       await expect(phone.page.getByPlaceholder("Username")).toBeVisible({ timeout: 60_000 });
  124 |     });
  125 |     await phone.context.close();
  126 |   }
  127 | 
  128 |   // --- Sign in once and keep the session.
  129 |   const auth = await newPage(browser, DESKTOP, "desktop");
  130 |   await login(auth.page);
  131 |   await step(auth.page, "04-first-load-desktop", async () => undefined);
  132 | 
  133 |   // --- Wait for the library and for faces to be grouped.
  134 |   const waitStarted = Date.now();
  135 |   await expect(async () => {
  136 |     await auth.page.goto(`${BASE}/`);
  137 |     await expect(auth.page.getByTestId("thumbnail-grid").getByRole("img").nth(30)).toBeVisible({ timeout: 10_000 });
  138 |   }).toPass({ timeout: 15 * 60_000, intervals: [15_000] });
  139 |   report.gridReadyMs = Date.now() - waitStarted;
  140 |   await auth.page.getByRole("tab", { name: "People" }).click().catch(() => undefined);
  141 |   await expect(async () => {
  142 |     await auth.page.reload();
  143 |     await auth.page.getByRole("tab", { name: "People" }).click();
  144 |     await expect(auth.page.getByText("No clustered faces for the current filter.")).toHaveCount(0, { timeout: 8_000 });
  145 |     await expect(auth.page.locator("img").nth(3)).toBeVisible({ timeout: 8_000 });
  146 |   })
  147 |     .toPass({ timeout: 30 * 60_000, intervals: [30_000] })
  148 |     .catch(() => (report.peopleTimedOut = true));
  149 |   report.peopleReadyMs = Date.now() - waitStarted;
  150 |   await auth.page.waitForTimeout(30_000);
  151 |   await auth.context.storageState({ path: `${OUT}/state.json` });
  152 |   await auth.context.close();
  153 | 
  154 |   // --- Desktop, light theme.
  155 |   {
  156 |     const { context, page } = await newPage(browser, { ...DESKTOP, colorScheme: "light" }, "desktop-light");
  157 |     // A cold load, timed.
  158 |     await page.goto(`${BASE}/`);
  159 |     await shot(page, "05-loading-desktop").catch(() => undefined);
  160 |     await home(page);
  161 |     report.desktopLoad = await page.evaluate(() => {
  162 |       const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
  163 |       const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  164 |       return {
  165 |         domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
  166 |         load: Math.round(nav.loadEventEnd),
  167 |         requests: res.length,
  168 |         transferKB: Math.round(res.reduce((s, r) => s + r.transferSize, 0) / 1024),
  169 |         scriptKB: Math.round(res.filter((r) => r.initiatorType === "script").reduce((s, r) => s + r.transferSize, 0) / 1024),
  170 |         dom: document.querySelectorAll("*").length,
  171 |       };
  172 |     });
  173 |     await step(page, "10-grid-desktop-light", async () => undefined);
  174 |     await step(page, "11-grid-desktop-light-full", async () => undefined, true);
  175 |     await step(page, "12-tile-hover-desktop", async () => {
  176 |       await page.getByTestId("thumbnail-grid").getByRole("img").nth(2).hover();
  177 |       await page.waitForTimeout(1_200);
```