import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { mkdir, mkdtemp, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { overrideConfig } from "../config/config.fixture.ts";
import { loadConfig } from "../config/config.ts";

let tempRoot: string;
let mod: typeof import("./thumbnailBackfill.ts");
let cachePath: typeof import("../common/cacheUtils.ts").getMirroredCachedFilePath;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "photrix-backfill-"));
  overrideConfig({ CACHE_DIR: tempRoot });
  mod = await import("./thumbnailBackfill.ts");
  ({ getMirroredCachedFilePath: cachePath } = await import("../common/cacheUtils.ts"));
});

afterAll(() => {
  overrideConfig({ CACHE_DIR: undefined });
});

const touch = async (filePath: string) => {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, "x");
};

describe("readThumbnailBackfillLimits", () => {
  it("defaults to 10 MB/s, waiting while load is above half the CPUs", () => {
    expect(
      mod.readThumbnailBackfillLimits(loadConfig({}).media.thumbnailBackfill),
    ).toEqual({
      bytesPerSecond: 10 * 1024 * 1024,
      maxLoad: 0.5,
    });
  });

  it("honours overrides and falls back on bad values", () => {
    expect(
      mod.readThumbnailBackfillLimits(
        loadConfig({
          PHOTRIX_THUMBNAIL_BACKFILL_MB_PER_SEC: "25",
          PHOTRIX_THUMBNAIL_BACKFILL_MAX_LOAD: "-1",
        }).media.thumbnailBackfill,
      ),
    ).toEqual({ bytesPerSecond: 25 * 1024 * 1024, maxLoad: 0.5 });
  });
});

describe("restAfter", () => {
  it("rests as long as the work took, within a bound", () => {
    expect(mod.restAfter(300)).toBe(300);
    expect(mod.restAfter(-5)).toBe(0);
    expect(mod.restAfter(60_000)).toBe(10_000);
  });
});

describe("createReadPacer", () => {
  it("spaces reads so they average out to the rate", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const pace = mod.createReadPacer(
      1000,
      () => clock,
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    );
    await pace(500); // free: nothing read yet
    await pace(2000); // waits out the first 500 bytes = 0.5 s
    await pace(100); // waits out 2000 bytes = 2 s
    expect(sleeps).toEqual([500, 2000]);
  });

  it("does not bank credit while idle", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const pace = mod.createReadPacer(
      1000,
      () => clock,
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    );
    await pace(1000);
    clock += 60_000; // a long pause for a user request
    await pace(1000);
    await pace(1000);
    expect(sleeps).toEqual([1000]);
  });
});

describe("planThumbnailWork", () => {
  it("skips a photo once its 320 and either micro tile exist", async () => {
    const photo = join(tempRoot, "library", "a.jpg");
    expect(await mod.planThumbnailWork(photo, "image/jpeg", 4_000_000)).toMatchObject({
      readBytes: 4_000_000,
    });

    await touch(cachePath(photo, 320, "webp"));
    expect(await mod.planThumbnailWork(photo, "image/jpeg", 4_000_000)).not.toBeNull();

    await touch(cachePath(photo, "160.micro2", "webp"));
    expect(await mod.planThumbnailWork(photo, "image/jpeg", 4_000_000)).toBeNull();
  });

  it("accepts a decoded 160 as the micro tile", async () => {
    const photo = join(tempRoot, "library", "b.heic");
    await touch(cachePath(photo, 320, "webp"));
    await touch(cachePath(photo, 160, "webp"));
    expect(await mod.planThumbnailWork(photo, "image/heic", null)).toBeNull();
  });

  it("needs only the 320 frame for a video, charged as a partial read", async () => {
    const video = join(tempRoot, "library", "c.mp4");
    const work = await mod.planThumbnailWork(video, "video/mp4", 2_000_000_000);
    expect(work?.readBytes).toBe(8 * 1024 * 1024);

    await touch(cachePath(video, 320, "jpg"));
    expect(await mod.planThumbnailWork(video, "video/mp4", 2_000_000_000)).toBeNull();
  });
});

