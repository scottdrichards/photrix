import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShareButton } from "./ShareButton";
import { parseAppUrlState } from "./filterUrlState";
import { FilterProvider } from "./components/filter/FilterContext";
import { SelectionProvider } from "./components/selection/SelectionContext";

type Posted = { url: string; body: Record<string, unknown> };

/** Answers the size check and the mint, and records what was asked. */
const serve = ({ count = 3, mints = true }: { count?: number; mints?: boolean } = {}) => {
  const posted: Posted[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { body?: string }) => {
      posted.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      const sizing = url.includes("dryRun=1");
      return Promise.resolve({
        ok: sizing || mints,
        json: () => Promise.resolve(sizing ? { count } : { token: "tok" }),
      });
    }),
  );
  return { minted: () => posted.filter(({ url }) => url === "/api/auth/share-token") };
};

const openAt = (url: string) => {
  window.history.replaceState(null, "", url);
  return render(
    <FilterProvider>
      <SelectionProvider>
        <ShareButton tab={parseAppUrlState(window.location)} />
      </SelectionProvider>
    </FilterProvider>,
  );
};
const pressShare = () => fireEvent.click(screen.getByRole("button", { name: "Share" }));

describe("sharing the current view", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("carries the search, filters, folder and order the owner is looking at", async () => {
    const server = serve();
    openAt("/2024/trip?q=beach&sources=text&sort=rating:desc&rating=min4&faces=person-3");
    pressShare();

    expect(await screen.findByRole("dialog", { name: "Share this view" })).toHaveTextContent(
      "your search “beach”",
    );
    expect(screen.getByRole("textbox")).toHaveValue(
      `${window.location.origin}/share?token=tok`,
    );
    const [{ body }] = server.minted();
    expect(body.semanticQuery).toBe("beach");
    const view = new URL(String(body.view), "http://photos.example");
    expect(view.pathname).toBe("/2024/trip");
    expect(Object.fromEntries(view.searchParams)).toEqual({
      q: "beach",
      sources: "text",
      sort: "rating:desc",
      rating: "min4",
      faces: "person-3",
    });
  });

  it("carries the search as typed when AI turned part of it into filters", async () => {
    const server = serve();
    const chips = JSON.stringify([{ field: "dateRange", label: "2025", sourceText: "2025" }]);
    openAt(
      `/?q=beach&dates=1..2&asked=${encodeURIComponent("beach 2025")}&chips=${encodeURIComponent(chips)}`,
    );
    pressShare();

    expect(await screen.findByRole("dialog")).toHaveTextContent("“beach 2025”");
    const view = new URL(String(server.minted()[0].body.view), "http://photos.example");
    expect(view.searchParams.get("asked")).toBe("beach 2025");
    expect(view.searchParams.get("chips")).toBe(chips);
  });

  it("shares whole folders when the view shows them", async () => {
    const server = serve();
    openAt("/?rating=min4&expand=1");
    pressShare();
    await screen.findByRole("dialog");
    expect(server.minted()[0].body).toMatchObject({ expandToFolder: true, view: "/?expand=1&rating=min4" });
  });

  it("shares the open person's page with only their photos, not the library", async () => {
    const server = serve();
    openAt("/?view=people&cluster=person-7");
    pressShare();
    await screen.findByRole("dialog", { name: "Share this view" });
    expect(server.minted()[0].body).toMatchObject({
      filter: { faceCluster: [7] },
      view: "/?view=people&cluster=person-7",
    });
  });

  it("still asks before sharing the whole library, and says when the link failed", async () => {
    const server = serve({ count: 5_000, mints: false });
    openAt("/");
    pressShare();

    const warning = await screen.findByRole("alertdialog");
    expect(warning).toHaveTextContent("your whole library (5,000 items)");
    expect(server.minted()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Share anyway" }));
    await waitFor(() => expect(warning).toHaveTextContent("Couldn't create the link"));
    expect(server.minted()[0].body).toMatchObject({ wholeLibrary: true, view: "/" });
  });
});
