import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const embedText = jest.fn<(q: string) => Promise<Float32Array>>();
const embedTextWithClap = jest.fn<(q: string) => Promise<Float32Array>>();

jest.unstable_mockModule("../imageAnalysis/imageAnalysisWorker.ts", () => ({
  embedText,
}));
jest.unstable_mockModule("../audioProcessing/clapWorker.ts", () => ({
  embedTextWithClap,
}));

const { resolveShareFilter, ShareScopeError } = await import("./shareScope.ts");

type Hit = { folder: string; fileName: string; mimeType: string; similarity: number };
const hit = (fileName: string, similarity = 1): Hit => ({
  folder: "/trip/",
  fileName,
  mimeType: "image/jpeg",
  similarity,
});

/** A library whose searches find nothing unless told otherwise. */
const fakeDatabase = (searches: Record<string, unknown> = {}) => {
  const none = jest.fn(async () => [] as Hit[]);
  return {
    maintenance: { getDefaultExclusionFilter: async () => null as null | { tags: string[] } },
    fileQueries: { matchingFolders: jest.fn(async (_filter: unknown) => ["/trip/", "/home/"]) },
    analysis: {
      semanticSearch: none,
      audioSemanticSearch: none,
      audioTranscriptSearch: none,
      metadataSearch: none,
      captionSearch: none,
      pathSearch: none,
      ...searches,
    },
  } as unknown as Parameters<typeof resolveShareFilter>[1] & {
    fileQueries: { matchingFolders: jest.Mock };
  };
};
const noExclusions = fakeDatabase();

/**
 * Tokens minted before the search kinds merged name the old sources; these
 * tests use them on purpose, as live share links still carry them.
 */
const legacy = (...sources: string[]) => sources as unknown as ["semantic"];

