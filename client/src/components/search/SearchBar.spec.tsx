import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import type { SearchInterpretation } from "@photrix/filter-contract";
import { SearchBar } from "./SearchBar";
import { FilterProvider, useFilter } from "../filter/FilterContext";

const interpretSearchQuery = vi.hoisted(() => vi.fn());
const warmSearchModel = vi.hoisted(() => vi.fn());
vi.mock("../../api/naturalLanguageSearch", async () => ({
  ...(await vi.importActual<typeof import("../../api/naturalLanguageSearch")>(
    "../../api/naturalLanguageSearch",
  )),
  interpretSearchQuery,
  warmSearchModel,
}));

/** Surfaces the shared filter state so assertions can read what the bar set. */
const FilterProbe = () => {
  const { filter } = useFilter();
  return <pre data-testid="filter">{JSON.stringify(filter)}</pre>;
};

const currentFilter = (): Record<string, unknown> =>
  JSON.parse(screen.getByTestId("filter").textContent ?? "{}") as Record<string, unknown>;

const renderSearchBar = () =>
  render(
    <FilterProvider>
      <SearchBar />
      <FilterProbe />
    </FilterProvider>,
  );

const submit = (query: string) => {
  const input = screen.getByLabelText("Search your photos", { selector: "input" });
  fireEvent.change(input, { target: { value: query } });
  fireEvent.submit(input.closest("form")!);
};

/** The AI filter switch lives in the status control's popover now. */
const toggleAi = () => {
  const status = screen.getByRole("button", { name: /^Search status:/ });
  if (status.getAttribute("aria-expanded") !== "true") fireEvent.click(status);
  fireEvent.click(screen.getByRole("switch", { name: /^AI filters/ }));
};

const remainingText = () => screen.getByTestId("search-remaining-text");

const interpretation: SearchInterpretation = {
  interpreted: true,
  query: "photos of Sarah at the beach last summer",
  filter: {
    faceClusterFilter: ["person-12"],
    mediaTypeFilter: "photo",
    dateRange: { start: Date.UTC(2025, 5, 1), end: Date.UTC(2025, 8, 1) - 1 },
    semanticQuery: "at the beach",
  },
  chips: [
    { field: "faceClusterFilter", label: "Sarah", value: "person-12" },
    { field: "mediaTypeFilter", label: "Photos only" },
    { field: "dateRange", label: "Summer 2025" },
    { field: "semanticQuery", label: "“at the beach”" },
  ],
  ignored: [],
};

describe("SearchBar on a page opened from a URL", () => {
  const chips = [{ field: "faceClusterFilter", label: "Sarah", value: "person-12", sourceText: "sarah" }];

  afterEach(() => window.history.replaceState(null, "", "/"));

  it("shows the search as it was typed, and undoes only what it set", () => {
    window.history.replaceState(
      null,
      "",
      `/?q=beach&rating=min4&faces=person-12&asked=sarah+beach&chips=${encodeURIComponent(JSON.stringify(chips))}`,
    );
    renderSearchBar();

    expect(screen.getByLabelText("Search your photos", { selector: "input" })).toHaveValue("sarah beach");
    expect(screen.getByRole("group", { name: "AI-interpreted search filters" })).toHaveTextContent("Sarah");

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(currentFilter().semanticQuery).toBeUndefined();
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(currentFilter().ratingFilter).toEqual({ rating: 4, atLeast: true });
  });
});

