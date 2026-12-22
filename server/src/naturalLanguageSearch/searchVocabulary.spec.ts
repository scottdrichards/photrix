import { describe, expect, it } from "@jest/globals";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { clearSearchVocabularyCache, loadSearchVocabulary } from "./searchVocabulary.ts";

const databaseWithFolders = (
  byPath: Record<string, Array<{ name: string; count: number }>>,
) =>
  ({
    faces: { listMostSeenNamedPeople: async () => [] },
    stats: { getFolders: async (path: string) => byPath[path] ?? [] },
    suggestions: { queryFieldSuggestions: async () => [] },
  }) as unknown as IndexDatabase;

describe("loadSearchVocabulary folders (feedback #111)", () => {
  it("expands top-level folders one level deep as 'Parent/Child' entries", async () => {
    clearSearchVocabularyCache();
    const database = databaseWithFolders({
      "/": [
        { name: "Trips", count: 500 },
        { name: "Screenshots", count: 10 },
      ],
      "/Trips/": [
        { name: "Beach Trip 2024", count: 80 },
        { name: "Ski Trip 2023", count: 40 },
      ],
      "/Screenshots/": [],
    });

    const vocabulary = await loadSearchVocabulary(database);

    expect(vocabulary.folders).toContain("Trips/Beach Trip 2024");
    expect(vocabulary.folders).toContain("Trips/Ski Trip 2023");
    expect(vocabulary.folders).toContain("Trips");
    expect(vocabulary.folders).toContain("Screenshots");
  });

  it("ranks all folders — top-level and nested — by count together, most populated first", async () => {
    clearSearchVocabularyCache();
    const database = databaseWithFolders({
      "/": [
        { name: "Trips", count: 500 },
        { name: "Tiny", count: 1 },
      ],
      "/Trips/": [{ name: "Huge Album", count: 490 }],
      "/Tiny/": [],
    });

    const vocabulary = await loadSearchVocabulary(database);

    const huge = vocabulary.folders.indexOf("Trips/Huge Album");
    const tiny = vocabulary.folders.indexOf("Tiny");
    expect(huge).toBeGreaterThanOrEqual(0);
    expect(tiny).toBeGreaterThanOrEqual(0);
    expect(huge).toBeLessThan(tiny);
  });

  it("tolerates a nested listing failure for one folder without losing the rest", async () => {
    clearSearchVocabularyCache();
    const database = {
      faces: { listMostSeenNamedPeople: async () => [] },
      stats: {
        getFolders: async (path: string) => {
          if (path === "/")
            return [
              { name: "Trips", count: 5 },
              { name: "OK", count: 3 },
            ];
          if (path === "/Trips/") throw new Error("boom");
          if (path === "/OK/") return [{ name: "Fine", count: 1 }];
          return [];
        },
      },
      suggestions: { queryFieldSuggestions: async () => [] },
    } as unknown as IndexDatabase;

    const vocabulary = await loadSearchVocabulary(database);

    expect(vocabulary.folders).toContain("Trips");
    expect(vocabulary.folders).toContain("OK");
    expect(vocabulary.folders).toContain("OK/Fine");
  });
});

describe("loadSearchVocabulary people (feedback #193)", () => {
  it("lists the most-seen people for the prompt and keeps everyone for matching", async () => {
    clearSearchVocabularyCache();
    const named = Array.from({ length: 55 }, (_, index) => ({
      id: `person-${index + 1}`,
      name: `Person ${index + 1}`,
    }));
    const database = {
      faces: { listMostSeenNamedPeople: async () => named },
      stats: { getFolders: async () => [] },
      suggestions: { queryFieldSuggestions: async () => ["Tagged Only", "person 3"] },
    } as unknown as IndexDatabase;

    const vocabulary = await loadSearchVocabulary(database);

    expect(vocabulary.people).toHaveLength(40);
    expect(vocabulary.people[0]).toEqual({ name: "Person 1", clusterId: "person-1" });
    expect(vocabulary.knownPeople).toHaveLength(56);
    expect(vocabulary.knownPeople).toContainEqual({
      name: "Person 55",
      clusterId: "person-55",
    });
    // A tag that repeats a named face adds nothing; a new one is kept, untied to a face.
    expect(vocabulary.knownPeople).toContainEqual({ name: "Tagged Only" });
  });
});
