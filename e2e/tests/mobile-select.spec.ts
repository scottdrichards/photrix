import { expect, test, type Page } from "@playwright/test";

// Selecting several photos on a phone: hold one to start, tap the others.

const FIRST = "GrandCanyon_2024-06-12.jpg";
const SECOND = "no_metadata.jpg";

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

const tile = (page: Page, name: string) => page.getByLabel(name, { exact: true });

// The library is indexed in the background after boot (see smoke.spec.ts).
const openLibrary = async (page: Page) => {
  await expect(async () => {
    await page.goto("/");
    await expect(tile(page, FIRST)).toBeVisible({ timeout: 5_000 });
    await expect(tile(page, SECOND)).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 150_000, intervals: [10_000] });
};

/** Real touch input, so Chromium's own long-press handling runs too. */
const hold = async (page: Page, name: string, { scrollBy = 0 } = {}) => {
  await tile(page, name).scrollIntoViewIfNeeded();
  const box = await tile(page, name).boundingBox();
  if (!box) throw new Error(`${name} should be on screen`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  for (let moved = 0; moved < scrollBy; moved += 20) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y - moved - 20 }],
    });
  }
  await page.waitForTimeout(1_000);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};

test.describe("selecting photos on a phone", () => {
  test.setTimeout(180_000);

  test("holding a photo starts a selection that taps add to", async ({ page }) => {
    await openLibrary(page);
    await page.evaluate(() => {
      window.addEventListener("contextmenu", (e) => {
        document.body.dataset.browserMenu = e.defaultPrevented ? "refused" : "shown";
      });
    });
    const bar = page.getByRole("toolbar", { name: "Selection tagging actions" });

    await hold(page, FIRST);
    await expect(bar).toContainText("1 selected");
    await expect(tile(page, FIRST)).toHaveAttribute("aria-pressed", "true");
    // The browser asked to open its image menu, and the page said no.
    await expect(page.locator("body")).toHaveAttribute("data-browser-menu", "refused");
    // Lifting the finger didn't open the photo.
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    await tile(page, SECOND).tap();
    await expect(bar).toContainText("2 selected");

    // Unchecking them all ends the selection, and a tap opens a photo again.
    await tile(page, SECOND).tap();
    await tile(page, FIRST).tap();
    await expect(bar).toHaveCount(0);
    await tile(page, FIRST).tap();
    await expect(page.getByRole("button", { name: "More options" })).toBeVisible();
  });

  test("scrolling with a finger on a photo selects nothing", async ({ page }) => {
    await openLibrary(page);
    await hold(page, FIRST, { scrollBy: 120 });
    await expect(page.getByRole("toolbar", { name: "Selection tagging actions" })).toHaveCount(0);
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  });
});
