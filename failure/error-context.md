# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: shots.spec.ts >> share a search
- Location: ux-shots/shots.spec.ts:47:1

# Error details

```
TimeoutError: locator.click: Timeout 15000ms exceeded.
Call log:
  - waiting for getByRole('button', { name: 'Sign in', exact: true })
    - locator resolved to <button disabled type="submit" class="_button_e06w3_74">Sign in</button>
  - attempting click action
    2 × waiting for element to be visible, enabled and stable
      - element is not enabled
    - retrying click action
    - waiting 20ms
    2 × waiting for element to be visible, enabled and stable
      - element is not enabled
    - retrying click action
      - waiting 100ms
    29 × waiting for element to be visible, enabled and stable
       - element is not enabled
     - retrying click action
       - waiting 500ms

```

# Page snapshot

```yaml
- generic [ref=e1]:
  - generic:
    - switch "Theme" [ref=e3] [cursor=pointer]
    - generic [ref=e12]:
      - heading "Photrix" [level=2] [ref=e13]:
        - generic [ref=e14]:
          - generic [ref=e15]: Photrix
          - generic [ref=e19]:
            - text: hotrix
            - generic: hotrix
      - paragraph [ref=e20]: Sign in to continue
      - generic [ref=e21]:
        - textbox "Username" [ref=e22]
        - textbox "Password" [active] [ref=e23]: throwaway-shots
        - button "Sign in" [disabled] [ref=e24]
      - button "Sign in with passkey" [ref=e25] [cursor=pointer]
```

# Test source

