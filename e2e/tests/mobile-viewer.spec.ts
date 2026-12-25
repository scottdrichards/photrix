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

  test("keeps a video's settings in its player, under the picture", async ({ page }) => {
    await openItem(page, VIDEO);
    await expect(page.getByTestId("video-status")).toBeHidden();

    // The viewer's menu holds the item's actions, not the video's settings.
    await page.getByRole("button", { name: "More options" }).click();
    await expect(page.getByRole("menuitem", { name: /Quality|captions/i })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");

    const settings = page.getByRole("button", { name: "Settings" });
    // The viewer's own video: the grid behind it has videos of its own.
    const viewerVideo = page.locator("dialog[open] video");
    const video = await viewerVideo.boundingBox();
    const box = await settings.boundingBox();
    if (!video || !box)
      throw new Error("the video and its settings should both be on screen");
    expect(box.width).toBeGreaterThanOrEqual(44);
    // The player's controls sit on the video, along its bottom edge.
    expect(box.y + box.height).toBeLessThanOrEqual(video.y + video.height + 1);
    expect(box.y).toBeGreaterThan(video.y + video.height / 2);

    await settings.click();
    await page.getByRole("menuitem", { name: /Speed/ }).click();
    await page.getByRole("menuitemradio", { name: "1.5×" }).click();
    expect(await viewerVideo.evaluate((v) => v.playbackRate)).toBe(1.5);

    // A tap on the picture hides the controls, player's included, and the next brings them back.
    const hidden = page.locator("[data-chrome-hidden]");
    await page.touchscreen.tap(video.x + video.width / 2, video.y + video.height / 5);
    await expect(hidden).toHaveCount(1);
    await page.waitForTimeout(400);
    await page.touchscreen.tap(video.x + video.width / 2, video.y + video.height / 5);
    await expect(hidden).toHaveCount(0);
  });
});

test.describe("the viewer on a phone on its side", () => {
  test.setTimeout(180_000);
  test.use({ viewport: { width: 915, height: 412 }, isMobile: true, hasTouch: true });

  test("puts the file info beside the photo, full height, not squeezed under it", async ({
    page,
  }) => {
    await openItem(page, PHOTO);
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByRole("menuitem", { name: "Info" }).click();
    const panel = await page.getByRole("complementary", { name: "File info panel" }).boundingBox();
    if (!panel) throw new Error("the file info panel should be on screen");
    expect(panel.x).toBeGreaterThan(915 / 2);
    expect(panel.x + panel.width).toBeGreaterThanOrEqual(914);
    expect(panel.height).toBeGreaterThanOrEqual(400);
    // The photo keeps the rest of the width, to the panel's left.
    const photo = await page.locator('dialog[open] [data-role="image"]').boundingBox();
    if (!photo) throw new Error("the photo should be on screen");
    expect(photo.x + photo.width).toBeLessThanOrEqual(panel.x + 1);
  });
});
