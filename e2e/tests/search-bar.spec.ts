import {
  devices,
  expect,
  test,
  type Page,
  type Request,
  type Route,
} from "@playwright/test";

// The search bar: one status control before the input and only a clear X
// after it (while there is text), the AI filter chips and the text still searched below it, and a visible
// notice when the AI filter step stalls. The model step is mocked: these are
// about what the user sees, not about the model.

const INTERPRET = "**/api/search/interpret";

/** Searches stay on plain SQL here, so no ML worker is needed. */
const textOnly = async (page: Page) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "photrix_search_sources_off",
      JSON.stringify(["semantic"]),
    );
  });
};

const searchBox = (page: Page) =>
  page.getByRole("searchbox", { name: "Search your photos" });
const statusButton = (page: Page) =>
  page.getByRole("button", { name: /^Search status:/ });

const typeAndSearch = async (page: Page, text: string) => {
  await searchBox(page).fill(text);
  await searchBox(page).press("Enter");
};

/** Resolves with the `q` of the next /api/search request. */
const nextSearch = (page: Page) =>
  page
    .waitForRequest((request) => new URL(request.url()).pathname === "/api/search")
    .then((request) => new URL(request.url()).searchParams.get("q"));

const fulfillJson = (route: Route, body: unknown) =>
  route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

/**
 * A model that answers only when the test says so. Holding the answer, rather
 * than delaying it by a fixed time, keeps these tests about the order of
 * events and not about how fast the machine running them is.
 */
const heldInterpret = async (page: Page, body: unknown) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(INTERPRET, async (route) => {
    await released;
    // The page may be gone by then.
    await fulfillJson(route, body).catch(() => {});
  });
  return release;
};

/**
 * Resolves once the interpret request has ended either way: answered, or
 * given up by the client (it stops waiting after 12 s). Listen before the
 * request is made, so an early end is not missed.
 */
const interpretEnded = (page: Page) =>
  new Promise<void>((resolve) => {
    const ended = (request: Request) => {
      if (new URL(request.url()).pathname === "/api/search/interpret") resolve();
    };
    page.on("requestfinished", ended);
    page.on("requestfailed", ended);
  });

const interpreted = {
  interpreted: true,
  query: "Scott 2019 gingerbread",
  filter: {
    mediaTypeFilter: "photo",
    dateRange: { start: Date.UTC(2019, 0, 1), end: Date.UTC(2020, 0, 1) - 1 },
    semanticQuery: "gingerbread",
  },
  chips: [
    { field: "mediaTypeFilter", label: "Photos only" },
    { field: "dateRange", label: "2019", sourceText: "2019" },
    { field: "semanticQuery", label: "“gingerbread”" },
  ],
  ignored: [],
};

/**
 * A device's viewport, touch and user agent, minus its browser: the suite
 * runs on chromium, so the phone is an emulated iPhone on chromium.
 */
const emulate = (name: keyof typeof devices) => {
  const { defaultBrowserType: _browser, ...options } = devices[name];
  return options;
};

