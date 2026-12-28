import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

// Throwaway (ux-tour branches only): holding a thumbnail on a phone.
const OUT = "ux-shots-out";
const NAMES = ["GrandCanyon_2024-06-12.jpg", "no_metadata.jpg", "Screenshot_2024-07-01.png"];
const report: Record<string, unknown> = {};

const phone = async (page: Page, label: string) => {
  const tile = (name: string) => page.getByLabel(name, { exact: true }).first();
  await expect(async () => {
    await page.goto("/");
    for (const name of NAMES) await expect(tile(name)).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  await page.waitForTimeout(2_000);
  await page.evaluate(() => {
    const w = window as unknown as { __log: unknown[] };
    w.__log = [];
    const start = performance.now();
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "contextmenu", "dragstart", "click"])
      window.addEventListener(type, (e) =>
        w.__log.push({
          t: Math.round(performance.now() - start),
          type,
          pointerType: (e as PointerEvent).pointerType,
          target: (e.target as Element).tagName,
          prevented: e.defaultPrevented,
        }));
  });
  await tile(NAMES[0]).scrollIntoViewIfNeeded();
  const box = await tile(NAMES[0]).boundingBox();
  if (!box) throw new Error("no tile");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await page.waitForTimeout(1_000);
  await page.screenshot({ path: `${OUT}/${label}-holding.png` });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(1_000);
  await page.screenshot({ path: `${OUT}/${label}-lifted.png` });
  report[label] = await page.evaluate(() => (window as unknown as { __log: unknown[] }).__log);
  if (await page.getByRole("toolbar", { name: "Selection tagging actions" }).isVisible()) {
    for (const name of NAMES.slice(1)) await tile(name).tap();
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${OUT}/${label}-three-selected.png` });
  }
  await writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));
};

test("hold to select", async ({ browser }) => {
  await mkdir(OUT, { recursive: true });
  for (const [label, width, height] of [["android", 412, 915], ["iphone-size", 390, 844], ["landscape", 915, 412]] as const) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await phone(await context.newPage(), label).catch(async (error) => {
      report[`${label}-error`] = String(error).slice(0, 800);
      await writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));
    });
    await context.close();
  }
});
