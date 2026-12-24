import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PhotrixApi } from "./photrixApi.ts";
import { connect, fakeApi } from "./buildServer.fixture.ts";
import {
  DATABASE_TEST_TIMEOUT_MS,
  withTempDb,
} from "../indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

beforeEach(() => {
  jest.resetModules();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const down = () => Promise.reject(new Error("Photrix API returned 500"));

describe("library MCP tools", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });
  const open = async (overrides: Partial<PhotrixApi> = {}) => {
    const fake = fakeApi(overrides);
    const session = await connect(fake.api);
    close = session.close;
    return { ...session, queries: fake.queries };
  };

  it.each([
    ["list_values", { field: "tags" }, { listFieldValues: down }],
    ["photos_near", { latitude: 0, longitude: 0 }, { queryFiles: down }],
    ["photo_timeline", {}, { getDateHistogram: down }],
  ])("%s reports an API failure as a tool error", async (tool, args, overrides) => {
    const { call } = await open(overrides);

    const result = await call(tool, args);

    expect(result.isError).toBe(true);
    expect(result.text).toBe("Photrix API returned 500");
  });

  describe("list_values", () => {
    it("lists values with counts and says when the list may be cut off", async () => {
      const asked: unknown[] = [];
      const { call } = await open({
        listFieldValues: async (opts) => {
          asked.push(opts);
          return [
            { value: "beach", count: 12 },
            { value: "birthday", count: 3 },
          ];
        },
      });

      const cut = await call("list_values", { field: "tags", search: "b", limit: 2 });
      const whole = await call("list_values", { field: "tags" });

      expect(asked).toEqual([
        { field: "tags", search: "b", limit: 2 },
        { field: "tags", limit: 50 },
      ]);
      expect(cut.text).toContain("2 tags value(s):\n- beach (12)\n- birthday (3)");
      expect(cut.text).toContain("There may be more");
      expect(whole.text).not.toContain("There may be more");
    });

    it("says so when nothing matches", async () => {
      const { call } = await open();

      const searched = await call("list_values", { field: "lens", search: "zzz" });
      const all = await call("list_values", { field: "lens" });

      expect(searched.isError).toBeFalsy();
      expect(searched.text).toBe('No lens values contain "zzz".');
      expect(all.text).toBe("No files have any lens values.");
    });

    it("refuses a field it doesn't offer and more values than Photrix returns", async () => {
      const { call } = await open();

      expect((await call("list_values", { field: "fileName" })).isError).toBe(true);
      expect((await call("list_values", { field: "tags", limit: 101 })).isError).toBe(
        true,
      );
    });
  });

  describe("photos_near", () => {
    it("asks for one sorted page and says how to get the next", async () => {
      const { call, queries } = await open();

      const { text } = await call("photos_near", {
        latitude: 48.86,
        longitude: 2.35,
        sort: "best",
        limit: 2,
        page: 2,
      });

      expect(queries[0]).toMatchObject({ pageSize: 2, page: 2, sort: "rating:desc" });
      expect(text).toContain("45 photo(s) within about 25 km of 48.86, 2.35");
      expect(text).toContain("Showing 3–4 of 45. Pass page: 3 for more.");
    });

    it("says so when there is nothing there, or no more", async () => {
      const { call } = await open({
        queryFiles: async (opts) => ({
          items: [],
          total: 0,
          page: opts.page ?? 1,
          pageSize: opts.pageSize,
        }),
      });
      const spot = { latitude: 48.86, longitude: 2.35 };

      const none = await call("photos_near", spot);
      const noMore = await call("photos_near", { ...spot, page: 2 });

      expect(none.isError).toBeFalsy();
      expect(none.text).toContain("No photos with GPS coordinates within about 25 km");
      expect(noMore.text).toContain("No more photos within about 25 km");
    });

    it("refuses coordinates that are not on the globe", async () => {
      const { call } = await open();

      for (const args of [
        { latitude: 91, longitude: 0 },
        { latitude: 0, longitude: 181 },
        { latitude: 0, longitude: 0, radiusKm: 0 },
      ]) {
        expect((await call("photos_near", args)).isError).toBe(true);
      }
    });

    // Run through the real filter compiler and SQLite, so a box the query layer
    // reads differently fails here.
    it.each([
      ["in the middle of the map", [48.86, 2.35, 25], ["paris"]],
      ["at the equator and the prime meridian", [0, 0, 100], ["origin"]],
      ["across the 180° meridian, from the west", [-17, 179.9, 100], ["fijiE", "fijiW"]],
      ["across the 180° meridian, from the east", [-17, -179.9, 100], ["fijiE", "fijiW"]],
      ["exactly on the 180° meridian", [-17, -180, 100], ["fijiE", "fijiW"]],
      ["over the north pole", [89.9, 0, 50], ["poleFarSide", "poleNear"]],
      ["at the south pole", [-90, 0, 50], ["southPole"]],
      ["with nothing around", [30, -40, 25], []],
    ])("finds what is there %s", async (_where, [latitude, longitude, radius], names) => {
      const { boxAround } = await import("./libraryTools.ts");
      const places: Record<string, [number, number]> = {
        paris: [48.85, 2.29],
        london: [51.5, -0.12],
        origin: [0.1, -0.1],
        fijiE: [-17, 179.95],
        fijiW: [-17, -179.95],
        poleNear: [89.8, 10],
        poleFarSide: [89.8, -170],
        southPole: [-89.9, 123],
      };
      await withTempDb(async (db) => {
        await db.files.addPaths([
          ...Object.keys(places).map((name) => `/${name}.jpg`),
          "/noGps.jpg",
        ]);
        for (const [name, [locationLatitude, locationLongitude]] of Object.entries(
          places,
        )) {
          await db.files.addOrUpdateFileData(`/${name}.jpg`, {
            mimeType: "image/jpeg",
            locationLatitude,
            locationLongitude,
            // The store only keeps EXIF fields once EXIF has been read.
            exifProcessedAt: "2026-01-01T00:00:00.000Z",
          });
        }
        await db.files.addOrUpdateFileData("/noGps.jpg", { mimeType: "image/jpeg" });

        const res = await db.queryFiles({
          filter: {
            operation: "and",
            conditions: boxAround(latitude, longitude, radius),
          },
          metadata: ["mimeType"],
          pageSize: 50,
        });

        expect(res.items.map((i) => i.fileName.replace(".jpg", "")).sort()).toEqual(
          names,
        );
      });
    });

    it("encloses the whole circle at high latitudes", async () => {
      const { boxAround } = await import("./libraryTools.ts");
      const [, longitudes] = boxAround(80, 0, 1000) as [
        unknown,
        { locationLongitude: { min: number; max: number } },
      ];
      // cos(lat) at the centre gives 51.8°; the circle really reaches 64.2°.
      expect(longitudes.locationLongitude.max).toBeCloseTo(64.2, 0);
      expect(longitudes.locationLongitude.min).toBeCloseTo(-64.2, 0);
    });
  });

  describe("photo_timeline", () => {
    const histogram = (start: number, sizeMs: number, counts: number[]) => ({
      buckets: counts.map((count, i) => ({
        start: start + i * sizeMs,
        end: start + (i + 1) * sizeMs,
        count,
      })),
      bucketSizeMs: sizeMs,
      minDate: start,
      maxDate: start + counts.length * sizeMs,
      grouping: "month" as const,
    });

    it("lists the slices that have photos", async () => {
      const { call } = await open({
        getDateHistogram: async () =>
          histogram(Date.UTC(2020, 0, 1), 10 * DAY_MS, [4, 0, 7]),
      });

      const { text } = await call("photo_timeline", {});

      expect(text).toBe(
        "Photos per time slice, oldest first:\n- 2020-01-01 to 2020-01-11: 4\n- 2020-01-21 to 2020-01-31: 7",
      );
    });

    it("gives times when a slice is shorter than a day", async () => {
      const { call } = await open({
        getDateHistogram: async () => histogram(Date.UTC(2020, 0, 1), DAY_MS / 4, [1, 2]),
      });

      const { text } = await call("photo_timeline", {});

      expect(text).toContain("- 2020-01-01 06:00 to 2020-01-01 12:00: 2");
    });

    it("tells an undated library from one with a single date", async () => {
      const empty = { buckets: [], bucketSizeMs: 0, grouping: "day" as const };
      const at = Date.UTC(2020, 0, 2);
      let result = {
        ...empty,
        minDate: null as number | null,
        maxDate: null as number | null,
      };
      const { call } = await open({ getDateHistogram: async () => result });

      expect((await call("photo_timeline", {})).text).toBe(
        "The library has no dated photos yet.",
      );
      result = { ...empty, minDate: at, maxDate: at };
      expect((await call("photo_timeline", {})).text).toContain(
        "all taken at the same time, on 2020-01-02",
      );
    });
  });
});