describe("SearchBar natural-language interpretation", () => {
  beforeEach(() => {
    interpretSearchQuery.mockReset();
    window.localStorage.clear();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it("holds the filter until the model has answered, then applies only that (feedback #196)", async () => {
    let answer!: (value: SearchInterpretation) => void;
    interpretSearchQuery.mockReturnValue(
      new Promise<SearchInterpretation>((resolve) => {
        answer = resolve;
      }),
    );
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");

    // No text search in the meantime: the grid must not change twice.
    expect(currentFilter().semanticQuery).toBeUndefined();
    expect(screen.getByRole("search")).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      answer(interpretation);
    });

    expect(currentFilter().semanticQuery).toBe("at the beach");
    expect(currentFilter().faceClusterFilter).toEqual(["person-12"]);
    expect(screen.getByRole("search")).toHaveAttribute("aria-busy", "false");
  });

  it("clearing while the model is still working cancels the pending answer", async () => {
    let answer!: (value: SearchInterpretation) => void;
    interpretSearchQuery.mockReturnValue(
      new Promise<SearchInterpretation>((resolve) => {
        answer = resolve;
      }),
    );
    renderSearchBar();
    submit("photos of Sarah at the beach last summer");

    fireEvent.change(screen.getByLabelText("Search your photos", { selector: "input" }), {
      target: { value: "" },
    });
    submit("");
    await act(async () => {
      answer(interpretation);
    });

    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(screen.getByRole("search")).toHaveAttribute("aria-busy", "false");
  });

  it("leaves the plain search untouched when Ollama is unavailable", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: false,
      reason: "unavailable",
    });
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");

    expect(interpretSearchQuery).toHaveBeenCalled();
    // The filter is set when the model's answer resolves, a render after the call.
    await waitFor(() =>
      expect(currentFilter().semanticQuery).toBe("photos of Sarah at the beach last summer"),
    );
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
    expect(currentFilter().faceClusterFilter).toBeUndefined();
  });

  it("applies derived filters and shows them as removable chips", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");

    await screen.findByText("AI search");
    const filter = currentFilter();
    expect(filter.faceClusterFilter).toEqual(["person-12"]);
    expect(filter.mediaTypeFilter).toBe("photo");
    expect(filter.dateRange).toEqual({
      start: Date.UTC(2025, 5, 1),
      end: Date.UTC(2025, 8, 1) - 1,
    });
    // Only the leftover description reaches CLIP.
    expect(filter.semanticQuery).toBe("at the beach");
    expect(screen.getByText("Sarah")).toBeInTheDocument();
    expect(screen.getByText("Summer 2025")).toBeInTheDocument();
  });

  it("minimizes the AI search panel to a pill and remembers it (feedback #182)", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByRole("button", { name: "Minimize AI search filters" }));
    expect(screen.queryByText("Sarah")).not.toBeInTheDocument();
    // The derived filters stay applied; only the chips are tucked away.
    expect(currentFilter().faceClusterFilter).toEqual(["person-12"]);
    expect(localStorage.getItem("photrix_ai_search_minimized")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: /Show AI search filters/ }));
    expect(screen.getByText("Sarah")).toBeInTheDocument();
    expect(localStorage.getItem("photrix_ai_search_minimized")).toBe("0");
  });

  it("clears the semantic query when nothing visual is left over", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "videos from the Trips folder",
      filter: { path: "Trips/", includeSubfolders: true, mediaTypeFilter: "video" },
      chips: [
        { field: "path", label: "Folder: Trips" },
        { field: "mediaTypeFilter", label: "Videos only" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderSearchBar();

    submit("videos from the Trips folder");

    await screen.findByText("AI search");
    const filter = currentFilter();
    expect(filter.path).toBe("Trips/");
    expect(filter.semanticQuery).toBeUndefined();
  });

  it("names filters it could not ground in the library", async () => {
    interpretSearchQuery.mockResolvedValue({
      ...interpretation,
      ignored: ["Gandalf"],
    } satisfies SearchInterpretation);
    renderSearchBar();

    submit("photos of Sarah and Gandalf");

    await screen.findByText(/ignored: Gandalf/);
  });

  it("removes a single derived filter without disturbing the others", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByLabelText("Remove filter Sarah"));

    const filter = currentFilter();
    expect(filter.faceClusterFilter).toBeUndefined();
    // The name goes back into the free-text search (feedback #184).
    expect(filter.semanticQuery).toBe("at the beach Sarah");
    expect(filter.mediaTypeFilter).toBe("photo");
    expect(filter.dateRange).toBeDefined();
    expect(screen.queryByLabelText("Remove filter Sarah")).not.toBeInTheDocument();
    expect(screen.getByText("Summer 2025")).toBeInTheDocument();
  });

  it("undoes the whole interpretation back to a plain search", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    const filter = currentFilter();
    expect(filter.semanticQuery).toBe("photos of Sarah at the beach last summer");
    expect(filter.faceClusterFilter).toBeUndefined();
    // Restored to the pre-search value, not blanked.
    expect(filter.mediaTypeFilter).toBe("all");
    expect(filter.dateRange).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("clearing the search also drops the derived filters", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    // No clear button: emptying the box clears the search.
    fireEvent.change(screen.getByLabelText("Search your photos", { selector: "input" }), {
      target: { value: "" },
    });

    const filter = currentFilter();
    expect(filter.semanticQuery).toBeUndefined();
    expect(filter.faceClusterFilter).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("ignores an interpretation that arrives after the query moved on", async () => {
    let resolveFirst: (value: SearchInterpretation) => void = () => {};
    interpretSearchQuery
      .mockReturnValueOnce(
        new Promise<SearchInterpretation>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({ interpreted: false, reason: "no-filters" });
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    submit("sunset over water");

    resolveFirst(interpretation);
    expect(interpretSearchQuery).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("sunset over water"));
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("does not call the model for an empty submit", () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "empty-query" });
    renderSearchBar();

    submit("   ");

    expect(interpretSearchQuery).not.toHaveBeenCalled();
    expect(currentFilter().semanticQuery).toBeUndefined();
  });

  it("skips the model entirely when AI search is toggled off (feedback #102)", () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    toggleAi();
    submit("photos of Sarah at the beach last summer");

    expect(interpretSearchQuery).not.toHaveBeenCalled();
    expect(currentFilter().semanticQuery).toBe(
      "photos of Sarah at the beach last summer",
    );
  });

  it("reverts an active interpretation when AI search is turned off mid-search", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    toggleAi();

    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(currentFilter().semanticQuery).toBe(
      "photos of Sarah at the beach last summer",
    );
  });

  it("remembers the AI search preference across remounts", () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    const { unmount } = renderSearchBar();

    toggleAi();
    unmount();

    renderSearchBar();
    submit("photos of Sarah at the beach last summer");

    expect(interpretSearchQuery).not.toHaveBeenCalled();
  });

  // The per-kind icons and the AI sparkle went: the bar is the status control,
  // the input, and the input's own X while it has text.
  it("has the status control before the input and only a clear X after it", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();
    const form = screen.getByRole("search");
    expect(form.querySelectorAll("button")).toHaveLength(1);
    expect(screen.queryByLabelText("Clear search")).not.toBeInTheDocument();

    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    const buttons = Array.from(form.querySelectorAll("button"));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAccessibleName(/^Search status:/);
    expect(buttons[1]).toHaveAccessibleName("Clear search");
    const input = screen.getByLabelText("Search your photos", { selector: "input" });
    // The control comes before the input, the X after it.
    expect(
      buttons[0].compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      buttons[1].compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(screen.queryByTitle(/AI search:/)).not.toBeInTheDocument();
  });

  it("the X shows only while there is text, and clears the search and its filters", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();
    const input = screen.getByLabelText<HTMLInputElement>("Search your photos", {
      selector: "input",
    });
    fireEvent.change(input, { target: { value: "s" } });
    expect(screen.getByRole("button", { name: "Clear search" })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "" } });
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();

    submit("photos of Sarah at the beach last summer");
    await waitFor(() => expect(currentFilter().faceClusterFilter).toEqual(["person-12"]));
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));

    expect(input.value).toBe("");
    expect(currentFilter().semanticQuery).toBeUndefined();
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(input);
  });

  it("warms the model on focus and typing, debounced, and never when AI is off", () => {
    vi.useFakeTimers();
    try {
      warmSearchModel.mockReset();
      renderSearchBar();
      const input = screen.getByLabelText("Search your photos", { selector: "input" });
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "s" } });
      fireEvent.change(input, { target: { value: "su" } });
      expect(warmSearchModel).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(warmSearchModel).toHaveBeenCalledTimes(1);

      toggleAi();
      fireEvent.change(input, { target: { value: "sun" } });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(warmSearchModel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Escape in a filled box clears the search", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    renderSearchBar();
    submit("sunset");
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("sunset"));

    fireEvent.keyDown(screen.getByLabelText("Search your photos", { selector: "input" }), {
      key: "Escape",
    });
    expect(currentFilter().semanticQuery).toBeUndefined();
  });

  it("starts each new search from the remembered kinds of matching", async () => {
    window.localStorage.setItem("photrix_search_sources_off", JSON.stringify(["semantic"]));
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    renderSearchBar();

    submit("sunset");
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("sunset"));
    expect(currentFilter().searchSources).toEqual(["text"]);
  });

  it("reads a remembered default saved before the kinds merged", async () => {
    // Every old text source off: the text kind is off.
    window.localStorage.setItem(
      "photrix_search_sources_off",
      JSON.stringify(["transcript", "caption", "metadata"]),
    );
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    renderSearchBar();

    submit("sunset");
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("sunset"));
    expect(currentFilter().searchSources).toEqual(["semantic"]);
  });

  it("drops a kind switched off for one search when the next search starts", async () => {
    // A search narrowed for itself only, as a reload or shared link restores it.
    // A legacy name, as an old link carries it.
    window.history.replaceState(null, "", "/?q=sunset&sources=image");
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    try {
      renderSearchBar();
      expect(currentFilter().searchSources).toEqual(["semantic"]);

      submit("beach");
      await waitFor(() => expect(currentFilter().semanticQuery).toBe("beach"));
      expect(currentFilter().searchSources).toBeUndefined();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("searches the whole query as text when the model fails", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "unavailable" });
    renderSearchBar();
    submit("Sarah 2019 gingerbread");
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("Sarah 2019 gingerbread"));
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(currentFilter().dateRange).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("gives a removed person chip's name back to the text search ('Sarah 2019 gingerbread')", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "Sarah 2019 gingerbread",
      filter: {
        faceClusterFilter: ["person-12"],
        dateRange: { start: Date.UTC(2019, 0, 1), end: Date.UTC(2020, 0, 1) - 1 },
        semanticQuery: "gingerbread",
      },
      chips: [
        { field: "faceClusterFilter", label: "Sarah", value: "person-12", sourceText: "Sarah" },
        { field: "dateRange", label: "2019", sourceText: "2019" },
        { field: "semanticQuery", label: "“gingerbread”" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderSearchBar();
    submit("Sarah 2019 gingerbread");
    await screen.findByText("AI search");
    expect(currentFilter().semanticQuery).toBe("gingerbread");

    fireEvent.click(screen.getByLabelText("Remove filter Sarah"));

    const filter = currentFilter();
    expect(filter.faceClusterFilter).toBeUndefined();
    expect(filter.dateRange).toBeDefined();
    expect(filter.semanticQuery).toBe("gingerbread Sarah");
    expect(
      (screen.getByLabelText("Search your photos", { selector: "input" }) as HTMLInputElement).value,
    ).toBe("gingerbread Sarah");
    // The quoted text says what is now searched as text, not the old leftover.
    expect(remainingText()).toHaveTextContent("searching “gingerbread Sarah”");
  });

  it("quotes the text still searched beside the chips (Sarah · 2019 · searching “gingerbread”)", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "Sarah 2019 gingerbread",
      filter: {
        faceClusterFilter: ["person-12"],
        dateRange: { start: Date.UTC(2019, 0, 1), end: Date.UTC(2020, 0, 1) - 1 },
        semanticQuery: "gingerbread",
      },
      chips: [
        { field: "faceClusterFilter", label: "Sarah", value: "person-12", sourceText: "Sarah" },
        { field: "dateRange", label: "2019", sourceText: "2019" },
        { field: "semanticQuery", label: "“gingerbread”" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderSearchBar();
    submit("Sarah 2019 gingerbread");
    await screen.findByText("AI search");

    expect(remainingText()).toHaveTextContent("searching “gingerbread”");
    // The free text is not a filter chip of its own.
    expect(screen.queryByLabelText(/Remove filter .*gingerbread/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Remove filter/ })).toHaveLength(2);

    // Removing a chip hands its words back and the quote follows.
    fireEvent.click(screen.getByLabelText("Remove filter 2019"));
    expect(currentFilter().semanticQuery).toBe("gingerbread 2019");
    expect(currentFilter().dateRange).toBeUndefined();
    expect(remainingText()).toHaveTextContent("searching “gingerbread 2019”");
  });

  it("says when the chips took every word", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "videos from the Trips folder",
      filter: { path: "Trips/", includeSubfolders: true, mediaTypeFilter: "video" },
      chips: [
        { field: "path", label: "Folder: Trips" },
        { field: "mediaTypeFilter", label: "Videos only" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderSearchBar();
    submit("videos from the Trips folder");
    await screen.findByText("AI search");
    expect(remainingText()).toHaveTextContent("no text left to search");
  });
});

describe("SearchBar person chips stay in step with the filter (feedback #166)", () => {
  const rachel: SearchInterpretation = {
    interpreted: true,
    query: "rachel",
    filter: { faceClusterFilter: ["person-7"] },
    chips: [{ field: "faceClusterFilter", label: "Rachel Johnson Shepherd", value: "person-7" }],
    ignored: [],
  };

  /** Stands in for the face filter panel: another control editing the same field. */
  const ClearFaces = () => {
    const { setFilter } = useFilter();
    return (
      <button type="button" onClick={() => setFilter({ faceClusterFilter: undefined })}>
        clear faces
      </button>
    );
  };

  const renderWithFaceControl = () =>
    render(
      <FilterProvider>
        <SearchBar />
        <ClearFaces />
        <FilterProbe />
      </FilterProvider>,
    );

  const input = () =>
    screen.getByLabelText("Search your photos", { selector: "input" }) as HTMLInputElement;

  beforeEach(() => {
    interpretSearchQuery.mockReset();
    interpretSearchQuery.mockResolvedValue(rachel);
    window.localStorage.clear();
  });


  it("drops the chip and the query when the person is removed elsewhere", async () => {
    renderWithFaceControl();
    submit("rachel");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByRole("button", { name: "clear faces" }));

    await waitFor(() => expect(screen.queryByText("AI search")).not.toBeInTheDocument());
    expect(input().value).toBe("");
    expect(currentFilter().semanticQuery).toBeUndefined();
  });

  it("searches the typed name as text when the person chip is removed", async () => {
    renderWithFaceControl();
    submit("rachel");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByLabelText("Remove filter Rachel Johnson Shepherd"));

    const filter = currentFilter();
    expect(filter.faceClusterFilter).toBeUndefined();
    expect(filter.semanticQuery).toBe("rachel");
    expect(input().value).toBe("rachel");
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("turns a misread date back into search text (feedback #184)", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "christmas lights",
      filter: {
        dateRange: { start: Date.UTC(2025, 11, 1), end: Date.UTC(2026, 0, 1) - 1 },
        semanticQuery: "lights",
      },
      chips: [
        { field: "dateRange", label: "December 2025", sourceText: "christmas" },
        { field: "semanticQuery", label: "“lights”" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderWithFaceControl();
    submit("christmas lights");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByLabelText("Remove filter December 2025"));

    const filter = currentFilter();
    expect(filter.dateRange).toBeUndefined();
    expect(filter.semanticQuery).toBe("lights christmas");
    expect(input().value).toBe("lights christmas");
  });

  it("doesn't repeat a word the search already has", async () => {
    interpretSearchQuery.mockResolvedValue({
      interpreted: true,
      query: "christmas lights",
      filter: {
        dateRange: { start: Date.UTC(2025, 11, 1), end: Date.UTC(2026, 0, 1) - 1 },
        semanticQuery: "christmas lights",
      },
      chips: [
        { field: "dateRange", label: "December 2025", sourceText: "christmas" },
        { field: "semanticQuery", label: "“christmas lights”" },
      ],
      ignored: [],
    } satisfies SearchInterpretation);
    renderWithFaceControl();
    submit("christmas lights");
    await screen.findByText("AI search");

    fireEvent.click(screen.getByLabelText("Remove filter December 2025"));

    expect(currentFilter().semanticQuery).toBe("christmas lights");
  });
});

describe("SearchBar picks a different person for a typed name (feedback #170)", () => {
  const rachels: SearchInterpretation = {
    interpreted: true,
    query: "rachel at the park",
    filter: { faceClusterFilter: ["person-7"], semanticQuery: "at the park" },
    chips: [
      {
        field: "faceClusterFilter",
        label: "Rachel Johnson Shepherd",
        value: "person-7",
        alternatives: [
          { field: "faceClusterFilter", label: "Rachel Jones", value: "person-8" },
          { field: "peopleInImageFilter", label: "Rachel", value: "Rachel" },
        ],
      },
      { field: "semanticQuery", label: "“at the park”" },
    ],
    ignored: [],
  };

  beforeEach(() => {
    interpretSearchQuery.mockReset();
    interpretSearchQuery.mockResolvedValue(rachels);
    window.localStorage.clear();
  });

  const pickInstead = (current: string, next: string) => {
    fireEvent.click(screen.getByLabelText(`Pick a different person than ${current}`));
    fireEvent.click(screen.getByRole("button", { name: next }));
  };

  it("swaps the person filter and keeps the rest of the search", async () => {
    renderSearchBar();
    submit("rachel at the park");
    await screen.findByText("AI search");

    pickInstead("Rachel Johnson Shepherd", "Rachel Jones");

    const filter = currentFilter();
    expect(filter.faceClusterFilter).toEqual(["person-8"]);
    expect(filter.semanticQuery).toBe("at the park");
    expect(screen.getByLabelText("Remove filter Rachel Jones")).toBeInTheDocument();
    expect(screen.queryByLabelText("Remove filter Rachel Johnson Shepherd")).not.toBeInTheDocument();
  });

  it("offers the swapped-away person back, and can swap across to a tag", async () => {
    renderSearchBar();
    submit("rachel at the park");
    await screen.findByText("AI search");

    pickInstead("Rachel Johnson Shepherd", "Rachel Jones");
    fireEvent.click(screen.getByLabelText("Pick a different person than Rachel Jones"));
    expect(screen.getByRole("button", { name: "Rachel Johnson Shepherd" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Rachel" }));

    const filter = currentFilter();
    expect(filter.faceClusterFilter).toBeUndefined();
    expect(filter.peopleInImageFilter).toEqual(["Rachel"]);
    expect(screen.getByLabelText("Remove filter Rachel")).toBeInTheDocument();
  });

  it("shows no picker on a chip with nobody else to pick", async () => {
    interpretSearchQuery.mockResolvedValue(interpretation);
    renderSearchBar();
    submit("photos of Sarah at the beach last summer");
    await screen.findByText("AI search");

    expect(screen.queryByLabelText("Pick a different person than Sarah")).not.toBeInTheDocument();
  });
});

describe("SearchBar shows when the AI filters stall", () => {
  beforeEach(() => {
    interpretSearchQuery.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("says the model is slow after a moment, and can search as typed without it", async () => {
    vi.useFakeTimers();
    let answer!: (value: SearchInterpretation) => void;
    interpretSearchQuery.mockReturnValue(
      new Promise<SearchInterpretation>((resolve) => {
        answer = resolve;
      }),
    );
    renderSearchBar();
    submit("Sarah 2019 gingerbread");

    // Quick enough answers never show a notice.
    expect(screen.queryByText(/slow to answer/)).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    expect(screen.getByText("AI filters are slow to answer…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Search status: AI filters are slow/ })).toHaveAttribute(
      "data-parse-slow",
    );
    expect(currentFilter().semanticQuery).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Search as typed" }));
    expect(currentFilter().semanticQuery).toBe("Sarah 2019 gingerbread");
    expect(screen.getByText(/AI filters not used \(you skipped a slow answer\)/)).toBeInTheDocument();

    // The late answer is ignored.
    await act(async () => {
      answer(interpretation);
    });
    expect(currentFilter().faceClusterFilter).toBeUndefined();
    expect(screen.queryByText("AI search")).not.toBeInTheDocument();
  });

  it("says the AI filters timed out and the query was searched as typed", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "timeout" });
    renderSearchBar();
    submit("Sarah 2019 gingerbread");

    expect(
      await screen.findByText(/AI filters not used \(no answer in 12\.0 s\)\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/Searching “Sarah 2019 gingerbread” as typed/)).toBeInTheDocument();
    expect(currentFilter().semanticQuery).toBe("Sarah 2019 gingerbread");
    expect(screen.getByRole("button", { name: /^Search status:/ })).toHaveAttribute(
      "data-parse-trouble",
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/AI filters not used/)).not.toBeInTheDocument();
    // The icon still carries it.
    expect(screen.getByRole("button", { name: /^Search status:/ })).toHaveAttribute(
      "data-parse-trouble",
    );
  });

  it("says the model was not on the GPU, so it was not used", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "not-on-gpu" });
    renderSearchBar();
    submit("Sarah 2019 gingerbread");
    expect(
      await screen.findByText(/AI filters not used \(model not on GPU\)\./),
    ).toBeInTheDocument();
    expect(currentFilter().semanticQuery).toBe("Sarah 2019 gingerbread");
    expect(screen.getByRole("button", { name: /^Search status:/ })).toHaveAttribute(
      "data-parse-trouble",
    );
  });

  it("says the model is still loading", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "loading" });
    renderSearchBar();
    submit("sunset");
    expect(
      await screen.findByText(/AI filters not used \(model still loading\)/),
    ).toBeInTheDocument();
  });

  it("says a search skipped the model because it failed a moment ago", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "skipped" });
    renderSearchBar();
    submit("sunset");
    expect(
      await screen.findByText(/AI filters not used \(skipped, the model failed a moment ago\)/),
    ).toBeInTheDocument();
    expect(currentFilter().semanticQuery).toBe("sunset");
  });

  it("shows no notice when the query just had no filters in it", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    renderSearchBar();
    submit("sunset");
    await waitFor(() => expect(currentFilter().semanticQuery).toBe("sunset"));
    expect(screen.queryByText(/AI filters not used/)).not.toBeInTheDocument();
  });

  it("turning AI filters off while waiting searches as typed at once", () => {
    interpretSearchQuery.mockReturnValue(new Promise(() => {}));
    renderSearchBar();
    submit("sunset");
    expect(currentFilter().semanticQuery).toBeUndefined();

    toggleAi();
    expect(currentFilter().semanticQuery).toBe("sunset");
    expect(screen.getByRole("search")).toHaveAttribute("aria-busy", "false");
  });
});
