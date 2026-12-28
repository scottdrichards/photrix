import { buildAppUrl, parseAppUrlState } from "./filterUrlState";
import { parseInterpretation } from "./searchInterpretation";

const typed = {
  query: "sarah at the beach 2025",
  chips: [
    {
      field: "faceClusterFilter" as const,
      label: "Sarah",
      value: "person-12",
      sourceText: "sarah",
      alternatives: [
        { field: "faceClusterFilter" as const, label: "Sarah Someone Else", value: "person-40" },
      ],
    },
    { field: "dateRange" as const, label: "2025", sourceText: "2025" },
  ],
  ignored: ["Bob"],
  previous: {},
};
const filter = {
  path: "trips/",
  includeSubfolders: true,
  mediaTypeFilter: "all" as const,
  faceClusterFilter: ["person-3", "person-12"],
  dateRange: { start: 1, end: 2 },
  ratingFilter: { rating: 4, atLeast: true },
  semanticQuery: "beach",
};

const urlOf = () =>
  buildAppUrl({
    view: "library",
    people: { personId: null, groupId: null },
    preview: null,
    filter,
    interpretation: typed,
  });
const reopened = () => {
  const [pathname, search] = urlOf().split("?");
  return parseAppUrlState({ pathname, search: `?${search}` });
};

describe("a typed search in the URL", () => {
  it("comes back as typed, with its chips", () => {
    const { interpretation, filter: restored } = reopened();
    expect(interpretation?.query).toBe("sarah at the beach 2025");
    expect(interpretation?.chips).toEqual([
      { field: "faceClusterFilter", label: "Sarah", value: "person-12", sourceText: "sarah" },
      { field: "dateRange", label: "2025", sourceText: "2025" },
    ]);
    expect(restored.semanticQuery).toBe("beach");
  });

  it("never names the other people the words could have meant", () => {
    expect(decodeURIComponent(urlOf())).not.toContain("Someone Else");
    expect(urlOf()).not.toContain("person-40");
  });

  it("undoes to the filters that were not the search's", () => {
    expect(reopened().interpretation?.previous).toEqual({
      path: "trips/",
      includeSubfolders: true,
      mediaTypeFilter: "all",
      peopleInImageFilter: undefined,
      faceClusterFilter: ["person-3"],
      dateRange: undefined,
      ratingFilter: { rating: 4, atLeast: true },
      semanticQuery: undefined,
    });
  });

  it.each([
    ["no typed text", null, "[]"],
    ["no chips", "beach", null],
    ["broken JSON", "beach", "[{"],
    ["something else", "beach", '{"field":"path"}'],
    ["an unknown filter", "beach", '[{"field":"constructor","label":"x"}]'],
    ["a chip without words", "beach", '[{"field":"path","label":5}]'],
  ])("ignores %s", (_what, asked, chips) => {
    expect(parseInterpretation(asked, chips, {})).toBeNull();
  });
});
