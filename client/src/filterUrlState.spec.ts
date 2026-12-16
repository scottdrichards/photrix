import {
  buildAppUrl,
  navigationKey,
  parseAppUrlState,
  type AppUrlState,
} from "./filterUrlState";

/** Round-trips a state through the URL and back, the way a refresh does. */
const roundTrip = (state: AppUrlState): AppUrlState => {
  const url = buildAppUrl(state);
  const [pathname = "", search = ""] = url.split("?");
  return parseAppUrlState({ pathname, search: search ? `?${search}` : "" });
};

const baseState = (overrides: Partial<AppUrlState> = {}): AppUrlState => ({
  view: "library",
  filter: { includeSubfolders: true, path: "" },
  people: { personId: null, groupId: null },
  preview: null,
  ...overrides,
});

describe("app URL state", () => {
  it("keeps a default library view clean", () => {
    expect(buildAppUrl(baseState())).not.toContain("view=");
  });

  it("restores the open person across a refresh", () => {
    const restored = roundTrip(
      baseState({ view: "people", people: { personId: "person-12", groupId: null } }),
    );
    expect(restored.view).toBe("people");
    expect(restored.people).toEqual({ personId: "person-12", groupId: null });
  });

  it("restores a group opened inside a person", () => {
    const restored = roundTrip(
      baseState({
        view: "people",
        people: { personId: "person-12", groupId: "person-98" },
      }),
    );
    expect(restored.people).toEqual({ personId: "person-12", groupId: "person-98" });
  });

  it("carries filters through a refresh", () => {
    const restored = roundTrip(
      baseState({
        filter: {
          includeSubfolders: false,
          path: "trip/2024/",
          mediaTypeFilter: "video",
          faceClusterFilter: ["person-3"],
        },
      }),
    );
    expect(restored.filter.path).toBe("trip/2024/");
    expect(restored.filter.includeSubfolders).toBe(false);
    expect(restored.filter.mediaTypeFilter).toBe("video");
    expect(restored.filter.faceClusterFilter).toEqual(["person-3"]);
  });

  describe("preview", () => {
    // Feedback #120: the fullscreen viewer's open photo used to live only in
    // component state, so a refresh or a shared link with a photo open
    // silently dropped back to the bare grid.
    it("restores the open photo across a refresh", () => {
      const restored = roundTrip(baseState({ preview: "trip/2024/sunset.jpg" }));
      expect(restored.preview).toBe("trip/2024/sunset.jpg");
    });

    // The MCP server's "view:" links (server/src/mcp/photrixApi.ts viewUrl)
    // open the viewer this way; the path must come back exactly, & and all.
    it("opens a photo linked from outside the app, odd characters included", () => {
      const path =
        "/2016/12/Wedding/Temple/Brady Peterson - Wedding 2016-12-28 Sarah & Scott-142.jpg";
      const search = `?${new URLSearchParams({ preview: path })}`;
      const state = parseAppUrlState({ pathname: "/", search });
      expect(state.preview).toBe(path);
      expect(state.filter.path).toBe("");
    });

    it("omits the param entirely when nothing is open", () => {
      expect(buildAppUrl(baseState())).not.toContain("preview=");
    });

    it("changes the navigation key, so back closes the viewer instead of leaving the page", () => {
      const closed = buildAppUrl(baseState());
      const open = buildAppUrl(baseState({ preview: "trip/2024/sunset.jpg" }));
      expect(navigationKey(closed)).not.toBe(navigationKey(open));
    });
  });

  describe("face match mode", () => {
    it("round-trips 'only'", () => {
      const restored = roundTrip(
        baseState({
          filter: {
            includeSubfolders: true,
            path: "",
            faceClusterFilter: ["person-3", "person-7"],
            faceClusterMatchMode: "only",
          },
        }),
      );
      expect(restored.filter.faceClusterFilter).toEqual(["person-3", "person-7"]);
      expect(restored.filter.faceClusterMatchMode).toBe("only");
    });
  });

  describe("face attributes", () => {
    it("round-trips a selection", () => {
      const restored = roundTrip(
        baseState({
          filter: {
            includeSubfolders: true,
            path: "",
            faceClusterFilter: ["person-3", "person-7"],
            faceClusterMatchMode: "any",
            faceAttributeFilter: { attributes: ["smiling", "eyesOpen"] },
          },
        }),
      );
      expect(restored.filter.faceClusterFilter).toEqual(["person-3", "person-7"]);
      expect(restored.filter.faceClusterMatchMode).toBe("any");
      expect(restored.filter.faceAttributeFilter).toEqual({
        attributes: ["smiling", "eyesOpen"],
      });
    });

    it("round-trips the strict reading of unscored faces", () => {
      const restored = roundTrip(
        baseState({
          filter: {
            includeSubfolders: true,
            path: "",
            faceAttributeFilter: {
              attributes: ["smiling", "inFocus"],
              includeUnknown: false,
            },
          },
        }),
      );
      expect(restored.filter.faceAttributeFilter).toEqual({
        attributes: ["smiling", "inFocus"],
        includeUnknown: false,
      });
    });

    it("omits the param entirely when nothing is selected", () => {
      expect(buildAppUrl(baseState())).not.toContain("attr=");
      expect(buildAppUrl(baseState())).not.toContain("faceMode=");
      expect(
        buildAppUrl(
          baseState({
            filter: {
              includeSubfolders: true,
              path: "",
              faceAttributeFilter: { attributes: [] },
            },
          }),
        ),
      ).not.toContain("attr=");
      expect(
        buildAppUrl(
          baseState({
            filter: {
              includeSubfolders: true,
              path: "",
              faceClusterMatchMode: "any",
            },
          }),
        ),
      ).not.toContain("faceMode=");
    });

    it("drops unknown keys rather than returning an impossible filter", () => {
      // A stale or hand-edited link must degrade to a weaker filter, never to
      // something that silently matches nothing.
      const state = parseAppUrlState({
        pathname: "/",
        search: "?attr=smiling&attr=notARealAttribute",
      });
      expect(state.filter.faceAttributeFilter).toEqual({ attributes: ["smiling"] });
    });
  });

  describe("navigationKey", () => {
    it("changes when the person changes, so back steps through people", () => {
      const a = buildAppUrl(
        baseState({ view: "people", people: { personId: "person-1", groupId: null } }),
      );
      const b = buildAppUrl(
        baseState({ view: "people", people: { personId: "person-2", groupId: null } }),
      );
      expect(navigationKey(a)).not.toBe(navigationKey(b));
    });

    it("is unchanged by a filter tweak, so filters replace instead of stacking", () => {
      const a = buildAppUrl(baseState({ filter: { includeSubfolders: true, path: "" } }));
      const b = buildAppUrl(
        baseState({
          filter: { includeSubfolders: true, path: "", mediaTypeFilter: "photo" },
        }),
      );
      expect(navigationKey(a)).toBe(navigationKey(b));
    });
  });

  describe("search sources (two kinds of matching)", () => {
    const sourcesFrom = (search: string) =>
      parseAppUrlState({ pathname: "/", search }).filter.searchSources;

    it("reads the current names", () => {
      expect(sourcesFrom("?q=dog&sources=semantic")).toEqual(["semantic"]);
      expect(sourcesFrom("?q=dog&sources=text")).toEqual(["text"]);
    });

    it("maps names from before the merge onto the kind they belong to", () => {
      expect(sourcesFrom("?q=dog&sources=image,audio")).toEqual(["semantic"]);
      expect(sourcesFrom("?q=dog&sources=labels,caption")).toEqual(["text"]);
      expect(sourcesFrom("?q=dog&sources=transcript")).toEqual(["text"]);
      expect(sourcesFrom("?q=dog&sources=metadata,captions,transcripts")).toEqual([
        "text",
      ]);
    });

    it("treats a legacy list that covers both kinds as every kind on", () => {
      expect(sourcesFrom("?q=dog&sources=image,transcript")).toBeUndefined();
    });

    it("ignores names it does not know", () => {
      expect(sourcesFrom("?q=dog&sources=bogus")).toBeUndefined();
      expect(sourcesFrom("?q=dog&sources=bogus,audio")).toEqual(["semantic"]);
    });

    it("writes only the current names back", () => {
      const url = buildAppUrl(
        baseState({
          filter: {
            includeSubfolders: true,
            path: "",
            semanticQuery: "dog",
            searchSources: ["text"],
          },
        }),
      );
      expect(url).toContain("sources=text");
    });
  });
});