describe("resolveShareFilter", () => {
  beforeEach(() => {
    embedText.mockReset();
    embedTextWithClap.mockReset();
  });

  it("returns a plain share's filter without embedding anything", async () => {
    await expect(
      resolveShareFilter({ filter: { folder: { folder: "/a" } } }, noExclusions, "t0"),
    ).resolves.toEqual({ folder: { folder: "/a" } });
    expect(embedText).not.toHaveBeenCalled();
  });

  it("shares one in-flight resolution between concurrent requests", async () => {
    let finish: (v: Float32Array) => void = () => {};
    embedText.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const scope = { filter: {}, semanticQuery: "beach", searchSources: legacy("image") };

    const results = Array.from({ length: 20 }, () =>
      resolveShareFilter(scope, noExclusions, "t1"),
    );
    finish(new Float32Array([0.5, 0.5]));
    const filters = await Promise.all(results);

    expect(embedText).toHaveBeenCalledTimes(1);
    expect(new Set(filters).size).toBe(1);
  });

  it("does not cache a failure", async () => {
    embedText.mockRejectedValueOnce(new Error("worker busy"));
    embedText.mockResolvedValueOnce(new Float32Array([1]));
    const scope = { filter: {}, semanticQuery: "dogs", searchSources: legacy("image") };

    await expect(resolveShareFilter(scope, noExclusions, "t2")).rejects.toThrow(
      "worker busy",
    );
    await expect(resolveShareFilter(scope, noExclusions, "t2")).resolves.toBeTruthy();
    expect(embedText).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an empty filter", {}],
    ["a root folder", { folder: { folder: "/", recursive: true } }],
    ["an empty logical filter", { operation: "and", conditions: [] }],
    [
      "an uncompilable clause",
      { semanticImage: { queryVector: [], minSimilarity: 0.2 } },
    ],
    ["an injected field name", { "1) OR (1": "x" }],
  ])("refuses a share scoped by %s", async (_label, filter) => {
    const result = resolveShareFilter({ filter }, noExclusions, `t-${_label}`);
    await expect(result).rejects.toBeInstanceOf(ShareScopeError);
    await expect(result).rejects.toMatchObject({ statusCode: 403 });
  });

  it("serves a deliberate whole-library share (feedback #187)", async () => {
    await expect(
      resolveShareFilter({ filter: {}, wholeLibrary: true }, noExclusions, "t-whole"),
    ).resolves.toEqual({});
  });

  it("still refuses an uncompilable clause on a whole-library share", async () => {
    const result = resolveShareFilter(
      { filter: { "1) OR (1": "x" }, wholeLibrary: true },
      noExclusions,
      "t-whole-bad",
    );
    await expect(result).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refuses a semantic share whose resolved filter still drops a clause", async () => {
    embedText.mockResolvedValueOnce(new Float32Array([]));
    const scope = { filter: {}, semanticQuery: "x", searchSources: legacy("image") };
    await expect(resolveShareFilter(scope, noExclusions, "t3")).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  // A share sees what the owner sees: the standing "hide by default" filter
  // (feedback #95) applies to every request a share link makes.
  it("excludes what the owner hides by default", async () => {
    const database = {
      ...fakeDatabase(),
      maintenance: { getDefaultExclusionFilter: async () => ({ tags: ["private"] }) },
    };
    await expect(
      resolveShareFilter({ filter: { folder: { folder: "/a" } } }, database, "t4"),
    ).resolves.toEqual({
      operation: "and",
      conditions: [
        { folder: { folder: "/a" } },
        { operation: "not", conditions: [{ tags: ["private"] }] },
      ],
    });
  });

  it("resolves a semantic share to both the image and the audio match", async () => {
    embedText.mockResolvedValueOnce(new Float32Array([1]));
    embedTextWithClap.mockResolvedValueOnce(new Float32Array([1]));
    const filter = await resolveShareFilter(
      { filter: {}, semanticQuery: "waves", searchSources: ["semantic"] },
      noExclusions,
      "t-semantic",
    );
    const text = JSON.stringify(filter);
    expect(text).toContain("semanticImage");
    expect(text).toContain("semanticAudio");
    expect(text).not.toContain("transcriptSearch");
  });

  it("keeps a legacy share to exactly the searches it named", async () => {
    embedText.mockResolvedValueOnce(new Float32Array([1]));
    const filter = await resolveShareFilter(
      {
        filter: {},
        semanticQuery: "waves",
        searchSources: legacy("image", "transcript"),
      },
      noExclusions,
      "t-legacy",
    );
    const text = JSON.stringify(filter);
    expect(text).toContain("semanticImage");
    expect(text).toContain("transcriptSearch");
    // Audio was never part of this share; the merge must not add it.
    expect(text).not.toContain("semanticAudio");
    expect(embedTextWithClap).not.toHaveBeenCalled();
  });

  it("keeps a share's text matching to transcripts", async () => {
    const filter = await resolveShareFilter(
      { filter: {}, semanticQuery: "waves", searchSources: legacy("caption") },
      noExclusions,
      "t-text",
    );
    expect(JSON.stringify(filter)).toContain('"transcriptSearch":{"includes":"waves"}');
    expect(embedText).not.toHaveBeenCalled();
  });

  describe("a shared search", () => {
    const beach = { filter: {}, semanticQuery: "beach", searchResults: true };

    beforeEach(() => {
      embedText.mockResolvedValue(new Float32Array([1]));
      embedTextWithClap.mockResolvedValue(new Float32Array([1]));
    });

    it("holds the files the search finds, by picture, caption, tag or folder", async () => {
      const database = fakeDatabase({
        semanticSearch: async () => [hit("looks-like-it.jpg", 0.3)],
        captionSearch: async () => [hit("captioned.jpg")],
        metadataSearch: async () => [hit("tagged.jpg")],
        pathSearch: async () => [hit("in-the-folder.jpg")],
      });
      const filter = (await resolveShareFilter(beach, database, "s1")) as {
        relativePath: string[];
      };
      expect([...filter.relativePath].sort()).toEqual([
        "/trip/captioned.jpg",
        "/trip/in-the-folder.jpg",
        "/trip/looks-like-it.jpg",
        "/trip/tagged.jpg",
      ]);
    });

    it("keeps the owner's other filters around the files", async () => {
      const captionSearch = jest.fn(async () => [hit("a.jpg")]);
      const base = { rating: { min: 4 } };
      await expect(
        resolveShareFilter({ ...beach, filter: base }, fakeDatabase({ captionSearch }), "s2"),
      ).resolves.toEqual({
        operation: "and",
        conditions: [base, { relativePath: ["/trip/a.jpg"] }],
      });
      expect(captionSearch).toHaveBeenCalledWith("beach", base, 1_000);
    });

    // Picture search ranks everything for any words, so without the cap a
    // shared search would open nearly the whole library.
    it("holds only the best 1,000 matches", async () => {
      const many = Array.from({ length: 1_200 }, (_, n) => hit(`${n}.jpg`, 0.9 - n / 10_000));
      const filter = (await resolveShareFilter(
        beach,
        fakeDatabase({ semanticSearch: async () => many }),
        "s3",
      )) as { relativePath: string[] };
      expect(filter.relativePath).toHaveLength(1_000);
      expect(filter.relativePath[0]).toBe("/trip/0.jpg");
      expect(filter.relativePath).not.toContain("/trip/1100.jpg");
    });

    it("holds only the closest few when nothing matched well", async () => {
      const unlike = Object.defineProperty(
        Array.from({ length: 200 }, (_, n) => hit(`${n}.jpg`, 0.2)),
        "scoreStats",
        { value: { count: 1_000, mean: 0.2, std: 0.02 } },
      );
      const filter = (await resolveShareFilter(
        beach,
        fakeDatabase({ semanticSearch: async () => unlike }),
        "s4",
      )) as { relativePath: string[] };
      expect(filter.relativePath).toHaveLength(8);
    });

    it("opens nothing, not everything, when the search finds nothing", async () => {
      await expect(resolveShareFilter(beach, fakeDatabase(), "s5")).resolves.toEqual({
        relativePath: [],
      });
    });

    it("answers 503 without the reason while a model fails, then recovers", async () => {
      embedText.mockRejectedValueOnce(new Error("no such table /secret/path"));
      const database = fakeDatabase({ captionSearch: async () => [hit("a.jpg")] });
      await expect(resolveShareFilter(beach, database, "s6")).rejects.toMatchObject({
        statusCode: 503,
        message: "The shared search isn't ready yet",
      });
      await expect(resolveShareFilter(beach, database, "s6")).resolves.toEqual({
        relativePath: ["/trip/a.jpg"],
      });
    });

    it("leaves links from before this as they were", async () => {
      const captionSearch = jest.fn(async () => [hit("a.jpg")]);
      const filter = await resolveShareFilter(
        { filter: {}, semanticQuery: "beach" },
        fakeDatabase({ captionSearch }),
        "s7",
      );
      expect(JSON.stringify(filter)).toContain("semanticImage");
      expect(captionSearch).not.toHaveBeenCalled();
    });
  });

  describe("a view of whole folders", () => {
    it("opens every folder that holds a match", async () => {
      const database = fakeDatabase();
      await expect(
        resolveShareFilter({ filter: { rating: 5 }, expandToFolder: true }, database, "e1"),
      ).resolves.toEqual({ folder: ["/trip/", "/home/"] });
      expect(database.fileQueries.matchingFolders).toHaveBeenCalledWith({ rating: 5 });
    });

    it("does not count a match the owner hides", async () => {
      const database = {
        ...fakeDatabase(),
        maintenance: { getDefaultExclusionFilter: async () => ({ tags: ["private"] }) },
      };
      await resolveShareFilter({ filter: { rating: 5 }, expandToFolder: true }, database, "e2");
      expect(database.fileQueries.matchingFolders).toHaveBeenCalledWith({
        operation: "and",
        conditions: [{ rating: 5 }, { operation: "not", conditions: [{ tags: ["private"] }] }],
      });
    });

    it("refuses to expand a filter that scopes nothing", async () => {
      await expect(
        resolveShareFilter({ filter: {}, expandToFolder: true }, fakeDatabase(), "e3"),
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });
});