```ts
  1   | import { mkdir, writeFile } from "node:fs/promises";
  2   | import { expect, test, type Browser, type Page } from "@playwright/test";
  3   | 
  4   | // Throwaway (ux-tour branches only): sharing a search from a phone, end to end.
  5   | const OUT = "ux-shots-out";
  6   | const PASSWORD = "throwaway-shots";
  7   | const report: Record<string, unknown> = {};
  8   | const save = () => writeFile(`${OUT}/report.json`, JSON.stringify(report, null, 2));
  9   | const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
  10  | 
  11  | const step = async (name: string, page: Page, run: () => Promise<unknown>) => {
  12  |   try {
  13  |     report[name] = (await run()) ?? "ok";
  14  |   } catch (error) {
  15  |     report[name] = `FAILED ${String(error).slice(0, 600)}`;
  16  |   }
  17  |   await page.waitForTimeout(1_200);
  18  |   await page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
  19  |   await save();
  20  | };
  21  | 
  22  | const box = (page: Page) => page.getByRole("searchbox", { name: "Search your photos" });
  23  | const names = (page: Page) =>
  24  |   page.evaluate(() =>
  25  |     [...document.querySelectorAll("[aria-label]")]
  26  |       .map((el) => el.getAttribute("aria-label") ?? "")
  27  |       .filter((label) => /\.(jpe?g|png|heic|mov|mp4|webp)$/i.test(label)),
  28  |   );
  29  | 
  30  | const visit = async (browser: Browser, url: string, label: string, also?: (page: Page) => Promise<void>) => {
  31  |   const context = await browser.newContext(phone);
  32  |   const page = await context.newPage();
  33  |   await step(label, page, async () => {
  34  |     await page.goto(url);
  35  |     await page.waitForURL((u) => !u.pathname.startsWith("/share"), { timeout: 60_000 });
  36  |     await page.waitForTimeout(5_000);
  37  |     return {
  38  |       url: page.url().replace(/token=[^&]+/, "token=…"),
  39  |       box: (await box(page).count()) ? await box(page).inputValue() : null,
  40  |       shown: await names(page),
  41  |     };
  42  |   });
  43  |   await also?.(page);
  44  |   await context.close();
  45  | };
  46  | 
  47  | test("share a search", async ({ browser }) => {
  48  |   await mkdir(OUT, { recursive: true });
  49  |   const context = await browser.newContext({ ...phone, permissions: ["clipboard-read", "clipboard-write"] });
  50  |   const page = await context.newPage();
  51  |   await page.addInitScript(() => {
  52  |     localStorage.setItem("photrix_search_sources_off", JSON.stringify(["semantic"]));
  53  |   });
  54  |   await page.route("**/api/search/interpret", (route) =>
  55  |     route.fulfill({
  56  |       json: {
  57  |         interpreted: true,
  58  |         query: "trip photos 2024",
  59  |         filter: {
  60  |           mediaTypeFilter: "photo",
  61  |           dateRange: { start: Date.UTC(2024, 0, 1), end: Date.UTC(2025, 0, 1) - 1 },
  62  |           semanticQuery: "trip",
  63  |         },
  64  |         chips: [
  65  |           { field: "mediaTypeFilter", label: "Photos only", sourceText: "photos" },
  66  |           { field: "dateRange", label: "2024", sourceText: "2024" },
  67  |           { field: "semanticQuery", label: "“trip”" },
  68  |         ],
  69  |         ignored: [],
  70  |       },
  71  |     }),
  72  |   );
  73  |   await page.goto("/");
  74  |   await page.getByLabel(/username/i).fill("admin").catch(() => {});
  75  |   await page.locator('input[type="password"]').fill(PASSWORD);
> 76  |   await page.getByRole("button", { name: "Sign in", exact: true }).click();
      |                                                                    ^ TimeoutError: locator.click: Timeout 15000ms exceeded.
  77  |   await expect(box(page)).toBeVisible({ timeout: 60_000 });
  78  |   await expect(async () => {
  79  |     await page.goto("/?sort=date:asc");
  80  |     await expect(page.getByLabel("GrandCanyon_2024-06-12.jpg", { exact: true }).first()).toBeVisible({ timeout: 5_000 });
  81  |   }).toPass({ timeout: 300_000, intervals: [10_000] });
  82  |   await page.waitForTimeout(20_000);
  83  |   await page.goto("/?sort=date:asc");
  84  | 
  85  |   await step("owner-search", page, async () => {
  86  |     await box(page).fill("trip photos 2024");
  87  |     await box(page).press("Enter");
  88  |     await page.waitForTimeout(4_000);
  89  |     return { url: page.url(), shown: await names(page) };
  90  |   });
  91  |   let link = "";
  92  |   await step("owner-share-link", page, async () => {
  93  |     await page.getByRole("button", { name: "Share", exact: true }).tap();
  94  |     const more = page.getByRole("button", { name: "Share anyway" });
  95  |     const field = page.locator('input[value*="/share?token="]');
  96  |     await expect(more.or(field)).toBeVisible({ timeout: 60_000 });
  97  |     if (await more.isVisible()) await more.tap();
  98  |     link = await field.inputValue({ timeout: 60_000 });
  99  |     return { length: link.length, dialog: await page.getByRole("dialog").innerText() };
  100 |   });
  101 |   await page.getByRole("button", { name: "Close", exact: true }).tap().catch(() => {});
  102 |   if (link)
  103 |     await visit(browser, link, "visitor-opens-link", async (theirs) => {
  104 |       await step("visitor-searches-elsewhere", theirs, async () => {
  105 |         await box(theirs).fill("burst", { timeout: 5_000 });
  106 |         await box(theirs).press("Enter");
  107 |         await theirs.waitForTimeout(4_000);
  108 |         return { shown: await names(theirs) };
  109 |       });
  110 |     });
  111 | 
  112 |   let photoLink = "";
  113 |   await step("owner-photo-share-sheet", page, async () => {
  114 |     const first = (await names(page))[0];
  115 |     await page.getByLabel(first, { exact: true }).first().tap();
  116 |     await page.getByRole("button", { name: "Share item" }).tap();
  117 |     await expect(page.getByRole("heading", { name: /^Share 1/ })).toBeVisible();
  118 |     return first;
  119 |   });
  120 |   await step("owner-photo-whole-view-link", page, async () => {
  121 |     await page.getByRole("button", { name: /^Share the whole view/ }).tap();
  122 |     photoLink = await page.locator('input[value*="/share?token="]').inputValue({ timeout: 60_000 });
  123 |     return await page.getByRole("dialog", { name: "Share this view" }).innerText();
  124 |   });
  125 |   if (photoLink) await visit(browser, photoLink, "visitor-opens-photo-link");
  126 |   await context.close();
  127 | });
  128 | 
```