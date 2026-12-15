import { expect, test, type Page } from "@playwright/test";

// The photo viewer on a phone: one bar with back, share and an overflow menu,
// controls that hide on a tap, and touch targets a thumb can hit.

const PHOTO = "GrandCanyon_2024-06-12.jpg";
const VIDEO = "Malibu_2024-06-14.mov";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

// The library is indexed in the background after boot (see smoke.spec.ts).
const openItem = async (page: Page, name: string) => {
  const tile = page.getByLabel(name, { exact: true });
  await expect(async () => {
    await page.goto("/");
    await expect(tile).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 150_000, intervals: [10_000] });
  await tile.click();
  await expect(page.getByRole("button", { name: "More options" })).toBeVisible();
};

test.describe("the viewer on a phone", () => {
  test.setTimeout(180_000);

  test("shows back, share and a menu, each big enough to tap", async ({ page }) => {
    await openItem(page, PHOTO);
    const bar = page
      .locator("[data-viewer-chrome]")
      .filter({ has: page.getByRole("button", { name: "More options" }) });
    const buttons = bar.getByRole("button");
    await expect(buttons).toHaveCount(3);
    for (const button of await buttons.all()) {
      const box = await button.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    // The rest wait in the menu, not on the photo.
    await expect(page.getByRole("button", { name: "Download item" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next" })).toBeHidden();

    await page.getByRole("button", { name: "More options" }).click();
    await expect(page.getByRole("menuitem", { name: "Download" })).toBeVisible();
    // Escape closes the menu, not the viewer.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "More options" })).toBeVisible();
  });

  test("hides the controls on a tap of the photo and brings them back on the next", async ({
    page,
  }) => {
    await openItem(page, PHOTO);
    const hidden = page.locator("[data-chrome-hidden]");
    await expect(hidden).toHaveCount(0);
    await page.touchscreen.tap(206, 457);
    await expect(hidden).toHaveCount(1);
    await page.waitForTimeout(400);
    await page.touchscreen.tap(206, 457);
    await expect(hidden).toHaveCount(0);
    // A tap didn't close the viewer.
    await expect(page.getByRole("button", { name: "More options" })).toBeVisible();
  });

  test("keeps a video's own controls clear of photrix's buttons", async ({ page }) => {
    await openItem(page, VIDEO);
    await expect(page.getByTestId("video-status")).toBeHidden();
    const video = await page.locator("video").first().boundingBox();
    const bar = await page.getByRole("button", { name: "More options" }).boundingBox();
    if (!video || !bar) throw new Error("the video and the bar should both be on screen");
    // The bar sits above the bottom of the video, where its controls are.
    expect(bar.y + bar.height).toBeLessThan(video.y + video.height - 48);
  });
});
