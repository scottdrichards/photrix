import { expect, test, type Page } from "@playwright/test";

// Sharing a search from a phone: whoever opens the link lands on the same
// search, filters and order. The test server runs without sign-in, so making the
// link is mocked here; what the server lets a link open, and where it sends a
// visitor, is covered by server/src/shareSelection.spec.ts.

test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

const interpreted = {
  interpreted: true,
  query: "canyon photos",
  filter: { mediaTypeFilter: "photo", semanticQuery: "canyon" },
  chips: [
    { field: "mediaTypeFilter", label: "Photos only", sourceText: "photos" },
    { field: "semanticQuery", label: "“canyon”" },
  ],
  ignored: [],
};

const searchBox = (page: Page) =>
  page.getByRole("searchbox", { name: "Search your photos" });
const chips = (page: Page) =>
  page.getByRole("group", { name: "AI-interpreted search filters" });

test("a shared search opens on the same search", async ({ page, browser }) => {
  // Searches stay on plain SQL here, so no ML worker is needed.
  await page.addInitScript(() => {
    window.localStorage.setItem("photrix_search_sources_off", JSON.stringify(["semantic"]));
  });
  await page.route("**/api/search/interpret", (route) => route.fulfill({ json: interpreted }));
  const minted: { view?: string; semanticQuery?: string }[] = [];
  await page.route("**/api/auth/share-token*", async (route) => {
    if (route.request().url().includes("dryRun=1")) return route.fulfill({ json: { count: 1 } });
    minted.push(route.request().postDataJSON() as { view?: string });
    return route.fulfill({ json: { token: "tok" } });
  });

  await page.goto("/?sort=date:asc");
  await searchBox(page).fill("canyon photos");
  await searchBox(page).press("Enter");
  await expect(chips(page)).toContainText("Photos only");
  await page.getByRole("button", { name: "Share", exact: true }).tap();
  await expect(page.getByRole("dialog", { name: "Share this view" })).toContainText(
    "your search “canyon photos”",
  );

  expect(minted).toHaveLength(1);
  expect(minted[0].semanticQuery).toBe("canyon");
  const view = minted[0].view ?? "";

  // Another person's browser, with none of this one's settings.
  const visitor = await browser.newContext();
  const theirs = await visitor.newPage();
  const search = theirs.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/search",
  );
  await theirs.goto(`${view}&token=tok`);
  const asked = new URL((await search).url()).searchParams;
  expect(asked.get("q")).toBe("canyon");
  expect(asked.get("sources")).toBe("text");
  expect(asked.get("sort")).toBe("date:asc");
  await expect(searchBox(theirs)).toHaveValue("canyon photos");
  await expect(chips(theirs)).toContainText("Photos only");
  await visitor.close();
});
