import { describe, it, expect, jest } from "@jest/globals";
import { placeTextFor } from "../places/placeNames.ts";
import type { FileRecord } from "./fileRecord.type.ts";
import { IndexDatabase } from "./indexDatabase.ts";
import { splitPath } from "./utils/pathUtils.ts";
import { withTempDb } from "./withTempDb.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const createRecord = (
  relativePath: string,
  overrides: Partial<FileRecord> = {},
): FileRecord => {
  const { folder, fileName } = splitPath(relativePath);
  return {
    folder,
    fileName,
    mimeType: relativePath.endsWith(".jpg") ? "image/jpeg" : "image/heic",
    ...overrides,
  };
};

describe("IndexDatabase", () => {
  it("adds and reads records", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(createRecord("sewing-threads.heic"));

      const record = await db.files.getFileRecord("sewing-threads.heic");

      expect(record?.folder).toBe("/");
      expect(record?.fileName).toBe("sewing-threads.heic");
      expect(record?.mimeType).toBe("image/heic");
    });
  });

  describe("updateUserMetadata", () => {
    it("sets and clears the star rating without touching other columns", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("photo.jpg", {
            exifProcessedAt: new Date(),
            cameraMake: "Canon",
          }),
        );

        expect(await db.files.updateUserMetadata("photo.jpg", { rating: 4 })).toBe(true);
        let record = await db.files.getFileRecord("photo.jpg");
        expect(record?.rating).toBe(4);
        // Unrelated EXIF columns are preserved.
        expect(record?.cameraMake).toBe("Canon");

        // 0 clears the rating back to unrated (NULL).
        await db.files.updateUserMetadata("photo.jpg", { rating: 0 });
        record = await db.files.getFileRecord("photo.jpg");
        expect(record?.rating ?? null).toBeNull();
      });
    });

    it("clamps ratings to 1–5 and dedupes/persists tags as JSON", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("tagged.jpg", { exifProcessedAt: new Date() }),
        );

        await db.files.updateUserMetadata("tagged.jpg", { rating: 9 });
        expect((await db.files.getFileRecord("tagged.jpg"))?.rating).toBe(5);

        await db.files.updateUserMetadata("tagged.jpg", {
          tags: ["beach", " sunset ", "beach", ""],
        });
        const record = await db.files.getFileRecord("tagged.jpg");
        expect(record?.tags).toEqual(["beach", "sunset"]);
      });
    });

    it("sets, trims, and clears the description without touching other columns", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("captioned.jpg", {
            exifProcessedAt: new Date(),
            description: "From EXIF",
            cameraMake: "Canon",
          }),
        );

        await db.files.updateUserMetadata("captioned.jpg", {
          description: "  My own caption  ",
        });
        let record = await db.files.getFileRecord("captioned.jpg");
        expect(record?.description).toBe("My own caption");
        expect(record?.cameraMake).toBe("Canon");

        // Empty/whitespace-only clears back to NULL, same convention as rating.
        await db.files.updateUserMetadata("captioned.jpg", { description: "   " });
        record = await db.files.getFileRecord("captioned.jpg");
        expect(record?.description ?? null).toBeNull();

        await db.files.updateUserMetadata("captioned.jpg", { description: null });
        record = await db.files.getFileRecord("captioned.jpg");
        expect(record?.description ?? null).toBeNull();
      });
    });

    it("returns false for a missing file", async () => {
      await withTempDb(async (db) => {
        await expect(
          db.files.updateUserMetadata("missing.jpg", { rating: 3 }),
        ).resolves.toBe(false);
      });
    });

    it("marks edited rows dirty for writeback and can list/clear them", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("a.jpg", { exifProcessedAt: new Date() }));
        await db.files.addFile(createRecord("b.jpg", { exifProcessedAt: new Date() }));

        // Only edited rows appear in the writeback queue.
        await db.files.updateUserMetadata("a.jpg", { rating: 5, tags: ["keeper"] });

        let pending = await db.files.getFilesPendingMetadataWriteback();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          path: "/a.jpg",
          rating: 5,
          tags: ["keeper"],
        });
        expect(typeof pending[0].dirtyAt).toBe("number");

        // Clearing the marker removes it from the queue without losing the edits.
        expect(await db.files.clearMetadataWriteback("a.jpg")).toBe(true);
        pending = await db.files.getFilesPendingMetadataWriteback();
        expect(pending).toHaveLength(0);
        const record = await db.files.getFileRecord("a.jpg");
        expect(record?.rating).toBe(5);
        expect(record?.tags).toEqual(["keeper"]);
      });
    });
  });

  it("moves files to a new path", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(createRecord("old/file.heic"));
      await db.files.moveFile("old/file.heic", "new/renamed.heic");

      const oldRecord = await db.files.getFileRecord("old/file.heic");
      const movedRecord = await db.files.getFileRecord("new/renamed.heic");

      expect(oldRecord).toBeUndefined();
      expect(movedRecord?.folder).toBe("/new/");
      expect(movedRecord?.fileName).toBe("renamed.heic");
    });
  });

  it("carries faces with a move and leaves everything in place when the move fails", async () => {
    await withTempDb(async (db, sqlite) => {
      await db.files.addFile(createRecord("old/file.heic"));
      await db.files.addFile(createRecord("taken/name.heic"));
      await sqlite.run("INSERT INTO faces (folder, fileName, clusterId) VALUES (?, ?, ?)", [
        "/old/",
        "file.heic",
        7,
      ]);
      const facePaths = () =>
        sqlite.all<{ folder: string; fileName: string }>("SELECT folder, fileName FROM faces");

      // The destination is already indexed, so the unique path index rejects
      // the move. Nothing may change, the face row included.
      await expect(db.files.moveFile("old/file.heic", "taken/name.heic")).rejects.toThrow();
      expect(await db.files.getFileRecord("old/file.heic")).toBeDefined();
      expect(await facePaths()).toEqual([{ folder: "/old/", fileName: "file.heic" }]);

      await expect(db.files.moveFile("old/file.heic", "new/renamed.heic")).resolves.toBe(true);
      expect(await facePaths()).toEqual([{ folder: "/new/", fileName: "renamed.heic" }]);
    });
  });

  it("returns false when moving a missing file", async () => {
    await withTempDb(async (db) => {
      await expect(db.files.moveFile("missing.jpg", "new/missing.jpg")).resolves.toBe(
        false,
      );
    });
  });

  it("clears processed markers on markFileForResync and keeps faces until re-detection", async () => {
    await withTempDb(async (db, sqlite) => {
      await db.files.addOrUpdateFileData("edited.jpg", {
        sizeInBytes: 1234,
        dateTaken: new Date("2026-07-01T00:00:00Z"),
        infoProcessedAt: new Date().toISOString(),
        exifProcessedAt: new Date().toISOString(),
        facesProcessedAt: new Date().toISOString(),
        embeddingProcessedAt: new Date().toISOString(),
      });
      await db.faces.saveFaceDetectionResult("edited.jpg", [
        {
          box: { x: 0, y: 0, width: 10, height: 10 },
          confidence: 0.9,
          embedding: new Float64Array([0.1, 0.2, 0.3]),
        },
      ]);

      await expect(db.files.markFileForResync("edited.jpg")).resolves.toBe(true);

      const record = await db.files.getFileRecord("edited.jpg");
      // Processing markers reset so the pipeline reprocesses from scratch.
      expect(record?.infoProcessedAt ?? null).toBeNull();
      expect(record?.exifProcessedAt ?? null).toBeNull();
      expect(record?.facesProcessedAt ?? null).toBeNull();
      expect(record?.embeddingProcessedAt ?? null).toBeNull();
      // Value columns are left in place until reprocessing overwrites them.
      expect(record?.dateTaken).toEqual(new Date("2026-07-01T00:00:00Z"));
      // Faces stay until the re-detection replaces them.
      const before = await db.faces.getFacesForFile("edited.jpg");
      expect(before).toHaveLength(1);
      await sqlite.run(
        "INSERT INTO faceVerdicts (faceId, personId, verdict, decidedAt) VALUES (?, 5, 'confirmed', 1)",
        [before[0].id],
      );
      const verdicts = () =>
        sqlite.all<{ faceId: number }>("SELECT faceId FROM faceVerdicts");

      // The same face found again keeps its row (and so its verdicts and cluster).
      await db.faces.saveFaceDetectionResult("edited.jpg", [
        {
          box: { x: 0.01, y: 0, width: 10, height: 10 },
          confidence: 0.95,
          embedding: new Float64Array([0.1, 0.2, 0.31]),
        },
      ]);
      const again = await db.faces.getFacesForFile("edited.jpg");
      expect(again.map((face) => face.id)).toEqual(before.map((face) => face.id));
      expect(again[0].confidence).toBeCloseTo(0.95, 5);
      expect(await verdicts()).toEqual([{ faceId: before[0].id }]);

      // A different person in the same place is a new face.
      await db.faces.saveFaceDetectionResult("edited.jpg", [
        {
          box: { x: 0, y: 0, width: 10, height: 10 },
          confidence: 0.9,
          embedding: new Float64Array([0.3, -0.2, -0.1]),
        },
      ]);
      const replaced = await db.faces.getFacesForFile("edited.jpg");
      expect(replaced).toHaveLength(1);
      expect(replaced[0].confidence).toBeCloseTo(0.9, 5);
      // The old face's verdict went with it, so a reused row id can't inherit it.
      expect(await verdicts()).toEqual([]);
    });
  });

  it("keeps a re-synced video's transcript until a new one is saved", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile({
        folder: "/v/",
        fileName: "talk.mp4",
        mimeType: "video/mp4",
        audioCodec: "aac",
        exifProcessedAt: new Date(),
      });
      const old = [{ start: 0, end: 2, text: "the old words" }];
      await db.analysis.saveAudioTranscription("v/talk.mp4", old);
      expect(await db.analysis.getFilesNeedingAudioTranscription()).toEqual([]);

      await db.files.markFileForResync("v/talk.mp4");
      await db.files.addOrUpdateFileData("v/talk.mp4", { exifProcessedAt: new Date() });
      expect(await db.analysis.getFilesNeedingAudioTranscription()).toMatchObject([
        { relativePath: "/v/talk.mp4" },
      ]);
      expect(await db.analysis.getAudioSegments("v/talk.mp4")).toEqual(old);

      // Whisper fails: the old transcript is still there, and still found.
      await db.analysis.saveAudioTranscriptionError("v/talk.mp4");
      expect(await db.analysis.getAudioSegments("v/talk.mp4")).toEqual(old);
      expect(await db.analysis.audioTranscriptSearch("words", {}, 10)).toHaveLength(1);

      // It works later: the new one takes its place.
      const fresh = [{ start: 0, end: 3, text: "something new" }];
      await db.analysis.saveAudioTranscription("v/talk.mp4", fresh);
      expect(await db.analysis.getAudioSegments("v/talk.mp4")).toEqual(fresh);
      expect(await db.analysis.audioTranscriptSearch("words", {}, 10)).toEqual([]);
    });
  });

  it("returns false when marking a missing file for resync", async () => {
    await withTempDb(async (db) => {
      await expect(db.files.markFileForResync("missing.jpg")).resolves.toBe(false);
    });
  });

  it("merges updates in addOrUpdateFileData", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(createRecord("img.jpg"));
      await db.files.addOrUpdateFileData("img.jpg", {
        infoProcessedAt: "2026-01-01T00:00:00.000Z",
        sizeInBytes: 123,
        exifProcessedAt: "2026-01-02T00:00:00.000Z",
        cameraMake: "Canon",
        locationLatitude: 40.7,
      });

      const record = await db.files.getFileRecord("img.jpg");

      expect(record?.sizeInBytes).toBe(123);
      expect(record?.cameraMake).toBe("Canon");
      expect(record?.locationLatitude).toBeCloseTo(40.7, 3);
      expect(record?.mimeType).toBe("image/jpeg");
    });
  });

  it("persists and returns livePhotoVideoFileName in queried metadata", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(createRecord("live/photo.heic", { mimeType: "image/heic" }));
      await db.files.addOrUpdateFileData("live/photo.heic", {
        exifProcessedAt: "2026-01-05T00:00:00.000Z",
        livePhotoVideoFileName: "photo.MOV",
      });

      const record = await db.files.getFileRecord("live/photo.heic");
      expect(record?.livePhotoVideoFileName).toBe("photo.MOV");

      const result = await db.queryFiles({
        filter: {},
        metadata: ["livePhotoVideoFileName"],
        pageSize: 10,
        page: 1,
      });

      expect(result.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            folder: "/live/",
            fileName: "photo.heic",
            livePhotoVideoFileName: "photo.MOV",
          }),
        ]),
      );
    });
  });

  it("tracks missing metadata counters", async () => {
    await withTempDb(async (db) => {
      await db.files.addPaths(["a.jpg", "b.mp4", "doc.txt"]);

      expect(await db.stats.countAllEntries()).toBe(3);
      expect(await db.stats.countMediaEntries()).toBe(2);
      expect(await db.stats.countImageEntries()).toBe(1);
      expect(await db.stats.countMissingInfo()).toBe(3);
      expect(await db.stats.countMissingDateTaken()).toBe(2);
    });
  });

  it("returns records needing metadata updates", async () => {
    await withTempDb(async (db) => {
      await db.files.addPaths(["a.jpg", "b.mp4"]);
      await db.files.addOrUpdateFileData("a.jpg", {
        exifProcessedAt: "2026-01-01T00:00:00.000Z",
      });

      const needingExif = await db.tasks.getFilesNeedingMetadataUpdate("exif", 10);

      expect(needingExif.map((f) => f.relativePath)).toContain("/b.mp4");
      expect(needingExif.map((f) => f.relativePath)).not.toContain("/a.jpg");
    });
  });

  it("only returns face tasks after EXIF processing is complete", async () => {
    await withTempDb(async (db) => {
      await db.files.addPaths(["no-exif.jpg", "with-exif.jpg"]);
      await db.files.addOrUpdateFileData("with-exif.jpg", {
        exifProcessedAt: "2026-01-01T00:00:00.000Z",
      });

      const needingFaces = await db.tasks.getFilesNeedingMetadataUpdate("faces", 10);

      expect(needingFaces.map((f) => f.relativePath)).toEqual(["/with-exif.jpg"]);
    });
  });

  it("prioritizes unattempted face scans ahead of failed ones", async () => {
    await withTempDb(async (db) => {
      await db.files.addPaths(["fresh.jpg", "failed.jpg"]);
      await db.files.addOrUpdateFileData("fresh.jpg", {
        exifProcessedAt: "2026-01-01T00:00:00.000Z",
      });
      await db.files.addOrUpdateFileData("failed.jpg", {
        exifProcessedAt: "2026-01-01T00:00:00.000Z",
        facesLastErrorAt: "2026-01-02T00:00:00.000Z",
      });

      const needingFaces = await db.tasks.getFilesNeedingMetadataUpdate("faces", 10);

      expect(needingFaces.map((f) => f.relativePath)).toEqual([
        "/fresh.jpg",
        "/failed.jpg",
      ]);
    });
  });

  it("returns most recent exif processed entry", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(
        createRecord("older.jpg", { exifProcessedAt: "2026-01-01T00:00:00.000Z" }),
      );
      await db.files.addFile(
        createRecord("newer.jpg", { exifProcessedAt: "2026-01-03T00:00:00.000Z" }),
      );

      const latest = await db.stats.getMostRecentExifProcessedEntry();

      expect(latest?.folder).toBe("/");
      expect(latest?.fileName).toBe("newer.jpg");
      expect(latest?.completedAt).toBe("2026-01-03T00:00:00.000Z");
    });
  });

  it("returns queryFiles results sorted newest-first by dateTaken, falling back to created", async () => {
    await withTempDb(async (db) => {
      const oldest = new Date("2022-01-01T00:00:00.000Z");
      const middle = new Date("2023-06-15T00:00:00.000Z");
      const newest = new Date("2024-12-31T00:00:00.000Z");
      const noDate = new Date("2021-01-01T00:00:00.000Z");
      const exifAt = "2026-01-01T00:00:00.000Z";
      const infoAt = "2026-01-01T00:00:00.000Z";

      await db.files.addFile(
        createRecord("middle.jpg", { exifProcessedAt: exifAt, dateTaken: middle }),
      );
      await db.files.addFile(
        createRecord("oldest.jpg", { exifProcessedAt: exifAt, dateTaken: oldest }),
      );
      await db.files.addFile(
        createRecord("newest.jpg", { exifProcessedAt: exifAt, dateTaken: newest }),
      );
      // No dateTaken — should fall back to created for sort position
      await db.files.addFile(
        createRecord("nodateTaken.jpg", {
          infoProcessedAt: infoAt,
          created: noDate,
          modified: noDate,
        }),
      );

      const result = await db.queryFiles({
        filter: {},
        metadata: ["dateTaken"],
        pageSize: 10,
        page: 1,
      });

      expect(result.items.map((i) => i.fileName)).toEqual([
        "newest.jpg",
        "middle.jpg",
        "oldest.jpg",
        "nodateTaken.jpg",
      ]);
    });
  });

  it("sorts oldest-first when sort is date ascending, keeping undated items last", async () => {
    await withTempDb(async (db) => {
      const exifAt = "2026-01-01T00:00:00.000Z";
      await db.files.addFile(
        createRecord("middle.jpg", {
          exifProcessedAt: exifAt,
          dateTaken: new Date("2023-06-15T00:00:00.000Z"),
        }),
      );
      await db.files.addFile(
        createRecord("oldest.jpg", {
          exifProcessedAt: exifAt,
          dateTaken: new Date("2022-01-01T00:00:00.000Z"),
        }),
      );
      await db.files.addFile(
        createRecord("newest.jpg", {
          exifProcessedAt: exifAt,
          dateTaken: new Date("2024-12-31T00:00:00.000Z"),
        }),
      );
      await db.files.addFile(createRecord("undated.jpg", { exifProcessedAt: exifAt }));

      const result = await db.queryFiles({
        filter: {},
        metadata: ["dateTaken"],
        pageSize: 10,
        page: 1,
        sort: { field: "date", direction: "asc" },
      });

      expect(result.items.map((i) => i.fileName)).toEqual([
        "oldest.jpg",
        "middle.jpg",
        "newest.jpg",
        "undated.jpg",
      ]);
    });
  });

  it("sorts by rating with unrated files always last, in both directions", async () => {
    await withTempDb(async (db) => {
      const exifAt = "2026-01-01T00:00:00.000Z";
      await db.files.addFile(
        createRecord("five.jpg", { exifProcessedAt: exifAt, rating: 5 }),
      );
      await db.files.addFile(
        createRecord("three.jpg", { exifProcessedAt: exifAt, rating: 3 }),
      );
      await db.files.addFile(
        createRecord("one.jpg", { exifProcessedAt: exifAt, rating: 1 }),
      );
      await db.files.addFile(createRecord("unrated.jpg", { exifProcessedAt: exifAt }));

      const desc = await db.queryFiles({
        filter: {},
        metadata: ["rating"],
        pageSize: 10,
        page: 1,
        sort: { field: "rating", direction: "desc" },
      });
      expect(desc.items.map((i) => i.fileName)).toEqual([
        "five.jpg",
        "three.jpg",
        "one.jpg",
        "unrated.jpg",
      ]);

      const asc = await db.queryFiles({
        filter: {},
        metadata: ["rating"],
        pageSize: 10,
        page: 1,
        sort: { field: "rating", direction: "asc" },
      });
      expect(asc.items.map((i) => i.fileName)).toEqual([
        "one.jpg",
        "three.jpg",
        "five.jpg",
        "unrated.jpg",
      ]);
    });
  });

  it("keeps missing date fields nullish in query results", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(
        createRecord("no-dates.jpg", { exifProcessedAt: "2026-01-01T00:00:00.000Z" }),
      );

      const result = await db.queryFiles({
        filter: {},
        metadata: ["created", "modified", "dateTaken"],
        pageSize: 10,
        page: 1,
      });

      const row = result.items.find((item) => item.fileName === "no-dates.jpg");

      expect(row).toBeDefined();
      expect(row?.created).toBeUndefined();
      expect(row?.modified).toBeUndefined();
      expect(row?.dateTaken).toBeUndefined();
    });
  });

  it("sorts all-null date items deterministically by path", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(createRecord("z-last.jpg"));
      await db.files.addFile(createRecord("a-first.jpg"));

      const result = await db.queryFiles({
        filter: {},
        metadata: ["dateTaken"],
        pageSize: 10,
        page: 1,
      });

      expect(result.items.map((item) => item.fileName)).toEqual([
        "a-first.jpg",
        "z-last.jpg",
      ]);
    });
  });

  it("returns immediate child folders with counts scoped to the filter", async () => {
    await withTempDb(async (db) => {
      const exifProcessedAt = "2026-01-01T00:00:00.000Z";
      await db.files.addFile(
        createRecord("trips/a.jpg", {
          rating: 5,
          mimeType: "image/jpeg",
          exifProcessedAt,
        }),
      );
      await db.files.addFile(
        createRecord("trips/2024/b.mp4", {
          rating: 5,
          mimeType: "video/mp4",
          exifProcessedAt,
        }),
      );
      await db.files.addFile(
        createRecord("family/c.mp4", {
          rating: 3,
          mimeType: "video/mp4",
          exifProcessedAt,
        }),
      );
      await db.files.addFile(
        createRecord("family/2020/d.mp4", {
          rating: 5,
          mimeType: "video/mp4",
          exifProcessedAt,
        }),
      );

      await expect(db.stats.getFolders("/", {})).resolves.toEqual([
        { name: "family", count: 2 },
        { name: "trips", count: 2 },
      ]);

      await expect(
        db.stats.getFolders("/", {
          rating: { min: 4 },
        }),
      ).resolves.toEqual([
        { name: "family", count: 1 },
        { name: "trips", count: 2 },
      ]);

      await expect(
        db.stats.getFolders("/family/", { rating: { min: 5 } }),
      ).resolves.toEqual([{ name: "2020", count: 1 }]);
    });
  });

  describe("face detection persistence", () => {
    const makeEmbedding = (seed: number) => {
      const arr = new Float64Array(128);
      for (let i = 0; i < arr.length; i += 1) {
        arr[i] = Math.sin(seed + i) * 0.1;
      }
      return arr;
    };

    it("round-trips face rows including float64 embedding values", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("portraits/two.jpg"));

        const embedding1 = makeEmbedding(1);
        const embedding2 = makeEmbedding(2);
        await db.faces.saveFaceDetectionResult(
          "portraits/two.jpg",
          [
            {
              box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
              confidence: 0.91,
              embedding: embedding1,
            },
            {
              box: { x: 0.5, y: 0.6, width: 0.1, height: 0.1 },
              confidence: 0.77,
              embedding: embedding2,
            },
          ],
          new Date("2026-03-15T12:00:00.000Z"),
        );

        const rows = await db.faces.getFacesForFile("portraits/two.jpg");

        expect(rows).toHaveLength(2);
        expect(rows[0]?.box).toEqual({ x: 0.25, y: 0.4, width: 0.3, height: 0.4 });
        expect(rows[1]?.box).toEqual({ x: 0.55, y: 0.65, width: 0.1, height: 0.1 });
        expect(rows[0]?.confidence).toBeCloseTo(0.91, 5);
        expect(rows[0]?.personId).toBeNull();
        expect(rows[0]?.detectedAt).toBe(new Date("2026-03-15T12:00:00.000Z").getTime());
        expect(rows[0]?.embedding).toBeInstanceOf(Float64Array);
        expect(rows[0]?.embedding.length).toBe(128);
        // Embeddings are stored int8-quantized and unit-normalized, so a
        // round trip preserves *direction*, not the original components. Every
        // consumer (clustering, identify) compares by cosine, which is exactly
        // what direction determines — see embeddingCodec.ts.
        const cosine = (a: Float64Array, b: Float64Array): number => {
          let dot = 0;
          let magA = 0;
          let magB = 0;
          for (let i = 0; i < a.length; i += 1) {
            dot += a[i] * b[i];
            magA += a[i] * a[i];
            magB += b[i] * b[i];
          }
          return dot / (Math.sqrt(magA) * Math.sqrt(magB));
        };
        expect(cosine(rows[0].embedding, Float64Array.from(embedding1))).toBeGreaterThan(
          0.9999,
        );
        expect(cosine(rows[1].embedding, Float64Array.from(embedding2))).toBeGreaterThan(
          0.9999,
        );
        // ...and the two faces stay distinguishable from each other.
        expect(cosine(rows[0].embedding, Float64Array.from(embedding2))).toBeLessThan(
          0.9999,
        );

        const record = await db.files.getFileRecord("portraits/two.jpg");
        expect(record?.facesProcessedAt).toBe("2026-03-15T12:00:00.000Z");
      });
    });

    it("stores an empty face list as scanned-no-faces", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("empty.jpg"));
        await db.faces.saveFaceDetectionResult(
          "empty.jpg",
          [],
          new Date("2026-04-01T00:00:00.000Z"),
        );

        const rows = await db.faces.getFacesForFile("empty.jpg");
        expect(rows).toEqual([]);

        const record = await db.files.getFileRecord("empty.jpg");
        expect(record?.facesProcessedAt).toBe("2026-04-01T00:00:00.000Z");
      });
    });

    it("saves EXIF regions into face rows and keeps person ids stable by name", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("metadata-faces.jpg"));

        await db.faces.saveFacesFromMetadataRegions("metadata-faces.jpg", [
          {
            name: "Scott",
            area: { x: 0.2, y: 0.3, width: 0.1, height: 0.1 },
          },
          {
            name: "Scott",
            area: { x: 0.6, y: 0.4, width: 0.15, height: 0.15 },
          },
          {
            name: "Taylor",
            area: { x: 0.7, y: 0.7, width: 0.12, height: 0.12 },
          },
        ]);

        const rows = await db.faces.getFacesForFile("metadata-faces.jpg");
        expect(rows).toHaveLength(3);
        expect(rows[0]?.box).toEqual({ x: 0.2, y: 0.3, width: 0.1, height: 0.1 });
        expect(rows[1]?.box).toEqual({ x: 0.6, y: 0.4, width: 0.15, height: 0.15 });
        expect(rows[2]?.box).toEqual({ x: 0.7, y: 0.7, width: 0.12, height: 0.12 });
        expect(rows[0]?.embedding.length).toBe(0);
        expect(rows[0]?.personId).toBe(rows[1]?.personId);
        expect(rows[0]?.personId).not.toBe(rows[2]?.personId);
      });
    });

    it("replaces previously-saved face rows on re-scan", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("rescan.jpg"));

        await db.faces.saveFaceDetectionResult("rescan.jpg", [
          {
            box: { x: 0, y: 0, width: 0.1, height: 0.1 },
            confidence: 0.5,
            embedding: makeEmbedding(10),
          },
        ]);
        expect(await db.faces.getFacesForFile("rescan.jpg")).toHaveLength(1);

        await db.faces.saveFaceDetectionResult("rescan.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.8,
            embedding: makeEmbedding(20),
          },
          {
            box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: makeEmbedding(30),
          },
        ]);

        const rows = await db.faces.getFacesForFile("rescan.jpg");
        expect(rows).toHaveLength(2);
        expect(rows[0]?.confidence).toBeCloseTo(0.8, 5);
        expect(rows[1]?.confidence).toBeCloseTo(0.9, 5);
      });
    });

    it("computes photoQualityScore from detected faces' attributes, worst face wins", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("quality/group.jpg"));

        await db.faces.saveFaceDetectionResult("quality/group.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
            attributes: { smile: 1, eyesOpen: 1, focus: 1, exposure: 1 },
          },
          {
            // The one blinking/blurry face in the group should set the
            // photo's score, not be averaged away by the good face above.
            box: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
            attributes: { smile: 0.2, eyesOpen: 0.1, focus: 0.1, exposure: 0.1 },
          },
        ]);

        const record = await db.files.getFileRecord("quality/group.jpg");
        expect(record?.photoQualityScore).toBeCloseTo(0.125, 5);
      });
    });

    it("leaves photoQualityScore null when no face has been scored", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("quality/unscored.jpg"));

        await db.faces.saveFaceDetectionResult("quality/unscored.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
            // No `attributes` at all — detection ran without the attribute pass.
          },
        ]);

        const record = await db.files.getFileRecord("quality/unscored.jpg");
        expect(record?.photoQualityScore).toBeUndefined();
      });
    });

    it("resets photoQualityScore to null when a re-scan replaces scored faces with unscored ones", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("quality/rescan.jpg"));

        await db.faces.saveFaceDetectionResult("quality/rescan.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
            attributes: { smile: 0.9, eyesOpen: 0.9, focus: 0.9, exposure: 0.9 },
          },
        ]);
        expect(
          (await db.files.getFileRecord("quality/rescan.jpg"))?.photoQualityScore,
        ).toBeCloseTo(0.9, 5);

        // A re-scan without attributes replaces the old (scored) face with a
        // fresh unscored one — the stale score must not survive it.
        await db.faces.saveFaceDetectionResult("quality/rescan.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
          },
        ]);
        expect(
          (await db.files.getFileRecord("quality/rescan.jpg"))?.photoQualityScore,
        ).toBeUndefined();
      });
    });

    it("recomputes photoQualityScore via the attribute backfill path (saveFaceAttributes)", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("quality/backfill.jpg"));

        // Simulates a face detected before the attribute feature existed:
        // no attributes yet, so no quality signal.
        await db.faces.saveFaceDetectionResult("quality/backfill.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
            confidence: 0.9,
            embedding: new Float64Array(128),
          },
        ]);
        expect(
          (await db.files.getFileRecord("quality/backfill.jpg"))?.photoQualityScore,
        ).toBeUndefined();

        const faces = await db.faces.getFaceBoxesForAttributes("quality/backfill.jpg");
        expect(faces).toHaveLength(1);

        await db.faces.saveFaceAttributes([
          {
            id: faces[0].id,
            attributes: { smile: 0.4, eyesOpen: 0.6, focus: 0.8, exposure: 0.6 },
          },
        ]);

        const record = await db.files.getFileRecord("quality/backfill.jpg");
        expect(record?.photoQualityScore).toBeCloseTo(0.6, 5);
      });
    });

    it("sorts by quality with unscored files always last, in both directions", async () => {
      await withTempDb(async (db) => {
        const withScore = async (name: string, score: number) => {
          await db.files.addFile(createRecord(name));
          await db.faces.saveFaceDetectionResult(name, [
            {
              box: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
              confidence: 0.9,
              embedding: new Float64Array(128),
              attributes: {
                smile: score,
                eyesOpen: score,
                focus: score,
                exposure: score,
              },
            },
          ]);
        };

        await withScore("quality/high.jpg", 0.9);
        await withScore("quality/mid.jpg", 0.5);
        await withScore("quality/low.jpg", 0.1);
        await db.files.addFile(createRecord("quality/none.jpg"));

        const desc = await db.queryFiles({
          filter: {},
          metadata: ["photoQualityScore"],
          pageSize: 10,
          page: 1,
          sort: { field: "quality", direction: "desc" },
        });
        expect(desc.items.map((i) => i.fileName)).toEqual([
          "high.jpg",
          "mid.jpg",
          "low.jpg",
          "none.jpg",
        ]);

        const asc = await db.queryFiles({
          filter: {},
          metadata: ["photoQualityScore"],
          pageSize: 10,
          page: 1,
          sort: { field: "quality", direction: "asc" },
        });
        expect(asc.items.map((i) => i.fileName)).toEqual([
          "low.jpg",
          "mid.jpg",
          "high.jpg",
          "none.jpg",
        ]);
      });
    });

    it("reports missingFaceDetection in status counts and clears it after save", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("a.jpg"));
        await db.files.addFile(createRecord("b.jpg"));

        const before = await db.stats.getStatusCounts();
        expect(before.imageEntries).toBe(2);
        expect(before.missingFaceDetection).toBe(2);

        await db.faces.saveFaceDetectionResult("a.jpg", []);

        const after = await db.stats.getStatusCounts();
        expect(after.missingFaceDetection).toBe(1);
      });
    });

    it("clusters face vectors and picks a center-like representative", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(createRecord("people/a-1.jpg", { dimensionsWidth: 2000 }));
        await db.files.addFile(createRecord("people/a-2.jpg", { dimensionsWidth: 2000 }));
        await db.files.addFile(createRecord("people/a-3.jpg", { dimensionsWidth: 2000 }));
        await db.files.addFile(createRecord("people/b-1.jpg", { dimensionsWidth: 2000 }));

        await db.faces.saveFaceDetectionResult("people/a-1.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/a-2.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0.98, 0.05, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/a-3.jpg", [
          {
            box: { x: 0.3, y: 0.3, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0.97, 0.06, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/b-1.jpg", [
          {
            box: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0, 1, 0]),
          },
        ]);

        // Test queryFaceClusters returns summaries without faces.
        // Clusters with fewer than MIN_FACE_CLUSTER_SIZE (2) faces are excluded,
        // so the b-cluster (1 face) is filtered out.
        const result = await db.faceClusters.queryFaceClusters({ filter: {} });

        expect(result.totalFaces).toBe(3);
        expect(result.totalClusters).toBe(1);
        expect(result.clusters[0]?.count).toBe(3);
        expect(result.clusters[0]?.representative.path).toBe("/people/a-1.jpg");
        // Summaries should not have faces
        expect(result.clusters[0]?.faces).toBeUndefined();

        // Test getFaceClusterDetail returns full cluster with faces
        const detailResult = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: result.clusters[0].id,
        });

        expect(detailResult.cluster).not.toBeNull();
        expect(detailResult.cluster?.faces).toHaveLength(3);
        expect(detailResult.cluster?.id).toBe(result.clusters[0].id);
      });
    });

    it("keeps low-confidence detections out of clusters (garbage-cluster gate)", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          const magnitude = Math.hypot(...values) || 1;
          values.forEach((value, index) => {
            arr[index] = value / magnitude;
          });
          return arr;
        };

        // Three detections with an identical embedding: without the gate they
        // would all land in one cluster (count 3). The third is below the
        // confidence floor, so it must be excluded — leaving a cluster of 2.
        const embedding = unit([1, 0, 0]);
        await db.files.addFile(createRecord("gate/a-1.jpg", { dimensionsWidth: 2000 }));
        await db.files.addFile(createRecord("gate/a-2.jpg", { dimensionsWidth: 2000 }));
        await db.files.addFile(createRecord("gate/low.jpg", { dimensionsWidth: 2000 }));

        await db.faces.saveFaceDetectionResult("gate/a-1.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding,
          },
        ]);
        await db.faces.saveFaceDetectionResult("gate/a-2.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding,
          },
        ]);
        await db.faces.saveFaceDetectionResult("gate/low.jpg", [
          {
            box: { x: 0.3, y: 0.3, width: 0.2, height: 0.2 },
            confidence: 0.5,
            embedding,
          },
        ]);

        const result = await db.faceClusters.queryFaceClusters({ filter: {} });
        expect(result.totalClusters).toBe(1);
        expect(result.clusters[0]?.count).toBe(2);

        // The low-confidence face is excluded from clustering, not deleted.
        expect(await db.faces.getFacesForFile("gate/low.jpg")).toHaveLength(1);
      });
    });

    it("refreshes drifted clusters so the representative tracks the centroid, not the seed", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          const magnitude = Math.hypot(...values) || 1;
          values.forEach((value, index) => {
            arr[index] = value / magnitude;
          });
          return arr;
        };

        // Seed the cluster at angle 0, then fold in nine faces at 45°. Each new
        // face stays within the 0.62 threshold of the running mean, so they all
        // join one cluster while dragging the centroid off the seed toward 45°.
        const seedVec = unit([1, 0]);
        const nearVec = unit([1, 1]);

        await db.files.addFile(createRecord("drift/seed.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("drift/seed.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: seedVec,
          },
        ]);
        for (let i = 0; i < 9; i += 1) {
          const path = `drift/near-${i}.jpg`;
          await db.files.addFile(createRecord(path, { dimensionsWidth: 2000 }));
          await db.faces.saveFaceDetectionResult(path, [
            {
              box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
              confidence: 0.9,
              embedding: nearVec,
            },
          ]);
        }

        // Before refresh: the seed's stored similarity is a trivial 1.0 (it was
        // scored against its own centroid), so it wins as representative even
        // though the centroid has moved onto the near faces.
        const before = await db.faceClusters.queryFaceClusters({ filter: {} });
        expect(before.clusters).toHaveLength(1);
        expect(before.clusters[0]?.count).toBe(10);
        expect(before.clusters[0]?.representative.path).toBe("/drift/seed.jpg");

        const refreshed = await db.faceClusters.refreshStaleClusterSimilarities();
        expect(refreshed).toBe(1);

        // After refresh: rescored against the current centroid, a near face
        // (cosine ~1.0) outranks the seed (cosine ~0.71).
        const after = await db.faceClusters.queryFaceClusters({ filter: {} });
        expect(after.clusters[0]?.count).toBe(10);
        expect(after.clusters[0]?.representative.path).not.toBe("/drift/seed.jpg");
        expect(after.clusters[0]?.representative.path).toMatch(/^\/drift\/near-\d\.jpg$/);

        // A second refresh with no further growth is a no-op.
        await expect(db.faceClusters.refreshStaleClusterSimilarities()).resolves.toBe(0);
      });
    });

    it("rescores a merged sub-cluster's seed against the person centroid so it stops dominating", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          const magnitude = Math.hypot(...values) || 1;
          values.forEach((value, index) => {
            arr[index] = value / magnitude;
          });
          return arr;
        };

        // Build a drifted main cluster: a seed at 0° plus nine faces at 45°,
        // then refresh so its representative is a near face (~0.997) rather than
        // the seed. Every stored similarity is now strictly below 1.0.
        const seedVec = unit([1, 0, 0]);
        const nearVec = unit([1, 1, 0]);
        await db.files.addFile(createRecord("main/seed.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("main/seed.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: seedVec,
          },
        ]);
        for (let i = 0; i < 9; i += 1) {
          const path = `main/near-${i}.jpg`;
          await db.files.addFile(createRecord(path, { dimensionsWidth: 2000 }));
          await db.faces.saveFaceDetectionResult(path, [
            {
              box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
              confidence: 0.9,
              embedding: nearVec,
            },
          ]);
        }
        await expect(db.faceClusters.refreshStaleClusterSimilarities()).resolves.toBe(1);

        // A tiny sub-cluster on an orthogonal axis: it never joins main (so it
        // stays separate), and its seed keeps the artificial clusterSimilarity of
        // 1.0. Two faces so it clears the single-face hidden-cluster floor.
        await db.files.addFile(createRecord("bg/seed.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("bg/seed.jpg", [
          {
            box: { x: 0.5, y: 0.5, width: 0.03, height: 0.03 },
            confidence: 0.9,
            embedding: unit([0, 0, 1]),
          },
        ]);
        await db.files.addFile(createRecord("bg/second.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("bg/second.jpg", [
          {
            box: { x: 0.5, y: 0.5, width: 0.03, height: 0.03 },
            confidence: 0.9,
            embedding: unit([0, 0.02, 1]),
          },
        ]);

        const before = await db.faceClusters.queryFaceClusters({ filter: {} });
        const main = before.clusters.find((c) =>
          c.representative.path.startsWith("/main/"),
        );
        const bg = before.clusters.find((c) => c.representative.path.startsWith("/bg/"));
        expect(main).toBeDefined();
        expect(bg).toBeDefined();

        await expect(db.faceClusters.mergeClusters(bg!.id, main!.id)).resolves.toBe(true);

        // The bg seed's 1.0 (scored against its own centroid) would otherwise
        // outrank main's best (~0.997) and become the person's representative and
        // first detail face. After rescore-on-merge the bg faces are scored
        // against main's centroid (~0) and drop to the back.
        const detail = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: main!.id,
        });
        expect(detail.cluster?.representative.path).toMatch(/^\/main\/near-\d\.jpg$/);
        expect(detail.cluster?.faces[0]?.path).toMatch(/^\/main\//);
        const paths = detail.cluster?.faces.map((f) => f.path) ?? [];
        expect(paths).toEqual(expect.arrayContaining(["/bg/seed.jpg", "/bg/second.jpg"]));
        // Both bg faces rank behind every main face.
        expect(paths.slice(-2).every((p) => p.startsWith("/bg/"))).toBe(true);
      });
    });

    it("exactCluster scopes a merged sub-cluster's own faces instead of the whole merged person (feedback #105)", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          const magnitude = Math.hypot(...values) || 1;
          values.forEach((value, index) => {
            arr[index] = value / magnitude;
          });
          return arr;
        };

        await db.files.addFile(createRecord("main2/a.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("main2/a.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.files.addFile(createRecord("main2/b.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("main2/b.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0.01, 0]),
          },
        ]);

        await db.files.addFile(createRecord("bg2/seed.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("bg2/seed.jpg", [
          {
            box: { x: 0.5, y: 0.5, width: 0.03, height: 0.03 },
            confidence: 0.9,
            embedding: unit([0, 0, 1]),
          },
        ]);
        await db.files.addFile(createRecord("bg2/second.jpg", { dimensionsWidth: 2000 }));
        await db.faces.saveFaceDetectionResult("bg2/second.jpg", [
          {
            box: { x: 0.5, y: 0.5, width: 0.03, height: 0.03 },
            confidence: 0.9,
            embedding: unit([0, 0.02, 1]),
          },
        ]);

        const before = await db.faceClusters.queryFaceClusters({ filter: {} });
        const main = before.clusters.find((c) =>
          c.representative.path.startsWith("/main2/"),
        );
        const bg = before.clusters.find((c) => c.representative.path.startsWith("/bg2/"));
        expect(main).toBeDefined();
        expect(bg).toBeDefined();

        await expect(db.faceClusters.mergeClusters(bg!.id, main!.id)).resolves.toBe(true);

        // Without exactCluster, asking for the merged-away sub-cluster's id
        // resolves up to the canonical person and returns every face.
        const merged = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: bg!.id,
        });
        expect(merged.cluster?.faces).toHaveLength(4);

        // With exactCluster, the same id returns only its own two faces.
        const exact = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: bg!.id,
          exactCluster: true,
        });
        const exactPaths = (exact.cluster?.faces ?? []).map((f) => f.path).sort();
        expect(exactPaths).toEqual(["/bg2/second.jpg", "/bg2/seed.jpg"]);
        expect(exact.cluster?.count).toBe(2);
      });
    });

    it("stores person names on the face cluster record and returns them in people queries", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/named-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/named-2.jpg", { dimensionsWidth: 2000 }),
        );

        await db.faces.saveFaceDetectionResult("people/named-1.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/named-2.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0.99, 0.01, 0]),
          },
        ]);

        const initial = await db.faceClusters.queryFaceClusters({ filter: {} });
        const clusterId = initial.clusters[0]?.id;

        expect(clusterId).toBeDefined();
        await expect(db.faceClusters.renameCluster(clusterId, "Taylor")).resolves.toBe(
          true,
        );

        const renamed = await db.faceClusters.queryFaceClusters({ filter: {} });
        expect(renamed.clusters[0]?.name).toBe("Taylor");

        const detail = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: clusterId,
        });
        expect(detail.cluster?.name).toBe("Taylor");

        await expect(db.faceClusters.renameCluster(clusterId, null)).resolves.toBe(true);
        const cleared = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: clusterId,
        });
        expect(cleared.cluster?.name).toBeNull();
      });
    });

    it("returns per-file faces with resolved person id and name for the overlay", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/overlay-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/overlay-2.jpg", { dimensionsWidth: 2000 }),
        );

        await db.faces.saveFaceDetectionResult("people/overlay-1.jpg", [
          {
            box: { x: 0.25, y: 0.35, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/overlay-2.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0.99, 0.01, 0]),
          },
        ]);

        const clusters = await db.faceClusters.queryFaceClusters({ filter: {} });
        const clusterId = clusters.clusters[0]?.id;
        expect(clusterId).toBeDefined();
        await db.faceClusters.renameCluster(clusterId, "Riley");

        const faces = await db.faces.getPeopleFacesForFile("people/overlay-1.jpg");
        expect(faces).toHaveLength(1);
        // Boxes are stored as normalized centre coordinates (x + width/2), matching
        // getFacesForFile and the client's faceTableBoxes handling.
        expect(faces[0]?.box.x).toBeCloseTo(0.35, 5);
        expect(faces[0]?.box.y).toBeCloseTo(0.45, 5);
        expect(faces[0]?.box.width).toBeCloseTo(0.2, 5);
        expect(faces[0]?.box.height).toBeCloseTo(0.2, 5);
        expect(faces[0]?.personId).toBe(clusterId);
        expect(faces[0]?.name).toBe("Riley");
        // faceId targets the exact detection — the fullscreen face-assign
        // panel uses it to exclude "the face already on screen" from its
        // related-faces preview (getClusterFacePreview's excludeFaceId).
        expect(typeof faces[0]?.faceId).toBe("number");

        // Files with no detected faces yield an empty list, not an error.
        await db.files.addFile(
          createRecord("people/no-faces.jpg", { dimensionsWidth: 2000 }),
        );
        expect(await db.faces.getPeopleFacesForFile("people/no-faces.jpg")).toEqual([]);
      });
    });

    it("listNamedPeople returns only named, never-merged-into clusters", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/named-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/named-2.jpg", { dimensionsWidth: 2000 }),
        );
        await db.faces.saveFaceDetectionResult("people/named-1.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/named-2.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0, 1, 0]),
          },
        ]);

        // getPeopleFacesForFile (not queryFaceClusters, which hides singleton
        // clusters from the People grid) is how the real face-assign panel
        // learns a face's clusterId, so use the same path here.
        const first = (await db.faces.getPeopleFacesForFile("people/named-1.jpg"))[0]
          .personId;
        const second = (await db.faces.getPeopleFacesForFile("people/named-2.jpg"))[0]
          .personId;
        expect(first).not.toBe(second);

        // Unnamed clusters never show up in the autocomplete list.
        expect(await db.faces.listNamedPeople()).toEqual([]);

        await db.faceClusters.renameCluster(first, "Bob");
        expect(await db.faces.listNamedPeople()).toEqual([{ id: first, name: "Bob" }]);

        // Sorted by name, case-insensitively ("amy" before "Bob" despite the
        // lowercase 'a' sorting after 'B' in a plain byte-order comparison).
        await db.faceClusters.renameCluster(second, "amy");
        expect(await db.faces.listNamedPeople()).toEqual([
          { id: second, name: "amy" },
          { id: first, name: "Bob" },
        ]);
      });
    });

    it("getClusterFacePreview returns other sightings of the same person, excluding one faceId", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/preview-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/preview-2.jpg", { dimensionsWidth: 2000 }),
        );
        await db.faces.saveFaceDetectionResult("people/preview-1.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/preview-2.jpg", [
          {
            box: { x: 0.3, y: 0.3, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding: unit([0.99, 0.01, 0]),
          },
        ]);

        const facesInFile1 = await db.faces.getPeopleFacesForFile("people/preview-1.jpg");
        const ownFaceId = facesInFile1[0].faceId;
        const clusterId = facesInFile1[0].personId;

        const full = await db.faces.getClusterFacePreview(clusterId);
        // Paths come back with a leading slash, matching every other
        // ApiFaceRep-shaped result (see faceRowToClusterFace / joinPath).
        expect(full.map((f) => f.path).sort()).toEqual([
          "/people/preview-1.jpg",
          "/people/preview-2.jpg",
        ]);

        const excludingOwn = await db.faces.getClusterFacePreview(clusterId, {
          excludeFaceId: ownFaceId,
        });
        expect(excludingOwn).toHaveLength(1);
        expect(excludingOwn[0]?.path).toBe("/people/preview-2.jpg");

        // An unknown/invalid cluster id yields an empty list, not an error.
        expect(await db.faces.getClusterFacePreview("person-999999")).toEqual([]);
      });
    });

    it("returns person centroids and only unadopted merge suggestions in cluster detail", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/alex-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/alex-2.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/jordan-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/jordan-2.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/casey-1.jpg", {
            dimensionsWidth: 2000,
            exifProcessedAt: "2026-01-01T00:00:00.000Z",
            dateTaken: new Date("1998-06-01T00:00:00.000Z"),
          }),
        );
        await db.files.addFile(
          createRecord("people/casey-2.jpg", {
            dimensionsWidth: 2000,
            exifProcessedAt: "2026-01-01T00:00:00.000Z",
            dateTaken: new Date("2001-08-15T00:00:00.000Z"),
          }),
        );
        await db.files.addFile(
          createRecord("people/taylor-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/taylor-2.jpg", { dimensionsWidth: 2000 }),
        );

        await db.faces.saveFaceDetectionResult("people/alex-1.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/alex-2.jpg", [
          {
            box: { x: 0.12, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.99, 0.01, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/jordan-1.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0, 1, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/jordan-2.jpg", [
          {
            box: { x: 0.22, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.01, 0.99, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/casey-1.jpg", [
          {
            box: { x: 0.3, y: 0.3, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.55, 0.4, 0.73]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/casey-2.jpg", [
          {
            box: { x: 0.32, y: 0.3, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.57, 0.38, 0.72]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/taylor-1.jpg", [
          {
            box: { x: 0.38, y: 0.34, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([-1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/taylor-2.jpg", [
          {
            box: { x: 0.4, y: 0.34, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([-0.99, 0.01, 0]),
          },
        ]);

        const initial = await db.faceClusters.queryFaceClusters({ filter: {} });

        const alex = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/alex-"),
        );
        const jordan = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/jordan-"),
        );
        const casey = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/casey-"),
        );

        expect(alex).toBeDefined();
        expect(jordan).toBeDefined();
        expect(casey).toBeDefined();

        const taylor = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/taylor-"),
        );

        expect(taylor).toBeDefined();

        await expect(
          db.faceClusters.renameCluster(jordan!.id, "Scott Douglas Richards"),
        ).resolves.toBe(true);
        await expect(db.faceClusters.renameCluster(taylor!.id, "Taylor")).resolves.toBe(
          true,
        );
        await expect(db.faceClusters.mergeClusters(jordan!.id, alex!.id)).resolves.toBe(
          true,
        );

        const detail = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: alex!.id,
        });

        expect(detail.cluster?.name).toBe("Scott Douglas Richards");
        expect(detail.cluster?.centroids).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: alex!.id, count: 2 }),
            expect.objectContaining({ id: jordan!.id, count: 2 }),
          ]),
        );
        expect(detail.cluster?.mergeSuggestions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: casey!.id,
              count: 2,
              name: null,
              yearRangeLabel: "1998-2001",
            }),
          ]),
        );
        expect(detail.cluster?.mergeSuggestions).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: taylor!.id })]),
        );

        // Suggestions are cached per person; acting on one must clear it.
        await expect(db.faceClusters.mergeClusters(casey!.id, alex!.id)).resolves.toBe(
          true,
        );
        const afterMerge = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: alex!.id,
        });
        expect(afterMerge.cluster?.mergeSuggestions).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: casey!.id })]),
        );
        expect(afterMerge.cluster?.centroids).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: casey!.id, count: 2 })]),
        );
      });
    });

    it("separates a centroid back into an unadopted match group", async () => {
      await withTempDb(async (db) => {
        const unit = (values: number[]) => {
          const arr = new Float64Array(128);
          values.forEach((value, index) => {
            arr[index] = value;
          });
          return arr;
        };

        await db.files.addFile(
          createRecord("people/alex-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/alex-2.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/jordan-1.jpg", { dimensionsWidth: 2000 }),
        );
        await db.files.addFile(
          createRecord("people/jordan-2.jpg", { dimensionsWidth: 2000 }),
        );

        await db.faces.saveFaceDetectionResult("people/alex-1.jpg", [
          {
            box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([1, 0, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/alex-2.jpg", [
          {
            box: { x: 0.12, y: 0.1, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.99, 0.01, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/jordan-1.jpg", [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0, 1, 0]),
          },
        ]);
        await db.faces.saveFaceDetectionResult("people/jordan-2.jpg", [
          {
            box: { x: 0.22, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.99,
            embedding: unit([0.01, 0.99, 0]),
          },
        ]);

        const initial = await db.faceClusters.queryFaceClusters({ filter: {} });
        const alex = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/alex-"),
        );
        const jordan = initial.clusters.find((cluster) =>
          cluster.representative.path.includes("/people/jordan-"),
        );

        expect(alex).toBeDefined();
        expect(jordan).toBeDefined();

        await expect(db.faceClusters.renameCluster(alex!.id, "Alex")).resolves.toBe(true);
        await expect(db.faceClusters.mergeClusters(jordan!.id, alex!.id)).resolves.toBe(
          true,
        );
        await expect(db.faceClusters.separateCluster(jordan!.id)).resolves.toBe(true);

        const alexDetail = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: alex!.id,
        });
        const jordanDetail = await db.faceClusters.getFaceClusterDetail({
          filter: {},
          clusterId: jordan!.id,
        });

        expect(alexDetail.cluster?.centroids).toEqual([
          expect.objectContaining({ id: alex!.id, count: 2 }),
        ]);
        expect(jordanDetail.cluster?.id).toBe(jordan!.id);
        expect(jordanDetail.cluster?.name).toBeNull();
        expect(jordanDetail.cluster?.centroids).toEqual([
          expect.objectContaining({ id: jordan!.id, count: 2 }),
        ]);
      });
    });
    it("filters the PCA overview to 100+ faces and recenters focused views on 10 neighbors", async () => {
      await withTempDb(async (db) => {
        const unit = (axis: number) => {
          const embedding = new Float64Array(128);
          embedding[axis] = 1;
          return embedding;
        };

        const addCluster = async (relativePath: string, axis: number, count: number) => {
          await db.files.addFile(
            createRecord(relativePath, {
              dimensionsWidth: 2000,
              dimensionsHeight: 1500,
            }),
          );
          await db.faces.saveFaceDetectionResult(
            relativePath,
            Array.from({ length: count }, (_, index) => ({
              box: {
                x: 0.1 + (index % 5) * 0.01,
                y: 0.1 + (index % 4) * 0.01,
                width: 0.2,
                height: 0.2,
              },
              confidence: 0.99,
              embedding: unit(axis),
            })),
          );
        };

        await addCluster("people/focus.jpg", 0, 120);
        for (let i = 1; i <= 11; i++) {
          await addCluster(`people/neighbor-${i}.jpg`, i, 100);
        }
        await addCluster("people/excluded.jpg", 12, 99);

        const overview = await db.faceClusters.getFaceClustersPCA();

        expect(overview.points).toHaveLength(12);
        expect(overview.points.every((point) => point.count >= 100)).toBe(true);
        expect(overview.points.some((point) => point.focused)).toBe(false);

        const focusedClusterId = overview.points.find((point) => point.count === 120)?.id;
        expect(focusedClusterId).toBeDefined();

        const focused = await db.faceClusters.getFaceClustersPCA(focusedClusterId);
        expect(focused.points).toHaveLength(11);

        const centerPoint = focused.points.find((point) => point.id === focusedClusterId);
        expect(centerPoint).toBeDefined();
        expect(centerPoint?.focused).toBe(true);
        expect(centerPoint?.x).toBeCloseTo(0, 8);
        expect(centerPoint?.y).toBeCloseTo(0, 8);
        expect(centerPoint?.z).toBeCloseTo(0, 8);
      });
    });
  });

  describe("semanticSearch", () => {
    const addVideoWithTranscript = async (
      db: IndexDatabase,
      relativePath: string,
      transcript: string,
    ) => {
      await db.files.addFile(createRecord(relativePath, { mimeType: "video/mp4" }));
      await db.analysis.saveAudioTranscription(relativePath, [
        { start: 0, end: 1, text: transcript },
      ]);
    };

    it("matches transcript queries on whole words instead of raw substrings", async () => {
      await withTempDb(async (db) => {
        await addVideoWithTranscript(db, "cat.mp4", "the cat meows at dinner time");
        await addVideoWithTranscript(db, "vacation.mp4", "our family vacation montage");

        const results = await db.analysis.audioTranscriptSearch("cat", {}, 10);

        expect(results.map((r) => r.fileName)).toEqual(["cat.mp4"]);
      });
    });

    it("looks at the newest transcripts first when a word is in very many", async () => {
      await withTempDb(async (db) => {
        // More near misses than one search reads: "vacation" holds "cat".
        for (let i = 0; i < 12; i++) {
          await db.files.addFile(
            createRecord(`a/old${i}.mp4`, {
              mimeType: "video/mp4",
              dateTaken: new Date(2010, 0, i + 1),
              exifProcessedAt: new Date(),
            }),
          );
          await db.analysis.saveAudioTranscription(`a/old${i}.mp4`, [
            { start: 0, end: 1, text: "our vacation" },
          ]);
        }
        await db.files.addFile(
          createRecord("b/new.mp4", {
            mimeType: "video/mp4",
            dateTaken: new Date(2020, 0, 1),
            exifProcessedAt: new Date(),
          }),
        );
        await db.analysis.saveAudioTranscription("b/new.mp4", [{ start: 0, end: 1, text: "the cat" }]);

        const results = await db.analysis.audioTranscriptSearch("cat", {}, 1);
        expect(results.map((r) => r.fileName)).toEqual(["new.mp4"]);
      });
    });

    it("ranks exact transcript phrases above loose multi-word matches", async () => {
      await withTempDb(async (db) => {
        await addVideoWithTranscript(
          db,
          "exact.mp4",
          "happy birthday to you and many more",
        );
        await addVideoWithTranscript(
          db,
          "loose.mp4",
          "the birthday party made everyone happy",
        );

        const results = await db.analysis.audioTranscriptSearch("happy birthday", {}, 10);

        expect(results.map((r) => r.fileName)).toEqual(["exact.mp4", "loose.mp4"]);
        expect(results[0]?.similarity).toBeGreaterThan(results[1]?.similarity ?? 0);
      });
    });

    it("finds files by a tagged person or tag, case-insensitively (feedback #183)", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("old/tagged.jpg", {
            mimeType: "image/jpeg",
            personInImage: ["Nate Shipp"],
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("old/keyword.jpg", {
            mimeType: "image/jpeg",
            tags: ["Nate", "lake"],
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("old/other.jpg", {
            mimeType: "image/jpeg",
            personInImage: ["Sam"],
            exifProcessedAt: new Date(),
          }),
        );

        const both = await db.analysis.metadataSearch("nate shipp", {}, 10);
        expect(both.map((r) => r.fileName)).toEqual(["tagged.jpg"]);

        const one = await db.analysis.metadataSearch("NATE", {}, 10);
        expect(one.map((r) => r.fileName).sort()).toEqual(["keyword.jpg", "tagged.jpg"]);

        expect(await db.analysis.metadataSearch("nobody", {}, 10)).toEqual([]);
      });
    });

    it("finds files by caption or AI description, whole words only", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("xmas/house.jpg", {
            mimeType: "image/jpeg",
            description: "Gingerbread house contest",
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(createRecord("xmas/ai.jpg", { mimeType: "image/jpeg" }));
        await db.files.setAiDescription(
          "xmas/ai.jpg",
          "A child decorating a gingerbread man.",
        );
        await db.files.addFile(
          createRecord("xmas/other.jpg", {
            mimeType: "image/jpeg",
            description: "Gingerbreadish",
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(createRecord("xmas/none.jpg", { mimeType: "image/jpeg" }));

        const both = await db.analysis.captionSearch("Gingerbread", {}, 10);
        expect(both.map((r) => r.fileName).sort()).toEqual(["ai.jpg", "house.jpg"]);

        const phrase = await db.analysis.captionSearch("gingerbread house", {}, 10);
        expect(phrase.map((r) => r.fileName)).toEqual(["house.jpg"]);

        expect(await db.analysis.captionSearch("nothing here", {}, 10)).toEqual([]);
      });
    });

    it("finds files by folder or file name, whole words only", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("2019/Gingerbread house/IMG_0001.jpg", {
            mimeType: "image/jpeg",
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("misc/gingerbread_contest.jpg", {
            mimeType: "image/jpeg",
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("Vacation/beach.jpg", {
            mimeType: "image/jpeg",
            exifProcessedAt: new Date(),
          }),
        );

        const both = await db.analysis.pathSearch("gingerbread", {}, 10);
        expect(both.map((r) => r.fileName).sort()).toEqual([
          "IMG_0001.jpg",
          "gingerbread_contest.jpg",
        ]);

        // Every term has to match, in the folder or the name.
        const folder = await db.analysis.pathSearch("gingerbread house", {}, 10);
        expect(folder.map((r) => r.fileName)).toEqual(["IMG_0001.jpg"]);

        // Whole words: "cat" is not in "Vacation", and the extension is not a word.
        expect(await db.analysis.pathSearch("cat", {}, 10)).toEqual([]);
        expect(await db.analysis.pathSearch("jpg", {}, 10)).toEqual([]);

        const scoped = await db.analysis.pathSearch(
          "gingerbread",
          { folder: { folder: "/misc/", recursive: true } },
          10,
        );
        expect(scoped.map((r) => r.fileName)).toEqual(["gingerbread_contest.jpg"]);
      });
    });

    it("finds geotagged files by place once the place backfill has named them (feedback #203)", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(
          createRecord("trip/gate.jpg", {
            mimeType: "image/jpeg",
            locationLatitude: 37.8199,
            locationLongitude: -122.4783,
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("trip/nowhere.jpg", {
            mimeType: "image/jpeg",
            locationLatitude: 0,
            locationLongitude: -140,
            exifProcessedAt: new Date(),
          }),
        );
        await db.files.addFile(
          createRecord("trip/untagged.jpg", {
            mimeType: "image/jpeg",
            exifProcessedAt: new Date(),
          }),
        );

        expect(await db.analysis.metadataSearch("california", {}, 10)).toEqual([]);

        const batch = await db.places.getPlaceBackfillBatch(10);
        expect(batch.map((f) => f.fileName).sort()).toEqual(["gate.jpg", "nowhere.jpg"]);
        await db.places.setPlaceTexts(
          batch.map(({ folder, fileName, lat, lon }) => ({
            folder,
            fileName,
            placeText: placeTextFor(lat, lon),
          })),
        );

        // Looked at once, never offered again, even the one with no city near it.
        expect(await db.places.getPlaceBackfillBatch(10)).toEqual([]);
        expect(await db.places.getPlaceProgress()).toEqual({ processed: 2, pending: 0 });

        const found = await db.analysis.metadataSearch("california", {}, 10);
        expect(found.map((r) => r.fileName)).toEqual(["gate.jpg"]);
      });
    });

    const addImageWithEmbedding = async (
      db: IndexDatabase,
      relativePath: string,
      embedding: number[],
    ) => {
      await db.files.addFile(createRecord(relativePath, { mimeType: "image/jpeg" }));
      await db.analysis.saveImageEmbedding(relativePath, Float32Array.from(embedding));
    };

    it("ranks images by cosine similarity to the query vector", async () => {
      await withTempDb(async (db) => {
        // Distinct unit-ish vectors so the ordering is unambiguous.
        await addImageWithEmbedding(db, "match.jpg", [1, 0, 0, 0]);
        await addImageWithEmbedding(db, "partial.jpg", [0.7071, 0.7071, 0, 0]);
        await addImageWithEmbedding(db, "orthogonal.jpg", [0, 1, 0, 0]);

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual([
          "match.jpg",
          "partial.jpg",
          "orthogonal.jpg",
        ]);
        expect(results[0]?.similarity).toBeCloseTo(1, 5);
        expect(results[1]?.similarity).toBeCloseTo(0.7071, 3);
        expect(results[2]?.similarity).toBeCloseTo(0, 5);
      });
    });

    it("caps results at the requested limit", async () => {
      await withTempDb(async (db) => {
        await addImageWithEmbedding(db, "a.jpg", [1, 0, 0, 0]);
        await addImageWithEmbedding(db, "b.jpg", [0.9, 0.1, 0, 0]);
        await addImageWithEmbedding(db, "c.jpg", [0.8, 0.2, 0, 0]);

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          2,
        );

        expect(results).toHaveLength(2);
        expect(results[0]?.fileName).toBe("a.jpg");
      });
    });

    it("says how the query scored across every photo, beyond the returned few", async () => {
      await withTempDb(async (db) => {
        await addImageWithEmbedding(db, "a.jpg", [1, 0, 0, 0]);
        await addImageWithEmbedding(db, "b.jpg", [0, 1, 0, 0]);
        await addImageWithEmbedding(db, "c.jpg", [0, 0, 1, 0]);

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          1,
        );

        expect(results).toHaveLength(1);
        expect(results.scoreStats?.count).toBe(3);
        expect(results.scoreStats?.mean).toBeCloseTo(1 / 3, 2);
      });
    });

    it("ignores images without an embedding", async () => {
      await withTempDb(async (db) => {
        await addImageWithEmbedding(db, "embedded.jpg", [1, 0, 0, 0]);
        await db.files.addFile(createRecord("plain.jpg", { mimeType: "image/jpeg" }));

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual(["embedded.jpg"]);
      });
    });

    it("only returns files the filter allows, even when better matches exist outside it", async () => {
      await withTempDb(async (db) => {
        await addImageWithEmbedding(db, "elsewhere/best.jpg", [1, 0, 0, 0]);
        await addImageWithEmbedding(db, "trip/good.jpg", [0.9, 0.1, 0, 0]);

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          { folder: { folder: "trip", recursive: true } },
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual(["good.jpg"]);
      });
    });

    it("still fills the page when a selective filter rejects every top candidate", async () => {
      await withTempDb(async (db) => {
        // More near-perfect matches outside the folder than the over-fetch
        // considers, so the answer can only come from ranking the allowed set.
        const decoys = Array.from({ length: 2_100 }, (_, i) => `decoys/${i}.jpg`);
        await db.files.addPaths(decoys);
        for (const path of decoys)
          await db.analysis.saveImageEmbedding(path, Float32Array.from([1, 0.01, 0, 0]));
        await addImageWithEmbedding(db, "trip/a.jpg", [0.6, 0.4, 0, 0]);
        await addImageWithEmbedding(db, "trip/b.jpg", [0.2, 0.8, 0, 0]);

        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          { folder: { folder: "trip", recursive: true } },
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual(["a.jpg", "b.jpg"]);
      });
    }, 60_000);

    it("finds a moved file under its new name and forgets deleted ones", async () => {
      await withTempDb(async (db) => {
        await addImageWithEmbedding(db, "old.jpg", [1, 0, 0, 0]);
        await addImageWithEmbedding(db, "gone.jpg", [0.9, 0.1, 0, 0]);

        await db.files.moveFile("old.jpg", "renamed.jpg");
        await db.files.removeFile("gone.jpg");
        const results = await db.analysis.semanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual(["renamed.jpg"]);
      });
    });

    it("ranks audio-bearing files for audio search and skips everything else", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("song.mp3", { mimeType: "audio/mpeg" }));
        await db.analysis.saveAudioEmbedding("song.mp3", Float32Array.from([1, 0, 0, 0]));
        await db.files.addFile(createRecord("silent.jpg", { mimeType: "image/jpeg" }));
        await db.analysis.saveAudioEmbedding(
          "silent.jpg",
          Float32Array.from([1, 0, 0, 0]),
        );

        const results = await db.analysis.audioSemanticSearch(
          Float32Array.from([1, 0, 0, 0]),
          {},
          10,
        );

        expect(results.map((r) => r.fileName)).toEqual(["song.mp3"]);
        expect(results[0]?.similarity).toBeCloseTo(1, 5);
      });
    });
  });

  describe("queryGeoClusters", () => {
    const CLUSTER_SIZE = 0.01;

    // Three coordinates that genuinely share one CLUSTER_SIZE cell. Points must
    // sit away from the cell edges: 47.6/-122.3 look adjacent but land on a
    // boundary, so they bucket apart and quietly turn a grouping test into a
    // test of nothing.
    const SAME_CELL = [
      [47.6005, -122.3005],
      [47.6006, -122.3006],
      [47.6007, -122.3007],
    ] as const satisfies ReadonlyArray<readonly [number, number]>;
    const SAME_CELL_CENTER = { latitude: 47.605, longitude: -122.305 };

    // exifProcessedAt is what gates the EXIF column block on write, so a record
    // without it is stored with no coordinates at all.
    const geoRecord = (
      relativePath: string,
      latitude: number,
      longitude: number,
      dateTaken?: Date,
    ) =>
      createRecord(relativePath, {
        exifProcessedAt: new Date(),
        locationLatitude: latitude,
        locationLongitude: longitude,
        ...(dateTaken ? { dateTaken } : {}),
      });

    it("groups nearby items into one bucket and leaves distant ones apart", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(geoRecord("a.jpg", ...SAME_CELL[0]));
        await db.files.addFile(geoRecord("b.jpg", ...SAME_CELL[1]));
        await db.files.addFile(geoRecord("far.jpg", 34.05, -118.24));

        const { clusters, total } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
        });

        expect(clusters).toHaveLength(2);
        expect(clusters[0]?.count).toBe(2);
        expect(clusters[1]?.count).toBe(1);
        // The pin sits at the bucket's centre, not on any one photo.
        expect(clusters[0]?.latitude).toBeCloseTo(SAME_CELL_CENTER.latitude, 6);
        expect(clusters[0]?.longitude).toBeCloseTo(SAME_CELL_CENTER.longitude, 6);
        expect(total).toBe(3);
      });
    });

    it("skips items with no coordinates", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(geoRecord("located.jpg", ...SAME_CELL[0]));
        await db.files.addFile(createRecord("no-gps.jpg"));

        const { clusters, total } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
        });

        expect(clusters).toHaveLength(1);
        expect(total).toBe(1);
      });
    });

    it("reports each bucket's date range so pins can be coloured by age", async () => {
      await withTempDb(async (db) => {
        const older = new Date("2019-06-01T12:00:00Z");
        const newer = new Date("2023-09-14T08:30:00Z");
        await db.files.addFile(geoRecord("older.jpg", ...SAME_CELL[0], older));
        await db.files.addFile(geoRecord("newer.jpg", ...SAME_CELL[1], newer));

        const { clusters } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
        });

        expect(clusters[0]?.minDate).toBe(older.getTime());
        expect(clusters[0]?.maxDate).toBe(newer.getTime());
      });
    });

    it("picks the sample file by folder then name, not by concatenated path", async () => {
      await withTempDb(async (db) => {
        // "/IMG.jpg" sorts first by (folder, fileName) because "/" precedes
        // "/2014/"; concatenating without a separator would instead compare
        // "/IMG.jpg" against "/2014/a.jpg" and pick the latter.
        await db.files.addFile(geoRecord("2014/a.jpg", ...SAME_CELL[0]));
        await db.files.addFile(geoRecord("IMG.jpg", ...SAME_CELL[1]));

        const { clusters } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
        });

        expect(clusters[0]?.samplePath).toBe("/IMG.jpg");
        expect(clusters[0]?.sampleName).toBe("IMG.jpg");
      });
    });

    it("keeps the densest buckets when the limit trims the result, and still counts all items", async () => {
      await withTempDb(async (db) => {
        // One bucket of three, two of one each; a limit of 1 keeps the dense one.
        await db.files.addFile(geoRecord("dense-1.jpg", ...SAME_CELL[0]));
        await db.files.addFile(geoRecord("dense-2.jpg", ...SAME_CELL[1]));
        await db.files.addFile(geoRecord("dense-3.jpg", ...SAME_CELL[2]));
        await db.files.addFile(geoRecord("sparse-1.jpg", 40.7, -74.0));
        await db.files.addFile(geoRecord("sparse-2.jpg", 34.05, -118.24));

        const { clusters, total } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
          limit: 1,
        });

        expect(clusters).toHaveLength(1);
        expect(clusters[0]?.count).toBe(3);
        // total covers every matching item, so the caller can tell the map is
        // showing a trimmed view.
        expect(total).toBe(5);
      });
    });

    it("applies the filter before clustering", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(geoRecord("keep.jpg", ...SAME_CELL[0]));
        await db.files.addFile(geoRecord("drop.heic", ...SAME_CELL[1]));

        const { clusters, total } = await db.geo.queryGeoClusters({
          filter: { mimeType: "image/jpeg" },
          clusterSize: CLUSTER_SIZE,
        });

        expect(total).toBe(1);
        expect(clusters[0]?.sampleName).toBe("keep.jpg");
      });
    });

    it("returns nothing for a library with no geotagged items", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("no-gps.jpg"));

        const { clusters, total } = await db.geo.queryGeoClusters({
          filter: { operation: "and", conditions: [] },
          clusterSize: CLUSTER_SIZE,
        });

        expect(clusters).toEqual([]);
        expect(total).toBe(0);
      });
    });
  });

  describe("moment clustering query support", () => {
    it("collapses a cluster to its representative by default, exposing size and ranked preview paths only on that row", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("burst/a.jpg"));
        await db.files.addFile(createRecord("burst/b.jpg"));
        await db.files.addFile(createRecord("burst/c.jpg"));

        const clusterId = await db.moments.createMomentCluster();
        await db.moments.promoteFileToMomentCluster("/burst/", "a.jpg", clusterId);
        await db.moments.saveMomentClusteringBatch([
          {
            folder: "/burst/",
            fileName: "b.jpg",
            momentClusterId: clusterId,
            sharpnessScore: 10,
          },
          {
            folder: "/burst/",
            fileName: "c.jpg",
            momentClusterId: clusterId,
            sharpnessScore: 20,
          },
        ]);
        const set = await db.moments.setMomentClusterRepresentative(
          String(clusterId),
          "/burst/a.jpg",
        );
        expect(set).toBe(true);

        const collapsed = await db.queryFiles({
          filter: {},
          metadata: [
            "momentClusterId",
            "momentClusterRepresentative",
            "momentClusterSize",
            "momentClusterPreviewPaths",
          ],
        });

        // Default collapse: only the representative shows up at all.
        expect(collapsed.items).toHaveLength(1);
        const rep = collapsed.items[0];
        expect(rep.fileName).toBe("a.jpg");
        expect(rep.momentClusterRepresentative).toBe(true);
        expect(rep.momentClusterSize).toBe(3);
        // Ranked by sharpnessScore descending (no photoQualityScore set on
        // either), same signal the representative pick itself uses — c.jpg
        // (20) ahead of b.jpg (10).
        expect(rep.momentClusterPreviewPaths).toEqual(["/burst/c.jpg", "/burst/b.jpg"]);

        const expanded = await db.queryFiles({
          filter: {},
          metadata: ["momentClusterId", "momentClusterRepresentative"],
          collapseMomentClusters: false,
        });
        expect(expanded.items.map((i) => i.fileName).sort()).toEqual([
          "a.jpg",
          "b.jpg",
          "c.jpg",
        ]);
      });
    });

    it("omits momentClusterSize/momentClusterPreviewPaths unless explicitly requested, and both stay null for a non-clustered photo", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("solo.jpg"));

        const withoutRequest = await db.queryFiles({ filter: {}, metadata: [] });
        expect(withoutRequest.items[0]).not.toHaveProperty("momentClusterSize");
        expect(withoutRequest.items[0]).not.toHaveProperty("momentClusterPreviewPaths");

        const withRequest = await db.queryFiles({
          filter: {},
          metadata: ["momentClusterSize", "momentClusterPreviewPaths"],
        });
        // NULL (no signal), not 0/empty-array — a non-clustered photo isn't
        // "a cluster of zero", it was just never evaluated as one.
        expect(withRequest.items[0]).not.toHaveProperty("momentClusterSize");
        expect(withRequest.items[0]).not.toHaveProperty("momentClusterPreviewPaths");
      });
    });
  });

  // A share link's filter arrives as `scope`: everything a query returns, counts
  // or hints at (stack sizes, preview paths, folder expansion) must stay inside it.
  describe("share scope boundaries", () => {
    const share = { folder: { folder: "/shared/", recursive: true } };

    it("matches a recursive folder case-sensitively", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("Family/a.jpg"));
        await db.files.addFile(createRecord("FAMILY/secret.jpg"));
        await db.files.addFile(createRecord("family/kids/secret.jpg"));
        const scope = { folder: { folder: "/Family/", recursive: true } };

        const { items } = await db.queryFiles({ filter: scope, metadata: [] });
        expect(items.map((i) => i.folder + i.fileName)).toEqual(["/Family/a.jpg"]);
        await expect(
          db.fileQueries.fileMatchesFilter("/FAMILY/secret.jpg", scope),
        ).resolves.toBe(false);
        await expect(db.files.getIndexedPaths("/Family/")).resolves.toEqual([
          "/Family/a.jpg",
        ]);
      });
    });

    it("removes and lists only the folder whose name matches case-sensitively", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("Family/kids/a.jpg"));
        await db.files.addFile(createRecord("FAMILY/other/b.jpg"));

        await expect(db.stats.getFolders("/Family/", {})).resolves.toEqual([
          { name: "kids", count: 1 },
        ]);
        await db.files.removeFolder("/Family/");
        await expect(db.files.getIndexedPaths()).resolves.toEqual([
          "/FAMILY/other/b.jpg",
        ]);
      });
    });

    it("keeps expandToFolder inside the scope", async () => {
      await withTempDb(async (db) => {
        await db.files.addFile(createRecord("shared/a.jpg"));
        await db.files.addFile(createRecord("shared/shared-b.jpg"));
        await db.files.addFile(createRecord("trip/shared-pick.jpg"));
        await db.files.addFile(createRecord("trip/private.jpg"));
        const scope = {
          operation: "or" as const,
          conditions: [share, { fileName: "shared-pick.jpg" }],
        };

        const { items, total } = await db.queryFiles({
          filter: { fileName: { startsWith: "shared" } },
          scope,
          metadata: [],
          expandToFolder: true,
        });
        expect(items.map((i) => i.folder + i.fileName).sort()).toEqual([
          "/shared/a.jpg",
          "/shared/shared-b.jpg",
          "/trip/shared-pick.jpg",
        ]);
        expect(total).toBe(3);
      });
    });

    const addStack = async (db: IndexDatabase) => {
      await db.files.addFile(createRecord("private/rep.jpg"));
      await db.files.addFile(createRecord("shared/b.jpg"));
      await db.files.addFile(createRecord("shared/c.jpg"));
      const clusterId = await db.moments.createMomentCluster();
      await db.moments.promoteFileToMomentCluster("/private/", "rep.jpg", clusterId);
      await db.moments.saveMomentClusteringBatch([
        {
          folder: "/shared/",
          fileName: "b.jpg",
          momentClusterId: clusterId,
          sharpnessScore: 10,
        },
        {
          folder: "/shared/",
          fileName: "c.jpg",
          momentClusterId: clusterId,
          sharpnessScore: 20,
        },
      ]);
      await db.moments.setMomentClusterRepresentative(
        String(clusterId),
        "/private/rep.jpg",
      );
      return clusterId;
    };

    it("collapses a stack to its best in-scope member and counts only in-scope members", async () => {
      await withTempDb(async (db) => {
        await addStack(db);

        const { items, total } = await db.queryFiles({
          filter: {},
          scope: share,
          metadata: ["momentClusterSize", "momentClusterPreviewPaths"],
        });
        expect(total).toBe(1);
        expect(items).toHaveLength(1);
        expect(items[0].folder + items[0].fileName).toBe("/shared/c.jpg");
        expect(items[0].momentClusterSize).toBe(2);
        expect(items[0].momentClusterPreviewPaths).toEqual(["/shared/b.jpg"]);
      });
    });

    it("lists only in-scope members of a moment cluster", async () => {
      await withTempDb(async (db) => {
        const clusterId = await addStack(db);

        const detail = await db.moments.getMomentClusterDetail(String(clusterId), share);
        expect(detail?.members.map((m) => m.path)).toEqual([
          "/shared/c.jpg",
          "/shared/b.jpg",
        ]);
        await expect(
          db.moments.getMomentClusterDetail(String(clusterId), {
            folder: { folder: "/none/" },
          }),
        ).resolves.toBeNull();
      });
    });
  });
});
