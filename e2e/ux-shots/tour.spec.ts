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
  test.setTimeout(80 * 60_000);
  await mkdir(OUT, { recursive: true });

  // --- Sign-in screens, before anything is indexed.
  {
    const { context, page } = await newPage(browser, DESKTOP, "login");
    await step(page, "01-login-desktop", async () => {
      await page.goto(`${BASE}/`);
      await expect(page.getByPlaceholder("Username")).toBeVisible({ timeout: 90_000 });
    });
    await step(page, "02-login-error-desktop", async () => {
      await page.getByPlaceholder("Username").fill("admin");
      await page.getByPlaceholder("Password").fill("wrong");
      await page.getByPlaceholder("Password").press("Enter");
      await page.waitForTimeout(1_500);
    });
    await context.close();
    const phone = await newPage(browser, PHONE, "login-phone");
    await step(phone.page, "03-login-phone", async () => {
      await phone.page.goto(`${BASE}/`);
      await expect(phone.page.getByPlaceholder("Username")).toBeVisible({ timeout: 60_000 });
    });
    await phone.context.close();
  }

  // --- Sign in once and keep the session.
  const auth = await newPage(browser, DESKTOP, "desktop");
  await login(auth.page);
  await step(auth.page, "04-first-load-desktop", async () => undefined);

  // --- Wait for the library and for faces to be grouped.
  const waitStarted = Date.now();
  await expect(async () => {
    await auth.page.goto(`${BASE}/`);
    await expect(auth.page.getByTestId("thumbnail-grid").getByRole("img").nth(30)).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 15 * 60_000, intervals: [15_000] });
  report.gridReadyMs = Date.now() - waitStarted;
  await auth.page.getByRole("tab", { name: "People" }).click().catch(() => undefined);
  await expect(async () => {
    await auth.page.reload();
    await auth.page.getByRole("tab", { name: "People" }).click();
    await expect(auth.page.getByText("No clustered faces for the current filter.")).toHaveCount(0, { timeout: 8_000 });
    await expect(auth.page.locator("img").nth(3)).toBeVisible({ timeout: 8_000 });
  })
    .toPass({ timeout: 12 * 60_000, intervals: [30_000] })
    .catch(() => (report.peopleTimedOut = true));
  report.peopleReadyMs = Date.now() - waitStarted;
  await auth.page.waitForTimeout(30_000);
  await auth.context.close();

  // --- Desktop, light theme.
  {
    const { context, page } = await newPage(browser, { ...DESKTOP, colorScheme: "light" }, "desktop-light", true);
    // A cold load, timed.
    await page.goto(`${BASE}/`);
    await shot(page, "05-loading-desktop").catch(() => undefined);
    await home(page);
    report.desktopLoad = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
      const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      return {
        domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
        load: Math.round(nav.loadEventEnd),
        requests: res.length,
        transferKB: Math.round(res.reduce((s, r) => s + r.transferSize, 0) / 1024),
        scriptKB: Math.round(res.filter((r) => r.initiatorType === "script").reduce((s, r) => s + r.transferSize, 0) / 1024),
        dom: document.querySelectorAll("*").length,
      };
    });
    await step(page, "10-grid-desktop-light", async () => undefined);
    await step(page, "11-grid-desktop-light-full", async () => undefined, true);
    await step(page, "12-tile-hover-desktop", async () => {
      await page.getByTestId("thumbnail-grid").getByRole("img").nth(2).hover();
      await page.waitForTimeout(1_200);
    });
    await step(page, "13-grid-scrolled-desktop", async () => {
      await page.mouse.move(5, 5);
      await page.mouse.wheel(0, 900);
      await page.waitForTimeout(1_000);
    });
    await page.mouse.wheel(0, -5000);
    await step(page, "14-keyboard-focus-desktop", async () => {
      await page.locator("body").click({ position: { x: 5, y: 400 } });
      for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
    });
    await step(page, "15-sort-desktop", async () => {
      await page.getByRole("group", { name: "Sort results" }).locator("button").first().click();
    });
    await home(page);
    await step(page, "20-filterbar-desktop", async () => filterBar(page));
    for (const [name, label] of [
      ["21-filter-folders", "Folders filter"],
      ["22-filter-mediatype", "Media type filter"],
      ["23-filter-faces", "People face filter"],
      ["24-filter-people", "People in image filter"],
      ["25-filter-camera", "Camera and lens filter"],
      ["26-filter-rating", "Rating filter"],
      ["27-filter-date", "Date filter"],
      ["28-filter-map", "Map filter"],
    ] as const) {
      await step(page, `${name}-desktop`, async () => {
        await home(page);
        await openPanel(page, label);
        if (label === "Map filter") await page.waitForTimeout(4_000);
      });
    }
    await step(page, "29-filter-date-applied-desktop", async () => {
      await home(page);
      await openPanel(page, "Date filter");
      const bar = page.locator("[class*=DateHistogram] [class*=bar]").nth(2);
      if (await bar.count()) await bar.click();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(1_500);
    });
    for (const [name, query] of [
      ["30-search-canyon", "grand canyon"],
      ["31-search-person", "Mark Twain"],
      ["32-search-semantic", "bird flying"],
      ["33-search-none", "zzqxv purple elephant"],
    ] as const) {
      await step(page, `${name}-desktop`, async () => {
        await home(page);
        const box = page.getByRole("combobox", { name: "Search your photos" }).or(page.getByLabel("Search your photos"));
        await box.first().fill(query);
        await box.first().press("Enter");
        await page.waitForTimeout(6_000);
      });
    }
    await step(page, "34-search-typing-desktop", async () => {
      await home(page);
      await page.getByLabel("Search your photos").first().click();
      await page.getByLabel("Search your photos").first().pressSequentially("yellow", { delay: 60 });
      await page.waitForTimeout(1_200);
    });

    // Viewer.
    await home(page);
    await step(page, "40-viewer-photo-desktop", async () => openTile(page, "sunrise.jpg"));
    await step(page, "41-viewer-info-desktop", async () => {
      await page.getByRole("button", { name: "Show file info" }).click();
      await page.waitForTimeout(1_500);
    });
    await step(page, "41b-viewer-info-scrolled-desktop", async () => {
      await page.getByLabel("File info panel").hover();
      await page.mouse.wheel(0, 800);
    });
    await step(page, "42-viewer-next-desktop", async () => {
      await page.keyboard.press("ArrowRight");
      await page.waitForTimeout(1_500);
    });
    await closeViewer(page);
    await step(page, "43-viewer-faces-desktop", async () => {
      await home(page);
      await openTile(page, "1909 Orville and Wilbur.jpg");
      const faces = page.getByRole("button", { name: "Show faces" });
      if (await faces.count()) await faces.click();
      await page.waitForTimeout(1_500);
    });
    await step(page, "44-viewer-edit-desktop", async () => {
      await page.getByRole("button", { name: "Edit photo" }).click();
      await page.waitForTimeout(2_000);
    });
    await closeViewer(page);
    await closeViewer(page);
    await step(page, "45-viewer-video-desktop", async () => {
      await home(page);
      await openTile(page, "old-faithful-eruption.mp4");
      await page.waitForTimeout(5_000);
    });
    await step(page, "46-viewer-video-settings-desktop", async () => {
      await page.getByRole("button", { name: "Settings" }).first().click();
    });
    await page.keyboard.press("Escape");
    await closeViewer(page);
    await step(page, "47-viewer-4k-video-desktop", async () => {
      await home(page);
      await openTile(page, "earth-from-iss-4k.mp4");
      await page.waitForTimeout(6_000);
    });
    await closeViewer(page);

    // Selection.
    await step(page, "50-selection-desktop", async () => {
      await home(page);
      const tiles = page.getByTestId("thumbnail-grid").getByRole("img");
      await tiles.nth(1).hover();
      await page.waitForTimeout(400);
      await page.locator("[class*=checkboxOverlay]").first().click();
      await tiles.nth(3).hover();
      await page.locator("[class*=checkboxOverlay]").nth(1).click().catch(() => undefined);
      await page.waitForTimeout(800);
    });
    await step(page, "51-selection-share-desktop", async () => {
      await page.getByRole("button", { name: "Share selected" }).click();
      await page.waitForTimeout(2_000);
    });
    await page.keyboard.press("Escape");

    // Panels.
    await step(page, "60-account-desktop", async () => {
      await home(page);
      await page.getByTitle("Account").click();
      await page.waitForTimeout(1_500);
    });
    await step(page, "60b-account-desktop-full", async () => undefined, true);
    await page.keyboard.press("Escape");
    await step(page, "61-status-desktop", async () => {
      await home(page);
      await page.getByTitle("Server Status").click();
      await page.waitForTimeout(2_000);
    });
    await page.keyboard.press("Escape");
    await step(page, "62-comments-desktop", async () => {
      await home(page);
      await page.getByTitle("Send a comment or suggestion").click();
    });
    await page.keyboard.press("Escape");
    await step(page, "63-share-view-desktop", async () => {
      await home(page);
      await page.getByRole("button", { name: /Share/ }).first().click();
      await page.waitForTimeout(2_500);
    });
    report.clipboard = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
    await page.keyboard.press("Escape");

    // People.
    await step(page, "70-people-desktop", async () => {
      await home(page);
      await page.getByRole("tab", { name: "People" }).click();
      await page.waitForTimeout(3_000);
    });
    await step(page, "70b-people-desktop-full", async () => undefined, true);
    await step(page, "71-person-desktop", async () => {
      await page.locator("main img, [class*=PeopleView] img").first().click();
      await page.waitForTimeout(3_000);
    });
    await step(page, "71b-person-desktop-full", async () => undefined, true);
    await step(page, "72-people-3d-desktop", async () => {
      await page.goBack();
      await page.waitForTimeout(1_500);
      await page.getByRole("button", { name: /3D face embedding|Face map/ }).click();
      await page.waitForTimeout(4_000);
    });
    await context.close();
  }

  // --- Desktop, dark theme.
  {
    const { context, page } = await newPage(browser, { ...DESKTOP, colorScheme: "dark" }, "desktop-dark", true);
    await home(page);
    await step(page, "80-grid-desktop-dark", async () => undefined);
    await step(page, "81-filter-faces-dark", async () => openPanel(page, "People face filter"));
    await step(page, "82-people-dark", async () => {
      await home(page);
      await page.getByRole("tab", { name: "People" }).click();
      await page.waitForTimeout(3_000);
    });
    await step(page, "83-viewer-dark", async () => {
      await home(page);
      await openTile(page, "kolb-studio-sunset.jpg");
    });
    await context.close();
  }

  // --- Phone.
  {
    const { context, page } = await newPage(browser, { ...PHONE, colorScheme: "light" }, "phone", true);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const t0 = Date.now();
    await page.goto(`${BASE}/`);
    await expect(page.getByTestId("thumbnail-grid").getByRole("img").first()).toBeVisible({ timeout: 60_000 });
    report.phoneFirstTileMs4xCpu = Date.now() - t0;
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await page.waitForTimeout(1_500);
    await step(page, "90-grid-phone", async () => undefined);
    await step(page, "91-grid-phone-scrolled", async () => {
      await page.evaluate(() => window.scrollBy(0, 700));
      await page.waitForTimeout(1_000);
    });
    await step(page, "92-filterbar-phone", async () => {
      await home(page);
      await filterBar(page);
    });
    for (const [name, label] of [
      ["93-filter-faces-phone", "People face filter"],
      ["94-filter-date-phone", "Date filter"],
      ["95-filter-map-phone", "Map filter"],
      ["95b-filter-folders-phone", "Folders filter"],
    ] as const) {
      await step(page, name, async () => {
        await home(page);
        await openPanel(page, label);
        if (label === "Map filter") await page.waitForTimeout(4_000);
      });
    }
    await step(page, "96-search-phone", async () => {
      await home(page);
      await page.getByLabel("Search your photos").first().fill("old faithful");
      await page.getByLabel("Search your photos").first().press("Enter");
      await page.waitForTimeout(6_000);
    });
    await step(page, "97-viewer-phone", async () => {
      await home(page);
      await openTile(page, "rainbow-pima-point.jpg");
    });
    await step(page, "97b-viewer-phone-more", async () => {
      await page.getByRole("button", { name: "More options" }).first().click();
    });
    await page.keyboard.press("Escape");
    await step(page, "97c-viewer-phone-info", async () => {
      await page.getByRole("button", { name: "More options" }).first().click();
      await page.getByRole("menuitem", { name: /file info/i }).click();
      await page.waitForTimeout(1_500);
    });
    await closeViewer(page);
    await closeViewer(page);
    await step(page, "98-video-phone", async () => {
      await home(page);
      await openTile(page, "morning-geyser.mov");
      await page.waitForTimeout(5_000);
    });
    await closeViewer(page);
    await step(page, "99-selection-phone", async () => {
      await home(page);
      const tile = page.getByTestId("thumbnail-grid").getByRole("img").nth(1);
      const box = await tile.boundingBox();
      if (!box) throw new Error("no tile");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(900);
      await page.mouse.up();
      await page.waitForTimeout(800);
    });
    await step(page, "A0-people-phone", async () => {
      await home(page);
      await page.getByRole("tab", { name: "People" }).click();
      await page.waitForTimeout(3_000);
    });
    await step(page, "A1-person-phone", async () => {
      await page.locator("main img, [class*=PeopleView] img").first().click();
      await page.waitForTimeout(3_000);
    });
    await step(page, "A1b-person-phone-full", async () => undefined, true);
    await step(page, "A2-account-phone", async () => {
      await home(page);
      await page.getByTitle("Account").click();
      await page.waitForTimeout(1_500);
    });
    await page.keyboard.press("Escape");
    await step(page, "A3-status-phone", async () => {
      await home(page);
      await page.getByTitle("Server Status").click();
      await page.waitForTimeout(2_000);
    });
    await context.close();
  }

  // --- Phone landscape and tablet.
  {
    const { context, page } = await newPage(browser, { ...PHONE, viewport: { width: 844, height: 390 } }, "landscape", true);
    await home(page);
    await step(page, "B0-grid-landscape", async () => undefined);
    await step(page, "B1-viewer-landscape", async () => openTile(page, "old-faithful.jpg"));
    await context.close();
    const tablet = await newPage(browser, { viewport: { width: 820, height: 1180 }, hasTouch: true, deviceScaleFactor: 1 }, "tablet", true);
    await home(tablet.page);
    await step(tablet.page, "B2-grid-tablet", async () => undefined);
    await step(tablet.page, "B3-filterbar-tablet", async () => filterBar(tablet.page));
    await tablet.context.close();
  }

  // --- A share link, opened signed out.
  const link = typeof report.clipboard === "string" && report.clipboard.includes("token=") ? report.clipboard : null;
  if (link) {
    for (const [name, options] of [
      ["C0-share-desktop", DESKTOP],
      ["C1-share-phone", PHONE],
    ] as const) {
      const { context, page } = await newPage(browser, options, name);
      await step(page, name, async () => {
        await page.goto(link.replace(/^https?:\/\/[^/]+/, BASE));
        await page.waitForTimeout(5_000);
      });
      await context.close();
    }
  }

  await writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));
});
