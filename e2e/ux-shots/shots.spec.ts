import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const OUT = "ux-shots-out";
const metrics: Record<string, unknown> = {};

const shot = async (page: Page, name: string) => {
  await mkdir(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

const measure = async (page: Page, name: string) => {
  metrics[name] = await page.evaluate(() => {
    const grid = document.querySelector('[data-testid="thumbnail-grid"]');
    const tiles = grid ? [...grid.querySelectorAll("button[aria-label]")] : [];
    const last = tiles.at(-1)?.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollHeight: document.scrollingElement?.scrollHeight,
      gridRect: grid?.getBoundingClientRect().toJSON(),
      tiles: tiles.length,
      lastTileBottom: last?.bottom,
      imgsLoaded: grid ? [...grid.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth > 0).length : 0,
    };
  });
  await mkdir(OUT, { recursive: true });
  await writeFile(`${OUT}/metrics.json`, JSON.stringify(metrics, null, 2));
};

// The library is indexed in the background after boot; reload until the grid
// shows at least `min` tiles.
const waitForLibrary = async (page: Page, url: string, min: number) => {
  const tiles = page.locator('[data-testid="thumbnail-grid"] button[aria-label]');
  await expect(async () => {
    await page.goto(url);
    await expect(tiles.first()).toBeVisible({ timeout: 10_000 });
    expect(await tiles.count()).toBeGreaterThanOrEqual(min);
  }).toPass({ timeout: 600_000, intervals: [15_000] });
};

const MIN_TILES = Number(process.env.UX_MIN_TILES ?? "20");

test.describe.serial("grid on tall screens", () => {
  for (const [w, h, scale] of [
    [1440, 3440, 0.5],
    [2160, 3840, 0.5],
    [1080, 1920, 0.5],
  ] as const) {
    test(`grid ${w}x${h}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
      const page = await context.newPage();
      await waitForLibrary(page, "http://localhost:5273/", MIN_TILES);
      await page.waitForTimeout(6_000);
      await measure(page, `grid-${w}x${h}`);
      await shot(page, `grid-${w}x${h}`);
      await context.close();
    });
  }

  test("grid in a cross-origin iframe, tall and resized", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1080, height: 3300 }, deviceScaleFactor: 0.5 });
    const page = await context.newPage();
    await page.goto("http://localhost:5273/");
    await page.setContent(
      `<body style="margin:0;background:#c33"><iframe id="f" src="http://127.0.0.1:5273/" style="display:block;width:1080px;height:3200px;border:0"></iframe></body>`,
    );
    const frame = page.frameLocator("#f");
    await expect(frame.locator('[data-testid="thumbnail-grid"] button[aria-label]').first()).toBeVisible({ timeout: 120_000 });
    await page.waitForTimeout(8_000);
    await shot(page, "iframe-3200");
    await page.setContent(
      `<body style="margin:0;background:#c33"><iframe id="f" src="http://127.0.0.1:5273/" style="display:block;width:1080px;height:900px;border:0"></iframe></body>`,
    );
    await expect(frame.locator('[data-testid="thumbnail-grid"] button[aria-label]').first()).toBeVisible({ timeout: 120_000 });
    await page.waitForTimeout(5_000);
    await page.evaluate(() => {
      (document.getElementById("f") as HTMLIFrameElement).style.height = "3200px";
    });
    await page.waitForTimeout(8_000);
    await shot(page, "iframe-900-then-3200");
    await context.close();
  });
});

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

test.describe.serial("viewer on a phone", () => {
  for (const [label, viewport] of [
    ["portrait", { width: 412, height: 915 }],
    ["landscape", { width: 915, height: 412 }],
  ] as const) {
    test(`viewer ${label}`, async ({ browser }) => {
      const context = await browser.newContext({ ...PHONE, viewport });
      const page = await context.newPage();
      await waitForLibrary(page, "http://localhost:5273/", MIN_TILES);
      await shot(page, `phone-${label}-grid`);

      await page.getByLabel("GrandCanyon_2024-06-14.jpg", { exact: true }).or(page.getByLabel("GrandCanyon_2024-06-12.jpg", { exact: true })).first().click();
      await page.waitForTimeout(3_000);
      await shot(page, `phone-${label}-photo`);
      if (process.env.UX_AFTER) {
        // Tap the photo: the controls hide; tap again: they come back.
        await page.mouse.click(viewport.width / 2, viewport.height / 2);
        await page.waitForTimeout(800);
        await shot(page, `phone-${label}-photo-tapped`);
        await page.mouse.click(viewport.width / 2, viewport.height / 2);
        await page.waitForTimeout(800);
        await page.getByRole("button", { name: "More options" }).click();
        await page.waitForTimeout(400);
        await shot(page, `phone-${label}-photo-menu`);
        await page.keyboard.press("Escape");
      }
      await page.goto("http://localhost:5273/");
      await page.getByLabel("Malibu_2024-06-14.mov", { exact: true }).click();
      await page.waitForTimeout(6_000);
      await shot(page, `phone-${label}-video`);
      const video = page.locator("video").first();
      await video.evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        void v.play();
      });
      await page.waitForTimeout(5_000);
      await shot(page, `phone-${label}-video-playing`);
      if (process.env.UX_AFTER) {
        await page.mouse.click(viewport.width / 2, 40);
        await page.waitForTimeout(500);
        await page.getByRole("button", { name: "More options" }).click();
        await page.waitForTimeout(400);
        await shot(page, `phone-${label}-video-menu`);
      }
      await context.close();
    });
  }
});
