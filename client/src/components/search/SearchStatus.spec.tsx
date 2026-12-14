import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SearchSource, SearchSourceStatus } from "../../api";
import { FilterProvider, useFilter } from "../filter/FilterContext";
import { SearchStatusIcon } from "./SearchStatus";
import { isParseTrouble, type QueryParseStatus } from "./searchStatusRows";
import { IDLE_SEARCH_ACTIVITY, publishSearchActivity, type SearchActivity } from "./searchActivity";
import { readDefaultSearchSources } from "./searchSourcePreferences";

const fetchSearchStatusMock = vi.fn();

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    fetchSearchStatus: (...args: unknown[]) => fetchSearchStatusMock(...args),
  };
});

const ALL_READY = { semantic: "ready", text: "ready" };

const publish = (activity: Partial<SearchActivity>) =>
  act(() =>
    publishSearchActivity({
      ...IDLE_SEARCH_ACTIVITY,
      active: true,
      ...activity,
    }),
  );

let setSources: (sources: SearchSource[] | undefined) => void = () => {};
/** Surfaces the shared filter so a test can set it and read what the control set. */
const FilterProbe = () => {
  const { filter, setFilter } = useFilter();
  setSources = (searchSources) => setFilter({ searchSources });
  return <pre data-testid="filter">{JSON.stringify(filter)}</pre>;
};
const currentSources = () =>
  (JSON.parse(screen.getByTestId("filter").textContent ?? "{}") as { searchSources?: string[] })
    .searchSources;

const tree = (
  parse?: QueryParseStatus,
  ai: { aiEnabled?: boolean; onToggleAi?: () => void } = {},
) => (
  <FilterProvider>
    <SearchStatusIcon parse={parse} {...ai} />
    <FilterProbe />
  </FilterProvider>
);

const renderIcon = (
  parse?: QueryParseStatus,
  ai: { aiEnabled?: boolean; onToggleAi?: () => void } = {},
) => render(tree(parse, ai));

const icon = () => screen.getByRole("button", { name: /^Search status:/ });
const switchFor = (name: RegExp) => screen.getByRole("switch", { name });