for (const [name, device] of [
  ["desktop", emulate("Desktop Chrome")],
  ["phone", emulate("iPhone 13")],
] as const) {
  test.describe(`search bar (${name})`, () => {
    test.use(device);

    test("is clean: the status control, the input, and nothing after it", async ({
      page,
    }) => {
      await page.goto("/");
      const form = page.getByRole("search");
      await expect(searchBox(page)).toBeVisible();
      await expect(form.getByRole("button")).toHaveCount(1);
      await expect(form.getByRole("button")).toHaveAccessibleName(/^Search status:/);

      const control = await statusButton(page).boundingBox();
      const input = await searchBox(page).boundingBox();
      expect(control && input && control.x + control.width <= input.x + 1).toBe(true);
      await page.screenshot({ path: `test-results/search-bar-${name}-idle.png` });
    });

    test("a clear X sits inside the box while it has text, and clears the search", async ({
      page,
    }) => {
      await textOnly(page);
      await page.route(INTERPRET, (route) => fulfillJson(route, interpreted));
      await page.goto("/");
      const clear = page.getByRole("button", { name: "Clear search" });
      await expect(clear).toHaveCount(0);

      await searchBox(page).fill("Scott 2019 gingerbread");
      await expect(clear).toBeVisible();
      const bar = await page.getByRole("search").boundingBox();
      const x = await clear.boundingBox();
      expect(bar && x && x.x >= bar.x && x.x + x.width <= bar.x + bar.width).toBe(true);
      // Comfortable to hit with a finger.
      expect(x && x.width >= 24 && x.height >= 24).toBe(true);

      const searched = nextSearch(page);
      await searchBox(page).press("Enter");
      expect(await searched).toBe("gingerbread");
      const chips = page.getByRole("group", { name: "AI-interpreted search filters" });
      await expect(chips).toBeVisible();
      await page.screenshot({ path: `test-results/search-bar-${name}-clear-x.png` });

      if (name === "phone") await clear.tap();
      else await clear.click();
      await expect(searchBox(page)).toHaveValue("");
      await expect(chips).toHaveCount(0);
      await expect(clear).toHaveCount(0);
      await expect(searchBox(page)).toBeFocused();
    });

    test("says when the model was not on the GPU and searches as typed", async ({
      page,
    }) => {
      await textOnly(page);
      await page.route(INTERPRET, (route) =>
        fulfillJson(route, { interpreted: false, reason: "not-on-gpu" }),
      );
      await page.goto("/");
      const searched = nextSearch(page);
      await typeAndSearch(page, "Scott 2019 gingerbread");
      expect(await searched).toBe("Scott 2019 gingerbread");
      await expect(
        page.getByText(/AI filters not used \(model not on GPU\)/),
      ).toBeVisible();
      await expect(statusButton(page)).toHaveAttribute("data-parse-trouble", "true");
      await page.screenshot({ path: `test-results/search-bar-${name}-not-on-gpu.png` });
    });

    test("warms the model when the box is used, without waiting on it", async ({
      page,
    }) => {
      let warms = 0;
      await page.route("**/api/search/warm", async (route) => {
        warms += 1;
        await fulfillJson(route, { state: "loading" });
      });
      await page.goto("/");
      await searchBox(page).click();
      await searchBox(page).pressSequentially("sun");
      await expect.poll(() => warms).toBe(1);
      await page.waitForTimeout(600);
      expect(warms).toBe(1);
    });

    test("the dropdown switches the kinds of matching and the AI filters", async ({
      page,
    }) => {
      await page.goto("/");
      await statusButton(page).click();
      const semantic = page.getByRole("switch", { name: /^Semantic matching/ });
      const text = page.getByRole("switch", { name: /^Text matching/ });
      const ai = page.getByRole("switch", { name: /^AI filters/ });
      await expect(semantic).toHaveAttribute("aria-checked", "true");
      await expect(text).toHaveAttribute("aria-checked", "true");
      await expect(ai).toHaveAttribute("aria-checked", "true");
      await page.screenshot({ path: `test-results/search-bar-${name}-dropdown.png` });

      await semantic.click();
      await expect(semantic).toHaveAttribute("aria-checked", "false");
      // Partial: the icon is a ring with a gap rather than the magnifier.
      await expect(statusButton(page)).toHaveAttribute("data-partial", "true");
      await expect(statusButton(page).locator('circle[data-phase="off"]')).toHaveCount(1);
      await expect(text).toBeDisabled();

      await ai.click();
      await expect(ai).toHaveAttribute("aria-checked", "false");
      expect(
        await page.evaluate(() => ({
          off: window.localStorage.getItem("photrix_search_sources_off"),
          ai: window.localStorage.getItem("photrix_ai_search_enabled"),
        })),
      ).toEqual({ off: JSON.stringify(["semantic"]), ai: "false" });
    });

    test("shows the AI chips below the bar with the remaining text quoted", async ({
      page,
    }) => {
      await textOnly(page);
      await page.route(INTERPRET, (route) => fulfillJson(route, interpreted));
      await page.goto("/");

      const searched = nextSearch(page);
      await typeAndSearch(page, "Scott 2019 gingerbread");
      expect(await searched).toBe("gingerbread");

      const chips = page.getByRole("group", { name: "AI-interpreted search filters" });
      await expect(chips).toBeVisible();
      const remaining = page.getByTestId("search-remaining-text");
      await expect(remaining).toHaveText("searching “gingerbread”");
      const bar = await page.getByRole("search").boundingBox();
      const below = await chips.boundingBox();
      expect(bar && below && below.y >= bar.y + bar.height).toBe(true);
      await page.screenshot({ path: `test-results/search-bar-${name}-chips.png` });

      // A chip's X gives its words back to the text search and searches again.
      const researched = nextSearch(page);
      await chips.getByRole("button", { name: "Remove filter 2019" }).click();
      expect(await researched).toBe("gingerbread 2019");
      await expect(remaining).toHaveText("searching “gingerbread 2019”");
      await expect(chips.getByRole("button", { name: /^Remove filter/ })).toHaveCount(1);
    });

    test("says when the AI filters are slow, then times out to a plain search", async ({
      page,
    }) => {
      await textOnly(page);
      // A model that does not answer until the test is over.
      const release = await heldInterpret(page, interpreted);
      await page.goto("/");

      const searched = nextSearch(page);
      await typeAndSearch(page, "Scott 2019 gingerbread");

      await expect(page.getByText("AI filters are slow to answer…")).toBeVisible();
      await expect(statusButton(page)).toHaveAttribute("data-parse-slow", "true");
      await page.screenshot({ path: `test-results/search-bar-${name}-slow.png` });

      // The search goes out although the model never answered: the client gave up.
      expect(await searched).toBe("Scott 2019 gingerbread");
      await expect(
        page.getByText(/AI filters not used \(no answer in 12\.0 s\)/),
      ).toBeVisible();
      await expect(statusButton(page)).toHaveAttribute("data-parse-trouble", "true");
      await page.screenshot({ path: `test-results/search-bar-${name}-timed-out.png` });

      // The next search does not wait on a model that just failed.
      const again = nextSearch(page);
      await typeAndSearch(page, "beach");
      expect(await again).toBe("beach");
      // "skipped" is the reason only when the search did not wait for the model.
      await expect(
        page.getByText(/AI filters not used \(skipped, the model failed a moment ago\)/),
      ).toBeVisible();
      release();
    });

    test("a failing model falls back at once and says so; skipping a slow one works", async ({
      page,
    }) => {
      await textOnly(page);
      await page.route(INTERPRET, (route) =>
        fulfillJson(route, { interpreted: false, reason: "unavailable" }),
      );
      await page.goto("/");
      const searched = nextSearch(page);
      await typeAndSearch(page, "sunset");
      expect(await searched).toBe("sunset");
      await expect(
        page.getByText(/AI filters not used \(model unavailable\)/),
      ).toBeVisible();
      await page.getByRole("button", { name: "Dismiss" }).click();
      await expect(page.getByText(/AI filters not used/)).toHaveCount(0);
    });

    test("can search as typed instead of waiting on a slow model", async ({ page }) => {
      await textOnly(page);
      const release = await heldInterpret(page, interpreted);
      await page.goto("/");
      const ended = interpretEnded(page);
      await typeAndSearch(page, "Scott 2019 gingerbread");
      const searched = nextSearch(page);
      await page.getByRole("button", { name: "Search as typed" }).click();
      expect(await searched).toBe("Scott 2019 gingerbread");
      await expect(page.getByText(/you skipped a slow answer/)).toBeVisible();
      // The late answer arrives and is ignored. The page reads the answer and
      // renders on the frames after it arrives, so wait two frames before
      // checking that no filters appeared.
      release();
      await ended;
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(
        page.getByRole("group", { name: "AI-interpreted search filters" }),
      ).toHaveCount(0);
    });
  });
}
