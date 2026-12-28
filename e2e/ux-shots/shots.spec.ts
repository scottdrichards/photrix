import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";

// Throwaway (ux-tour branches only): sharing a search from a phone, end to end.
const OUT = "ux-shots-out";
const PASSWORD = "throwaway-shots";
const report: Record<string, unknown> = {};
const save = () => writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));
const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

const step = async (name: string, page: Page, run: () => Promise<unknown>) => {
  try {
    report[name] = (await run()) ?? "ok";
  } catch (error) {
    report[name] = `FAILED ${String(error).slice(0, 600)}`;
  }
  await page.waitForTimeout(1_200);
  await page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
  await save();
};

const box = (page: Page) => page.getByRole("searchbox", { name: "Search your photos" });
const names = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[aria-label]")]
      .map((el) => el.getAttribute("aria-label") ?? "")
      .filter((label) => /\.(jpe?g|png|heic|mov|mp4|webp)$/i.test(label)),
  );

const visit = async (browser: Browser, url: string, label: string, also?: (page: Page) => Promise<void>) => {
  const context = await browser.newContext(phone);
  const page = await context.newPage();
  await step(label, page, async () => {
    await page.goto(url);
    await page.waitForURL((u) => !u.pathname.startsWith("/share"), { timeout: 60_000 });
    await page.waitForTimeout(5_000);
    return {
      url: page.url().replace(/token=[^&]+/, "token=…"),
      box: (await box(page).count()) ? await box(page).inputValue() : null,
      shown: await names(page),
    };
  });
  await also?.(page);
  await context.close();
};

test("share a search", async ({ browser }) => {
  await mkdir(OUT, { recursive: true });
  const context = await browser.newContext({ ...phone, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("photrix_search_sources_off", JSON.stringify(["semantic"]));
  });
  await page.route("**/api/search/interpret", (route) =>
    route.fulfill({
      json: {
        interpreted: true,
        query: "trip photos 2024",
        filter: {
          mediaTypeFilter: "photo",
          dateRange: { start: Date.UTC(2024, 0, 1), end: Date.UTC(2025, 0, 1) - 1 },
          semanticQuery: "trip",
        },
        chips: [
          { field: "mediaTypeFilter", label: "Photos only", sourceText: "photos" },
          { field: "dateRange", label: "2024", sourceText: "2024" },
          { field: "semanticQuery", label: "“trip”" },
        ],
        ignored: [],
      },
    }),
  );
  await page.goto("/");
  await page.getByLabel(/username/i).fill("admin").catch(() => {});
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(box(page)).toBeVisible({ timeout: 60_000 });
  await expect(async () => {
    await page.goto("/?sort=date:asc");
    await expect(page.getByLabel("GrandCanyon_2024-06-12.jpg", { exact: true }).first()).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 300_000, intervals: [10_000] });
  await page.waitForTimeout(20_000);
  await page.goto("/?sort=date:asc");

  await step("owner-search", page, async () => {
    await box(page).fill("trip photos 2024");
    await box(page).press("Enter");
    await page.waitForTimeout(4_000);
    return { url: page.url(), shown: await names(page) };
  });
  let link = "";
  await step("owner-share-link", page, async () => {
    await page.getByRole("button", { name: "Share", exact: true }).tap();
    const more = page.getByRole("button", { name: "Share anyway" });
    const field = page.locator('input[value*="/share?token="]');
    await expect(more.or(field)).toBeVisible({ timeout: 60_000 });
    if (await more.isVisible()) await more.tap();
    link = await field.inputValue({ timeout: 60_000 });
    return { length: link.length, dialog: await page.getByRole("dialog").innerText() };
  });
  await page.getByRole("button", { name: "Close", exact: true }).tap().catch(() => {});
  if (link)
    await visit(browser, link, "visitor-opens-link", async (theirs) => {
      await step("visitor-searches-elsewhere", theirs, async () => {
        await box(theirs).fill("burst", { timeout: 5_000 });
        await box(theirs).press("Enter");
        await theirs.waitForTimeout(4_000);
        return { shown: await names(theirs) };
      });
    });

  let photoLink = "";
  await step("owner-photo-share-sheet", page, async () => {
    const first = (await names(page))[0];
    await page.getByLabel(first, { exact: true }).first().tap();
    await page.getByRole("button", { name: "Share item" }).tap();
    await expect(page.getByRole("heading", { name: /^Share 1/ })).toBeVisible();
    return first;
  });
  await step("owner-photo-whole-view-link", page, async () => {
    await page.getByRole("button", { name: /^Share the whole view/ }).tap();
    photoLink = await page.locator('input[value*="/share?token="]').inputValue({ timeout: 60_000 });
    return await page.getByRole("dialog", { name: "Share this view" }).innerText();
  });
  if (photoLink) await visit(browser, photoLink, "visitor-opens-photo-link");
  await context.close();
});