describe("SearchStatusIcon", () => {
  beforeEach(() => {
    window.localStorage.clear();
    fetchSearchStatusMock.mockReset();
    fetchSearchStatusMock.mockResolvedValue(ALL_READY);
  });

  afterEach(() => {
    act(() => publishSearchActivity(IDLE_SEARCH_ACTIVITY));
  });

  it("is there before any search, a plain magnifier with both kinds on", () => {
    renderIcon();
    expect(icon()).toHaveAccessibleName("Search status: Search uses every kind of matching");
    expect(icon()).not.toHaveAttribute("data-partial");
    expect(icon().querySelectorAll("circle")).toHaveLength(0);
    fireEvent.click(icon());
    expect(screen.getByText("Changes here apply to every search.")).toBeInTheDocument();
    // Exactly two kinds can be switched; the AI filters are the third switch.
    expect(screen.getAllByRole("switch", { name: /matching/ })).toHaveLength(2);
  });

  it("switching a kind off before searching is remembered and shows a ring with a gap", () => {
    const { unmount } = renderIcon();
    fireEvent.click(icon());
    fireEvent.click(switchFor(/^Semantic matching for every search/));

    expect(switchFor(/^Semantic/)).toHaveAttribute("aria-checked", "false");
    expect(icon()).toHaveAttribute("data-partial");
    expect(icon()).toHaveAccessibleName(/1 of 2 kinds of matching on/);
    // The partial state: one arc per kind, one of them a gap.
    expect(icon().querySelectorAll("circle")).toHaveLength(2);
    expect(icon().querySelector('circle[data-phase="off"]')).not.toBeNull();
    expect(screen.getByText("off for every search")).toBeInTheDocument();
    // Not a filter change: no search is running.
    expect(currentSources()).toBeUndefined();
    unmount();

    expect(readDefaultSearchSources()).toEqual(["text"]);
    renderIcon();
    expect(icon()).toHaveAttribute("data-partial");
  });

  it("never switches off the last kind of matching", () => {
    renderIcon();
    fireEvent.click(icon());
    fireEvent.click(switchFor(/^Semantic/));
    expect(switchFor(/^Text/)).toBeDisabled();
    fireEvent.click(switchFor(/^Text/));
    expect(switchFor(/^Text/)).toHaveAttribute("aria-checked", "true");
  });

  it("during a search, switching one off changes that search only", () => {
    renderIcon();
    publish({ outcome: { semantic: { status: "ok", ms: 120, count: 40 } } });
    fireEvent.click(icon());

    fireEvent.click(switchFor(/^Semantic matching for this search/));

    expect(currentSources()).toEqual(["text"]);
    expect(screen.getByText("off for this search")).toBeInTheDocument();
    expect(readDefaultSearchSources()).toHaveLength(2);
    expect(icon()).toHaveAttribute("data-partial");
    // A finished, narrowed search: a ring with a gap and a tick, not the plain check.
    expect(icon().querySelector("path")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Use these for every search" }));
    expect(readDefaultSearchSources()).toEqual(["text"]);
  });

  it("shows progress per kind while searching, including a model still loading", async () => {
    fetchSearchStatusMock.mockResolvedValue({ ...ALL_READY, semantic: "cold" });
    renderIcon();
    publish({ searching: true });

    expect(icon()).toHaveAccessibleName("Search status: Searching");
    expect(icon().querySelectorAll("circle")).toHaveLength(2);

    fireEvent.mouseEnter(icon().parentElement!);
    expect(await screen.findByText("loading model…")).toBeInTheDocument();
    expect(screen.getAllByText("searching…")).toHaveLength(1);
    expect(screen.getByText(/up to 15 s/)).toBeInTheDocument();
  });

  it("reports each kind's matches and time, with the searches behind it", () => {
    const outcome: SearchSourceStatus = {
      semantic: {
        status: "ok",
        ms: 1500,
        count: 41,
        parts: {
          image: { status: "ok", ms: 120, count: 40 },
          audio: { status: "ok", ms: 1500, count: 1 },
        },
      },
      text: {
        status: "ok",
        ms: 9,
        count: 3,
        parts: {
          metadata: { status: "ok", ms: 9, count: 3 },
          caption: { status: "ok", ms: 4, count: 0 },
          transcript: { status: "ok", ms: 2, count: 0 },
          path: { status: "ok", ms: 3, count: 1 },
        },
      },
    };
    renderIcon();
    publish({ outcome });

    expect(icon()).toHaveAccessibleName("Search status: Every kind of matching answered");
    expect(icon()).not.toHaveAttribute("data-partial");
    fireEvent.click(icon());
    expect(screen.getByText("41 matches · 1.5 s")).toBeInTheDocument();
    expect(screen.getByText("3 matches · 9 ms")).toBeInTheDocument();
    expect(screen.getByText("image 40 (120 ms) · audio 1 (1.5 s)")).toBeInTheDocument();
    expect(
      screen.getByText("tags 3 (9 ms) · captions 0 (4 ms) · transcripts 0 (2 ms) · paths 1 (3 ms)"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
  });

  it("lists a kind turned off for this search as off, not as missing", () => {
    renderIcon();
    act(() => setSources(["semantic"]));
    publish({ outcome: { semantic: { status: "ok", ms: 5, count: 2 } } });
    fireEvent.focus(icon());
    expect(screen.getAllByText("off for this search")).toHaveLength(1);
    expect(icon()).toHaveAccessibleName("Search status: Done, 1 of 2 kinds of matching on");
  });

  it("says a search without a per-kind report finished, not that nothing was searched", () => {
    renderIcon();
    publish({ outcome: null });
    expect(icon()).toHaveAccessibleName("Search status: Search finished");
    fireEvent.click(icon());
    expect(screen.getAllByText("done")).toHaveLength(2);
    expect(screen.queryByText("not searched")).not.toBeInTheDocument();
  });

  it("warns about a kind partly left out, and highlights Retry once its model is ready", async () => {
    const retry = vi.fn();
    renderIcon();
    publish({
      outcome: {
        semantic: {
          status: "failed",
          reason: "loading",
          count: 3,
          parts: { image: { status: "failed", reason: "loading" }, audio: { status: "ok", count: 3 } },
        },
        text: { status: "skipped" },
      },
      retry,
    });

    expect(icon()).toHaveAccessibleName("Search status: 1 kind of matching left out");
    fireEvent.click(icon());
    expect(screen.getByText("left out: model still loading · 3 matches")).toBeInTheDocument();
    expect(screen.getByText("image left out · audio 3")).toBeInTheDocument();
    expect(screen.getAllByText("not searched").length).toBeGreaterThan(0);
    expect(await screen.findByText(/Ready now/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("says a timeout was too slow, and offers Retry without waiting on a model", () => {
    renderIcon();
    publish({
      outcome: { semantic: { status: "failed", reason: "timeout" }, text: { status: "ok" } },
      retry: () => {},
    });
    fireEvent.click(icon());
    expect(screen.getByText("left out: too slow to answer")).toBeInTheDocument();
    expect(screen.getByText("Retry to try again.")).toBeInTheDocument();
    expect(fetchSearchStatusMock).not.toHaveBeenCalled();
  });

  it("shows the AI filter step, and that it stalled", () => {
    const { rerender } = renderIcon({ state: "running" }, { aiEnabled: true });
    expect(icon()).toHaveAccessibleName("Search status: Working out filters");
    expect(icon()).toHaveAttribute("data-state", "parsing");
    fireEvent.click(icon());
    expect(screen.getByText("working out filters…")).toBeInTheDocument();

    // Slow: the label and the row say so; the sparkle turns amber.
    rerender(tree({ state: "running", slow: true }, { aiEnabled: true }));
    expect(icon()).toHaveAccessibleName("Search status: AI filters are slow to answer");
    expect(icon()).toHaveAttribute("data-parse-slow");
    expect(screen.getByText("slow to answer…")).toBeInTheDocument();

    // Fell back: a badge on the icon, the reason in the row. The popover
    // stays pinned open across the update.
    rerender(tree({ state: "fallback", ms: 3100, reason: "unavailable" }, { aiEnabled: true }));
    expect(icon()).toHaveAttribute("data-parse-trouble");
    expect(icon()).toHaveAccessibleName(/AI filters not used$/);
    expect(screen.getByText("timed out after 3.1 s, searched as typed")).toBeInTheDocument();
  });

  it("does not flag a search whose query simply had no filters in it", () => {
    renderIcon({ state: "fallback", ms: 300, reason: "no-filters" });
    expect(icon()).not.toHaveAttribute("data-parse-trouble");
    fireEvent.click(icon());
    expect(screen.getByText("no filters found, searched as typed")).toBeInTheDocument();
  });

  it("holds the AI filter switch", () => {
    const onToggleAi = vi.fn();
    const { rerender } = renderIcon(undefined, { aiEnabled: true, onToggleAi });
    fireEvent.click(icon());
    const aiSwitch = switchFor(/^AI filters/);
    expect(aiSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(aiSwitch);
    expect(onToggleAi).toHaveBeenCalledTimes(1);

    rerender(tree(undefined, { aiEnabled: false, onToggleAi }));
    expect(switchFor(/^AI filters/)).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("off")).toBeInTheDocument();
  });

  it("opens on hover, and a tap pins it until a second tap or Escape", () => {
    renderIcon();
    publish({ outcome: { semantic: { status: "ok" } } });
    const wrapper = icon().parentElement!;

    fireEvent.mouseEnter(wrapper);
    expect(screen.getByRole("status")).toBeInTheDocument();
    fireEvent.mouseLeave(wrapper);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    fireEvent.click(icon());
    fireEvent.mouseLeave(wrapper);
    expect(screen.getByRole("status")).toBeInTheDocument();
    fireEvent.keyDown(icon(), { key: "Escape" });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("isParseTrouble", () => {
  it.each<[QueryParseStatus, boolean]>([
    [{ state: "idle" }, false],
    [{ state: "running" }, false],
    [{ state: "running", slow: true }, true],
    [{ state: "done", ms: 400, filters: 2 }, false],
    [{ state: "fallback", ms: 4000, reason: "timeout" }, true],
    [{ state: "fallback", ms: 3000, reason: "unavailable" }, true],
    [{ state: "fallback", ms: 10, reason: "network" }, true],
    [{ state: "fallback", ms: 0, reason: "skipped" }, true],
    [{ state: "fallback", ms: 0, reason: "cancelled" }, true],
    [{ state: "fallback", ms: 200, reason: "no-filters" }, false],
    [{ state: "fallback", ms: 5, reason: "disabled" }, false],
  ])("%j → %s", (parse, expected) => {
    expect(isParseTrouble(parse)).toBe(expected);
  });
});

describe("default kinds of matching from before the merge", () => {
  beforeEach(() => window.localStorage.clear());

  it.each<[string[], SearchSource[]]>([
    [["audio"], ["semantic", "text"]],
    [["image", "audio"], ["text"]],
    [["transcript", "caption", "metadata"], ["semantic"]],
    [["transcript"], ["semantic", "text"]],
    [["text"], ["semantic"]],
  ])("off %j reads as on %j, and is rewritten", (off, on) => {
    window.localStorage.setItem("photrix_search_sources_off", JSON.stringify(off));
    expect(readDefaultSearchSources()).toEqual(on);
    const stored = JSON.parse(window.localStorage.getItem("photrix_search_sources_off") ?? "[]") as string[];
    expect(stored.every((value) => value === "semantic" || value === "text")).toBe(true);
  });
});
