import { afterEach, describe, expect, it, jest } from "@jest/globals";
import path from "node:path";
import os from "node:os";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { createDeferred } from "../common/createDeferred.fixture.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
});

describe("processExifMetadata", () => {
  it("processes files and completes", async () => {
    const getExifMetadataFromFile = jest
      .fn()
      .mockResolvedValueOnce({
        cameraMake: "Canon",
        regions: [
          {
            name: "Scott",
            area: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
          },
        ],
      })
      .mockRejectedValueOnce(new Error("bad metadata"))
      .mockResolvedValueOnce({ focalLength: 35 });

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const updates: Array<{ relativePath: string; data: Record<string, unknown> }> = [];
    const metadataFaceWrites: Array<{ relativePath: string; regions: unknown[] }> = [];
    let callCount = 0;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-test"),
      faces: {
        saveFacesFromMetadataRegions: async (
          relativePath: string,
          regions: unknown[],
        ) => {
          metadataFaceWrites.push({ relativePath, regions });
        },
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 3,
          imageEntries: 3,
          videoEntries: 0,
          missingFileMetadata: 0,
          missingMediaMetadata: 3,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        countFilesNeedingMetadataUpdate: () => 3,
        getFilesNeedingMetadataUpdate: () => {
          callCount += 1;
          if (callCount === 1) {
            return [
              { relativePath: "good.jpg", sizeInBytes: 100 },
              { relativePath: "bad.jpg", sizeInBytes: 100 },
              { relativePath: "ok.jpg", sizeInBytes: 100 },
            ];
          }
          return [];
        },
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async (
          relativePath: string,
          data: Record<string, unknown>,
        ) => {
          updates.push({ relativePath, data });
        },
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");

    const runner = processExifMetadata(db);
    await runner.onComplete();

    expect(getExifMetadataFromFile).toHaveBeenCalledTimes(3);

    const byPath = Object.fromEntries(updates.map((u) => [u.relativePath, u.data]));
    expect(byPath["good.jpg"]?.cameraMake).toBe("Canon");
    expect(typeof byPath["good.jpg"]?.exifProcessedAt).toBe("string");
    expect(typeof byPath["bad.jpg"]?.exifProcessedAt).toBe("string");
    expect(byPath["ok.jpg"]?.focalLength).toBe(35);
    expect(metadataFaceWrites).toHaveLength(1);
    expect(metadataFaceWrites[0]?.relativePath).toBe("good.jpg");
  });

  it("supports pause and resume during processing", async () => {
    const gate = createDeferred();
    let processedFiles = 0;

    const getExifMetadataFromFile = jest.fn(async () => {
      processedFiles += 1;
      await gate.promise;
      return { cameraMake: "Canon" };
    });

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-pause-test"),
      faces: {
        saveFacesFromMetadataRegions: async () => undefined,
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 5,
          imageEntries: 5,
          videoEntries: 0,
          missingFileMetadata: 0,
          missingMediaMetadata: 5,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        countFilesNeedingMetadataUpdate: () => 5,
        getFilesNeedingMetadataUpdate: (() => {
          let called = false;
          return () => {
            if (called) return [];
            called = true;
            return Array.from({ length: 5 }, (_, i) => ({
              relativePath: `file${i}.jpg`,
              sizeInBytes: 100,
            }));
          };
        })(),
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async () => undefined,
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");

    const runner = processExifMetadata(db);
    await wait(20);
    runner.pause?.();
    const initialCount = processedFiles;
    await wait(20);
    expect(processedFiles).toBe(initialCount);
    await runner.resume?.();
    gate.resolve();
    await runner.onComplete();
    expect(processedFiles).toBe(5);
  });

  it("cancels processing and rejects onComplete", async () => {
    const gate = createDeferred();

    const getExifMetadataFromFile = jest.fn(async () => {
      await gate.promise;
      return { cameraMake: "Canon" };
    });

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-cancel-test"),
      faces: {
        saveFacesFromMetadataRegions: async () => undefined,
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 2,
          imageEntries: 2,
          videoEntries: 0,
          missingFileMetadata: 0,
          missingMediaMetadata: 2,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        countFilesNeedingMetadataUpdate: () => 2,
        getFilesNeedingMetadataUpdate: () => [
          { relativePath: "file1.jpg", sizeInBytes: 100 },
          { relativePath: "file2.jpg", sizeInBytes: 100 },
        ],
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async () => undefined,
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");

    const runner = processExifMetadata(db);
    await wait(10);
    runner.cancel?.();
    gate.resolve();
    await expect(runner.onComplete()).rejects.toThrow("cancelled");
  });

  it("reports progress from persisted baseline done count", async () => {
    const getExifMetadataFromFile = jest.fn(async () => ({ cameraMake: "Canon" }));

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    let callCount = 0;
    let missingMediaMetadata = 2;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-baseline-test"),
      faces: {
        saveFacesFromMetadataRegions: async () => undefined,
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 10,
          imageEntries: 8,
          videoEntries: 2,
          missingFileMetadata: 0,
          missingMediaMetadata,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        countFilesNeedingMetadataUpdate: () => 2,
        getFilesNeedingMetadataUpdate: () => {
          callCount += 1;
          if (callCount === 1) {
            return [
              { relativePath: "a.jpg", sizeInBytes: 100 },
              { relativePath: "b.jpg", sizeInBytes: 100 },
            ];
          }
          return [];
        },
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async () => {
          missingMediaMetadata = Math.max(0, missingMediaMetadata - 1);
        },
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");
    const runner = processExifMetadata(db);
    await runner.onComplete();

    await expect(runner.getStatus?.()).resolves.toMatchObject({
      state: "complete",
      itemsProcessed: 10,
      total: 10,
      portionComplete: 1,
    });
  });

  it("completes after a best-effort dimension backfill pass even when dimensions stay missing", async () => {
    const getFastMediaDimensions = jest.fn().mockResolvedValue({});

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile: jest.fn().mockResolvedValue({ cameraMake: "Canon" }),
      getFastMediaDimensions,
    }));

    let metadataPassComplete = false;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-dimension-fill-test"),
      faces: {
        saveFacesFromMetadataRegions: async () => undefined,
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 1,
          imageEntries: 1,
          videoEntries: 0,
          missingFileMetadata: 0,
          missingMediaMetadata: metadataPassComplete ? 0 : 1,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        getFilesNeedingMetadataUpdate: (() => {
          let called = false;
          return () => {
            if (called) return [];
            called = true;
            return [{ relativePath: "stubborn.jpg", sizeInBytes: 100 }];
          };
        })(),
        getImagesMissingDimensions: jest.fn(async () => [
          { relativePath: "stubborn.jpg" },
        ]),
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async () => {
          metadataPassComplete = true;
        },
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");
    const runner = processExifMetadata(db);

    await expect(runner.onComplete()).resolves.toBeUndefined();
    expect(getFastMediaDimensions).toHaveBeenCalledTimes(1);
    await expect(runner.getStatus?.()).resolves.toMatchObject({
      state: "complete",
      itemsProcessed: 1,
      total: 1,
      portionComplete: 1,
    });
  });

  it("drops zero-byte files instead of marking EXIF as processed", async () => {
    const getExifMetadataFromFile = jest.fn();

    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const removed: string[] = [];
    const updates: Array<{ relativePath: string; data: Record<string, unknown> }> = [];
    let callCount = 0;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-zero-byte-test"),
      faces: {
        saveFacesFromMetadataRegions: async () => undefined,
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 1,
          imageEntries: 1,
          videoEntries: 0,
          missingFileMetadata: 0,
          missingMediaMetadata: 1,
          missingThumbnails: 0,
        }),
      },
      tasks: {
        getFilesNeedingMetadataUpdate: () => {
          callCount += 1;
          if (callCount === 1) {
            return [{ relativePath: "copying.jpg", sizeInBytes: 0 }];
          }
          return [];
        },
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async (
          relativePath: string,
          data: Record<string, unknown>,
        ) => {
          updates.push({ relativePath, data });
        },
        removeFile: async (relativePath: string) => {
          removed.push(relativePath);
        },
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");
    const runner = processExifMetadata(db);
    await runner.onComplete();

    expect(getExifMetadataFromFile).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(removed).toEqual(["copying.jpg"]);
  });

  it("re-saves region faces only when a re-read finds different regions", async () => {
    const region = (name: string) => [
      { name, area: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 } },
    ];
    const getExifMetadataFromFile = jest.fn(async (fullPath: string) => ({
      regions: region(fullPath.endsWith("same.jpg") ? "Ada" : "Grace"),
    }));
    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile,
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const metadataFaceWrites: string[] = [];
    let callCount = 0;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-regions-test"),
      faces: {
        saveFacesFromMetadataRegions: async (relativePath: string) => {
          metadataFaceWrites.push(relativePath);
        },
      },
      stats: {
        getStatusCounts: () => ({
          allEntries: 3,
          imageEntries: 3,
          videoEntries: 0,
          missingMediaMetadata: 3,
        }),
      },
      tasks: {
        getFilesNeedingMetadataUpdate: () =>
          ++callCount === 1
            ? [
                { relativePath: "same.jpg", sizeInBytes: 100 },
                { relativePath: "changed.jpg", sizeInBytes: 100 },
                { relativePath: "new.jpg", sizeInBytes: 100 },
              ]
            : [],
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async (relativePath: string) =>
          relativePath === "new.jpg" ? undefined : { regions: region("Ada") },
        addOrUpdateFileData: async () => undefined,
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");
    await processExifMetadata(db).onComplete();

    expect(metadataFaceWrites.sort()).toEqual(["changed.jpg", "new.jpg"]);
  });

  it("keeps the rating, tags and caption edited in photrix when the file is re-read", async () => {
    jest.unstable_mockModule("../fileHandling/fileUtils.ts", () => ({
      getExifMetadataFromFile: jest.fn(async () => ({
        cameraMake: "Canon",
        rating: 2,
        tags: ["from-file"],
        description: "From the file",
      })),
      getFastMediaDimensions: jest.fn().mockResolvedValue(null),
    }));

    const updates: Record<string, Record<string, unknown>> = {};
    let callCount = 0;
    const db = {
      storagePath: path.join(os.tmpdir(), "photrix-exif-user-edits-test"),
      faces: { saveFacesFromMetadataRegions: async () => undefined },
      stats: { getStatusCounts: () => ({ allEntries: 2, missingMediaMetadata: 2 }) },
      tasks: {
        getFilesNeedingMetadataUpdate: () =>
          ++callCount === 1
            ? [
                { relativePath: "edited.jpg", sizeInBytes: 100, hasUserEdits: true },
                { relativePath: "untouched.jpg", sizeInBytes: 100, hasUserEdits: false },
              ]
            : [],
        getImagesMissingDimensions: () => [],
      },
      files: {
        getFileRecord: async () => undefined,
        addOrUpdateFileData: async (relativePath: string, data: Record<string, unknown>) => {
          updates[relativePath] = data;
        },
      },
    } as unknown as IndexDatabase;

    const { processExifMetadata } = await import("./processExifMetadata.ts");
    await processExifMetadata(db).onComplete();

    expect(updates["edited.jpg"]).toMatchObject({ cameraMake: "Canon" });
    expect(updates["edited.jpg"]).not.toHaveProperty("rating");
    expect(updates["edited.jpg"]).not.toHaveProperty("tags");
    expect(updates["edited.jpg"]).not.toHaveProperty("description");
    expect(updates["untouched.jpg"]).toMatchObject({
      rating: 2,
      tags: ["from-file"],
      description: "From the file",
    });
  });
});
