import { expect, test, type Page } from "@playwright/test";

// Selecting several photos on a phone: hold one to start, tap the others.
// Headless Chromium never opens a phone's image menu on a hold, so refusing that
// menu is covered by ThumbnailTile.longPress.spec.tsx and by trying a real phone.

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

/**
 * Brings a tile to the middle of the screen and returns its centre, once the
 * tile has stopped moving and nothing lies over it. Tiles above grow as their
 * pictures load, which pushes a tile measured too early under the view toggle or
 * off the screen. A raw touch then lands there: Playwright only checks what a
 * finger would hit for its own `tap`.
 */
const settledCentre = async (page: Page, name: string) => {
  let previous = "";
  let centre = { x: 0, y: 0 };
  await expect(async () => {
    const now = await tile(page, name).evaluate((el) => {
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const { x, y, width, height } = el.getBoundingClientRect();
      const at = { x: x + width / 2, y: y + height / 2 };
      return {
        at,
        place: [x, y + window.scrollY, width, height].join(),
        isOnTop: el.contains(document.elementFromPoint(at.x, at.y)),
      };
    });
    const isStill = now.place === previous;
    previous = now.place;
    centre = now.at;
    expect(isStill, `${name} should have stopped moving`).toBe(true);
    expect(now.isOnTop, `nothing should lie over ${name}`).toBe(true);
  }).toPass({ timeout: 60_000, intervals: [500] });
  return centre;
};

/** Holds a finger on a tile for a second, first dragging it up by `scrollBy`. */
const hold = async (page: Page, name: string, { scrollBy = 0 } = {}) => {
  const { x, y } = await settledCentre(page, name);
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
    const bar = page.getByRole("toolbar", { name: "Selection tagging actions" });

    await hold(page, FIRST);
    await expect(bar).toContainText("1 selected");
    await expect(tile(page, FIRST)).toHaveAttribute("aria-pressed", "true");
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
