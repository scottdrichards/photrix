import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";

// Throwaway (ux-tour branches only): viewer and date filter screenshots, plus a
// frame-by-frame record of what the viewer paints as a swipe lands.

const OUT = "ux-shots-out";
const PHOTO = "GrandCanyon_2024-06-12.jpg";
const report: Record<string, unknown> = {};
const save = () => writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));

const shot = async (page: Page, name: string) => {
  await mkdir(OUT, { recursive: true });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

const step = async (page: Page, name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    await shot(page, name);
  } catch (error) {
    report[`${name}-error`] = String(error).slice(0, 600);
    await save();
    await shot(page, `${name}--FAILED`).catch(() => undefined);
  }
};

const ctx = async (browser: Browser, options: object) => (await browser.newContext(options)).newPage();

const home = async (page: Page) => {
  const tile = page.getByLabel(PHOTO, { exact: true });
  await expect(async () => {
    await page.goto("/");
    await expect(tile).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  await page.waitForTimeout(1_500);
};

const openPhoto = async (page: Page) => {
  await page.getByLabel(PHOTO, { exact: true }).first().click();
  await page.waitForTimeout(2_500);
};

const openInfo = async (page: Page, compact: boolean) => {
  if (compact) {
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByRole("menuitem", { name: "Info" }).click();
  } else {
    await page.getByRole("button", { name: "Show file info" }).click();
  }
};

const openDate = async (page: Page) => {
  const toggle = page.getByRole("button", { name: /^Filters/ });
  if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
  }
  await page.getByRole("button", { name: "Date filter", exact: true }).click();
  await page.waitForTimeout(1_500);
};

const tryDates = async (page: Page) => {
  const from = page.getByLabel("From", { exact: true });
  if (!(await from.isVisible())) return;
  await from.fill("2024-06-01");
  await page.getByLabel("To", { exact: true }).fill("2024-06-30");
};

// Swipes left with real touch input and records, every animation frame, the
// centre image's src and opacity and whether the loading pill is up.
const swipeFrames = async (page: Page, label: string) => {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __stop: boolean };
    w.__frames = [];
    w.__stop = false;
    const tick = () => {
      const img = document.querySelector<HTMLImageElement>('dialog[open] [data-role="image"]');
      const pill = document.querySelector('dialog[open] [aria-live="polite"]');
      w.__frames.push({
        t: Math.round(performance.now()),
        alt: img?.alt,
        src: img?.getAttribute("src"),
        opacity: img ? getComputedStyle(img).opacity : null,
        pill: pill ? getComputedStyle(pill).opacity : null,
      });
      if (!w.__stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const cdp = await page.context().newCDPSession(page);
  const y = 420;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 320, y }] });
  for (let i = 1; i <= 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 320 - i * 30, y }] });
    await page.waitForTimeout(16);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(2_500);
  const frames = (await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __stop: boolean };
    w.__stop = true;
    return w.__frames;
  })) as Array<{ alt?: string; src?: string | null; opacity: string | null; pill: string | null }>;
  const before = frames[0];
  // The photo just swiped away, painted in the centre under the next photo's name.
  const staleFrames = frames.filter(
    (f) => f.alt !== before?.alt && f.src === before?.src && Number(f.opacity) > 0.01,
  ).length;
  const pillFrames = frames.filter((f) => f.pill !== null && Number(f.pill) > 0.01).length;
  report[`swipe-${label}`] = { from: before?.alt, to: frames.at(-1)?.alt, staleFrames, pillFrames, frames: frames.length };
  report[`swipe-${label}-frames`] = frames.slice(0, 120);
  await save();
};

test("viewer and date filter", async ({ browser }) => {
  await mkdir(OUT, { recursive: true });

  const desktop = await ctx(browser, { viewport: { width: 1440, height: 900 } });
  await home(desktop);
  await step(desktop, "desktop-viewer-info", async () => {
    await openPhoto(desktop);
    await openInfo(desktop, false);
  });
  await desktop.keyboard.press("Escape");
  await step(desktop, "desktop-date-filter", () => openDate(desktop));
  await step(desktop, "desktop-date-picked", () => tryDates(desktop));
  await step(desktop, "desktop-date-zoomed", async () => {
    const zoom = desktop.getByRole("button", { name: "Zoom in" });
    if (await zoom.isVisible()) await zoom.click();
  });

  const phone = await ctx(browser, {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await home(phone);
  await step(phone, "phone-portrait-viewer", () => openPhoto(phone));
  for (let i = 1; i <= 3; i++) await swipeFrames(phone, `phone-${i}`);
  await step(phone, "phone-portrait-viewer-info", () => openInfo(phone, true));
  await phone.goto("/");
  await step(phone, "phone-date-filter", async () => {
    await home(phone);
    await openDate(phone);
  });
  await step(phone, "phone-date-picked", () => tryDates(phone));

  const landscape = await ctx(browser, {
    viewport: { width: 844, height: 390 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await home(landscape);
  await step(landscape, "phone-landscape-viewer", () => openPhoto(landscape));
  await step(landscape, "phone-landscape-viewer-info", () => openInfo(landscape, true));
  await save();
});
