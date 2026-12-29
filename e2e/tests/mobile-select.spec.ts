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

/** Holds a finger on a tile for a second, first dragging it up by `scrollBy`. */
const hold = async (page: Page, name: string, { scrollBy = 0 } = {}) => {
  // Scrolls to the tile and waits for it to stop moving, without tapping it.
  await tile(page, name).tap({ trial: true });
  const box = await tile(page, name).boundingBox();
  if (!box) throw new Error(`${name} should be on screen`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  console.log(`DIAG hold ${Date.now() - T0} box ${JSON.stringify(box)}`);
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

const T0 = Date.now();
test.beforeEach(async ({ page }, info) => {
  const say = (m: string) => console.log(`DIAG ${info.title.slice(0, 9)} ${Date.now() - T0} ${m}`);
  page.on("console", (m) => { if (m.text().startsWith("EV ")) say(m.text()); });
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) say(`NAV ${f.url()}`); });
  page.on("pageerror", (e) => say(`PAGEERROR ${e.message}`));
  await page.addInitScript(() => {
    const at = () => Math.round(performance.now());
    for (const t of ["pointerdown","pointerup","pointercancel","pointermove","touchstart","touchend","touchcancel","contextmenu","click","dragstart","scroll"])
      window.addEventListener(t, (e) => {
        const el = e.target as Element;
        const p = e as PointerEvent;
        console.log(`EV ${at()} ${t} trusted=${e.isTrusted} ts=${Math.round(e.timeStamp)} xy=${p.clientX},${p.clientY} prim=${p.isPrimary} btn=${p.button} <${el?.tagName}> ${el?.closest?.("[aria-label]")?.getAttribute("aria-label") ?? ""}`);
      }, { capture: true, passive: true });
    new PerformanceObserver((l) => { for (const x of l.getEntries()) if (x.duration > 100) console.log(`EV ${at()} longtask start=${Math.round(x.startTime)} dur=${Math.round(x.duration)}`); }).observe({ type: "longtask", buffered: true });
    document.addEventListener("DOMContentLoaded", () => {
      new MutationObserver((ms) => { for (const m of ms) {
        for (const n of m.removedNodes) if (n instanceof Element && (n.matches("button[aria-label]") || n.querySelector("button[aria-label]"))) console.log(`EV ${at()} REMOVED ${n.tagName}.${n.className} n=${n.querySelectorAll("button").length}`);
        if (m.type === "attributes") console.log(`EV ${at()} pressed ${(m.target as Element).getAttribute("aria-label")}=${(m.target as Element).getAttribute("aria-pressed")}`);
        for (const n of m.addedNodes) if (n instanceof Element && (n.getAttribute("role") === "toolbar" || n.querySelector("[role=toolbar]"))) console.log(`EV ${at()} TOOLBAR added`);
      } }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
    });
  });
});
test.afterEach(async ({ page }, info) => {
  console.log(`DIAG ${info.title.slice(0, 9)} ${Date.now() - T0} END ${info.status} ` + JSON.stringify(await page.evaluate(() => ({
    url: location.href, vis: document.visibilityState, focus: document.hasFocus(),
    dialog: !!document.querySelector("dialog[open]"),
    bars: [...document.querySelectorAll("[role=toolbar]")].map((b) => b.getAttribute("aria-label") + ":" + b.textContent?.slice(0, 40)),
    tiles: [...document.querySelectorAll("[data-testid=thumbnail-grid] button[aria-label]")].map((b) => { const r = b.getBoundingClientRect(); return `${b.getAttribute("aria-label")}|${b.getAttribute("aria-pressed")}|${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}x${Math.round(r.height)}`; }).slice(0, 14),
  })))));
});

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
