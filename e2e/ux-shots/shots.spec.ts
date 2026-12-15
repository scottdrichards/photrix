import { mkdir } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const OUT = "ux-shots-out";
const BASE = "http://localhost:5273";

const shot = async (page: Page, name: string) => {
  await mkdir(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

// The library is indexed in the background after boot; reload until the tile shows.
const openTile = async (page: Page, name: string) => {
  const tile = page.getByLabel(name, { exact: true });
  await expect(async () => {
    await page.goto(`${BASE}/`);
    await expect(tile).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  await tile.click();
};

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const AFTER = !!process.env.UX_AFTER;

for (const [label, viewport] of [
  ["portrait", { width: 390, height: 844 }],
  ["landscape", { width: 844, height: 390 }],
] as const) {
  test(`photo ${label}`, async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, viewport });
    const page = await context.newPage();
    await openTile(page, "GrandCanyon_2024-06-12.jpg");
    await page.waitForTimeout(3_000);
    await shot(page, `phone-${label}-photo`);
    if (AFTER) {
      await page.touchscreen.tap(viewport.width / 2, viewport.height / 2);
      await page.waitForTimeout(1_000);
      await shot(page, `phone-${label}-photo-hidden`);
      await page.touchscreen.tap(viewport.width / 2, viewport.height / 2);
      await page.waitForTimeout(1_000);
      await page.getByRole("button", { name: "More options" }).click();
      await page.waitForTimeout(500);
      await shot(page, `phone-${label}-photo-menu`);
    }
    await context.close();
  });

  test(`video ${label}`, async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, viewport });
    const page = await context.newPage();
    await openTile(page, "Malibu_2024-06-14.mov");
    await page.waitForTimeout(6_000);
    await shot(page, `phone-${label}-video`);
    if (AFTER) {
      await page.getByRole("button", { name: "More options" }).click();
      await page.waitForTimeout(500);
      await shot(page, `phone-${label}-video-menu`);
      await page.keyboard.press("Escape");
    }
    await page.locator("video").first().evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      void v.play();
    });
    await page.waitForTimeout(5_000);
    await shot(page, `phone-${label}-video-playing`);
    await context.close();
  });
}
