import { describe, expect, it, jest } from "@jest/globals";
import type http from "node:http";
import type { ShareScope } from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "../indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

// A folder search has to show every match in that folder that the same search
// shows from the top of the library. Run through the request handler and a real
// database: the handler decides how many results show, the database what matches.

jest.unstable_mockModule("../imageAnalysis/imageAnalysisWorker.ts", () => ({
  embedText: async () => Float32Array.from([1, 0]),
  getImageSearchModelState: () => "ready",
  getImageSearchModelLoad: () => ({}),
}));
jest.unstable_mockModule("../audioProcessing/clapWorker.ts", () => ({
  embedTextWithClap: async () => Float32Array.from([1, 0]),
  getAudioSearchModelState: () => "ready",
  getAudioSearchModelLoad: () => ({}),
}));
const { searchRequestHandler } = await import("../requestHandlers/searchRequestHandler.ts");

const addPhoto = async (
  db: IndexDatabase,
  folder: string,
  fileName: string,
  similarity: number,
  description?: string,
) => {
  await db.files.addFile({
    folder,
    fileName,
    mimeType: "image/jpeg",
    description,
    exifProcessedAt: new Date(),
  });
  await db.analysis.saveImageEmbedding(
    `${folder}${fileName}`,
    Float32Array.from([similarity, Math.sqrt(1 - similarity ** 2)]),
  );
};

/**
 * Photos that all look about as much like the query as each other, 12 of them
 * under /2012/, and one elsewhere whose caption is the query's words.
 */
const addLibrary = async (db: IndexDatabase) => {
  for (let i = 0; i < 30; i++) await addPhoto(db, "/other/", `other${i}.jpg`, 0.2 + i * 0.005);
  for (let i = 0; i < 11; i++) await addPhoto(db, "/2012/11/", `cake${i}.jpg`, 0.3 + i * 0.005);
  await addPhoto(db, "/2012/08/", "cake.jpg", 0.31);
  await addPhoto(db, "/other/", "captioned.jpg", 0.3, "A birthday cake with candles");
};

type SearchBody = {
  items: Array<{ folder: string; fileName: string }>;
  total: number;
  noGoodMatch?: boolean;
};

const search = async (
  db: IndexDatabase,
  params: Record<string, string>,
  share: { shareFilter?: unknown; shareScope?: ShareScope<unknown> } = {},
) => {
  let body = "";
  const res = {
    writeHead: () => res,
    end: (chunk?: string) => {
      body += chunk ?? "";
      return res;
    },
  } as unknown as http.ServerResponse;
  const query = new URLSearchParams({ includeSubfolders: "true", limit: "200", ...params });
  await searchRequestHandler(
    { url: `/api/search?${query.toString()}`, headers: { host: "localhost" } } as never,
    res,
    { database: db, ...share },
  );
  const parsed = JSON.parse(body) as SearchBody;
  return { ...parsed, paths: parsed.items.map((item) => `${item.folder}${item.fileName}`) };
};

describe("searching inside a folder", () => {
  it("shows every match in the folder that a search of the whole library shows", async () => {
    await withTempDb(async (db) => {
      await addLibrary(db);

      const everywhere = await search(db, { q: "birthday cake" });
      const fromRoot = everywhere.paths.filter((path) => path.startsWith("/2012/"));
      expect(fromRoot).toHaveLength(12);

      const inFolder = await search(db, { q: "birthday cake", path: "2012/" });
      expect(inFolder.paths).toEqual(fromRoot);
      expect(inFolder.total).toBe(12);
      expect(inFolder.noGoodMatch).toBeUndefined();
    });
  });

  it("does the same when another filter narrows the search", async () => {
    await withTempDb(async (db) => {
      await addLibrary(db);
      const filter = JSON.stringify({ fileName: { startsWith: "cake" } });

      expect((await search(db, { q: "birthday cake", filter })).total).toBe(12);
      expect((await search(db, { q: "birthday cake", filter, path: "2012/11/" })).total).toBe(11);
    });
  });

  it("still shows only the closest few when nothing in the library matches", async () => {
    await withTempDb(async (db) => {
      await addLibrary(db);

      const everywhere = await search(db, { q: "purple elephant" });
      expect(everywhere).toMatchObject({ noGoodMatch: true, total: 8 });

      const inFolder = await search(db, { q: "purple elephant", path: "2012/" });
      expect(inFolder).toMatchObject({ noGoodMatch: true, total: 8 });
      expect(inFolder.paths).toEqual(
        expect.arrayContaining(everywhere.paths.filter((path) => path.startsWith("/2012/"))),
      );
    });
  });

  it("judges a visitor's search by what their link holds, not the rest of the library", async () => {
    await withTempDb(async (db) => {
      await addLibrary(db);
      const shareFilter = { folder: { folder: "/2012/", recursive: true } };

      // Only a photo outside the link is captioned; the answer must not say so.
      expect(
        await search(
          db,
          { q: "birthday cake", path: "2012/11/" },
          { shareFilter, shareScope: { filter: shareFilter } },
        ),
      ).toMatchObject({ noGoodMatch: true, total: 8 });
    });
  });

  it("shows a visitor of a shared search all the photos the link holds", async () => {
    await withTempDb(async (db) => {
      await addLibrary(db);
      const shareFilter = { folder: { folder: "/2012/", recursive: true } };
      const shareScope = {
        filter: shareFilter,
        semanticQuery: "birthday cake",
        searchResults: true,
      };

      const shared = await search(db, { q: "birthday cake" }, { shareFilter, shareScope });
      expect(shared.total).toBe(12);
      expect(shared.noGoodMatch).toBeUndefined();
    });
  });
});