describe("processThumbnailBackfill", () => {
  type Candidate = { relativePath: string; mimeType: string; sizeInBytes: number | null };

  // Videos whose 320 frame is already cached: the pass checks them and moves
  // on without touching a converter, which keeps these tests to the loop itself.
  const cachedVideo = async (name: string): Promise<Candidate> => {
    await touch(cachePath(join(tempRoot, "library", name), 320, "jpg"));
    return { relativePath: `/${name}`, mimeType: "video/mp4", sizeInBytes: null };
  };

  const fakeClock = () => {
    let clock = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    };
  };

  const fakeDatabase = (lists: Candidate[][]) => {
    let calls = 0;
    const database = {
      storagePath: join(tempRoot, "library"),
      tasks: {
        getThumbnailBackfillCandidates: async () =>
          lists[Math.min(calls++, lists.length - 1)],
      },
      unreadable: { getFingerprints: async () => new Map() },
    } as unknown as import("../indexDatabase/indexDatabase.ts").IndexDatabase;
    return { database, calls: () => calls };
  };

  const config = { isEnabled: () => true, bytesPerSecond: 1e9, maxLoad: 0.5 };

  it("waits while the machine is busy", async () => {
    const clock = fakeClock();
    const loads = [0.9, 0.8, 0.2];
    const { database } = fakeDatabase([[await cachedVideo("busy.mp4")]]);
    const runner = mod.processThumbnailBackfill(database, config, {
      ...clock,
      getLoad: () => loads.shift() ?? 0,
    });
    await runner.onComplete();
    expect(clock.sleeps).toEqual([5_000, 5_000]);
    expect(await runner.getStatus?.()).toMatchObject({
      itemsProcessed: 1,
      total: 1,
      description: "Up to date (0 made)",
    });
  });

  it("re-reads the list mid-pass so new files are not left for the next one", async () => {
    const clock = fakeClock();
    const [a, b, added] = [
      await cachedVideo("a.mp4"),
      await cachedVideo("b.mp4"),
      await cachedVideo("added.mp4"),
    ];
    const { database, calls } = fakeDatabase([
      [a, b],
      [added, a, b],
    ]);
    // Busy until eleven minutes in, so the refresh is due by the second file.
    const runner = mod.processThumbnailBackfill(database, config, {
      ...clock,
      getLoad: () => (clock.now() < 11 * 60_000 ? 1 : 0),
    });
    await runner.onComplete();
    expect(calls()).toBe(2);
    expect(await runner.getStatus?.()).toMatchObject({ itemsProcessed: 3, total: 3 });
  });

  const face = (name: string, faceId: number) => ({
    path: `/${name}`,
    fileName: name,
    box: { x: 0.5, y: 0.4, width: 0.1, height: 0.2 },
    mimeType: "image/jpeg",
    dimensionWidth: null,
    dimensionHeight: null,
    regions: null,
    faceId,
  });

  it("starts each pass with the People list's face crops, making only the missing ones", async () => {
    const { getImageCropCachePath } = await import("./convertImage.ts");
    const { faceCropRegion } = await import("@photrix/api-contract/face-crop");
    const { default: sharp } = await import("sharp");
    const library = join(tempRoot, "library");
    const cropPath = (name: string) => {
      const { x, y, w, h } = faceCropRegion(face(name, 0).box);
      return getImageCropCachePath(
        join(library, name),
        { x, y, width: w, height: h },
        320,
      );
    };
    await touch(cropPath("cached-face.jpg"));
    await mkdir(library, { recursive: true });
    await sharp({ create: { width: 640, height: 480, channels: 3, background: "teal" } })
      .jpeg()
      .toFile(join(library, "missing-face.jpg"));

    const events: string[] = [];
    const { database } = fakeDatabase([[await cachedVideo("after-faces.mp4")]]);
    const list = database.tasks.getThumbnailBackfillCandidates;
    database.tasks.getThumbnailBackfillCandidates = () => {
      events.push("grid");
      return list();
    };
    const run = () =>
      mod.processThumbnailBackfill(
        database,
        {
          ...config,
          listPeopleFaces: async () => {
            events.push("faces");
            return [face("cached-face.jpg", 1), face("missing-face.jpg", 2)];
          },
        },
        { ...fakeClock(), getLoad: () => 0 },
      );

    const first = run();
    await first.onComplete();
    expect(events).toEqual(["faces", "grid"]);
    expect((await first.getStatus()).description).toBe("Up to date (1 made)");
    const { width, height } = await sharp(cropPath("missing-face.jpg")).metadata();
    expect(Math.max(width ?? 0, height ?? 0)).toBeLessThanOrEqual(320);

    const second = run();
    await second.onComplete();
    expect((await second.getStatus()).description).toBe("Up to date (0 made)");
  });

  it("still makes the grid's thumbnails when the faces can't be listed or cut", async () => {
    const outcome = async (
      name: string,
      listPeopleFaces: () => Promise<ReturnType<typeof face>[]>,
    ) => {
      const runner = mod.processThumbnailBackfill(
        fakeDatabase([[await cachedVideo(name)]]).database,
        { ...config, listPeopleFaces },
        { ...fakeClock(), getLoad: () => 0 },
      );
      await runner.onComplete();
      const { itemsProcessed, description } = await runner.getStatus();
      return { itemsProcessed, description };
    };
    expect(
      await outcome("after-failure.mp4", () =>
        Promise.reject(new Error("index is busy")),
      ),
    ).toEqual({ itemsProcessed: 1, description: "Up to date (0 made)" });
    const gone = async () => [face("no-such-file.jpg", 3)];
    expect(await outcome("after-gone.mp4", gone)).toEqual({
      itemsProcessed: 1,
      description: "Up to date (0 made, 1 failed)",
    });
    // Not tried again straight away on the next pass.
    expect(await outcome("after-gone.mp4", gone)).toEqual({
      itemsProcessed: 1,
      description: "Up to date (0 made)",
    });
  });

  it("leaves the face crops alone while its flag is off, on a retry, and for unreadable files", async () => {
    let listed = 0;
    let enabled = false;
    const listPeopleFaces = async () => {
      listed += 1;
      return [face("damaged-face.jpg", 4)];
    };
    const damaged = join(tempRoot, "library", "damaged-face.jpg");
    await touch(damaged);
    const { readFingerprint } = await import("./diagnoseUnreadable.ts");
    const fingerprint = await readFingerprint(damaged);
    const { database } = fakeDatabase([[await cachedVideo("flagged.mp4")]]);
    database.unreadable.getFingerprints = async () =>
      new Map([["/damaged-face.jpg", fingerprint]]);

    const clock = fakeClock();
    const runner = mod.processThumbnailBackfill(
      database,
      { ...config, isEnabled: () => enabled, listPeopleFaces },
      {
        now: clock.now,
        getLoad: () => 0,
        sleep: async (ms: number) => {
          expect(listed).toBe(0);
          enabled = true;
          await clock.sleep(ms);
        },
      },
    );
    await runner.onComplete();
    expect(listed).toBe(1);
    expect((await runner.getStatus()).description).toBe("Up to date (0 made)");

    const retry = mod.processThumbnailBackfill(
      database,
      { ...config, listPeopleFaces },
      { ...fakeClock(), getLoad: () => 0 },
      new Set(["/other.jpg"]),
    );
    await retry.onComplete();
    expect(listed).toBe(1);
  });

  it("waits while its feature flag is off, and carries on once it is switched on", async () => {
    const clock = fakeClock();
    let enabled = false;
    const { database } = fakeDatabase([[await cachedVideo("later.mp4")]]);
    const runner = mod.processThumbnailBackfill(
      database,
      { ...config, isEnabled: () => enabled },
      {
        ...clock,
        getLoad: () => 0,
        sleep: async (ms: number) => {
          await clock.sleep(ms);
          enabled = true; // switched on while it waited
        },
      },
    );
    await runner.onComplete();
    expect(clock.sleeps[0]).toBe(5_000);
    expect(await runner.getStatus?.()).toMatchObject({ itemsProcessed: 1, total: 1 });
  });
});
