import { mkdir } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const OUT = "ux-shots-out";
const BASE = "http://localhost:5273";
const AFTER = !!process.env.UX_AFTER;

const shot = async (page: Page, name: string) => {
  await mkdir(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png` });
};

const openTile = async (page: Page, name: string) => {
  const tile = page.getByLabel(name, { exact: true });
  await expect(async () => {
    await page.goto(`${BASE}/`);
    await expect(tile).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  await tile.click();
};

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

for (const [label, options] of [
  ["portrait", { ...PHONE, viewport: { width: 390, height: 844 } }],
  ["landscape", { ...PHONE, viewport: { width: 844, height: 390 } }],
  ["desktop", { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }],
] as const) {
  for (const clip of ["Malibu_2024-06-14.mov", "big_buck_bunny_20s_h265.mp4"]) {
    const tag = `${label}-${clip.split(/[._]/)[0]}`;
    test(`video ${tag}`, async ({ browser }) => {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      await openTile(page, clip);
      await page.waitForTimeout(6_000);
      await shot(page, `${tag}-paused`);
      const settings = page.getByRole("button", { name: "Settings" });
      if (AFTER && (await settings.count())) {
        await settings.click();
        await page.waitForTimeout(400);
        await shot(page, `${tag}-settings`);
        const quality = page.getByRole("menuitem", { name: /Quality/ });
        if (await quality.count()) {
          await quality.click();
          await page.waitForTimeout(400);
          await shot(page, `${tag}-quality`);
        }
        await page.keyboard.press("Escape");
      }
      await page.locator("dialog[open] video").evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        v.loop = true;
        void v.play();
      });
      await page.waitForTimeout(1_500);
      await shot(page, `${tag}-playing`);
      await context.close();
    });
  }
}
