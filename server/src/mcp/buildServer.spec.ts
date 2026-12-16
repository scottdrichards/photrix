import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { overrideConfig } from "../config/config.fixture.ts";
import { connect, fakeApi, PEOPLE } from "./buildServer.fixture.ts";

beforeEach(() => {
  jest.resetModules();
});

describe("resolvePerson", () => {
  it("prefers an exact name, then a unique prefix, then every word", async () => {
    const { resolvePerson } = await import("./toolHelpers.ts");
    expect(resolvePerson(PEOPLE, "bob example").match?.id).toBe("person-2");
    expect(resolvePerson(PEOPLE, "Bob").match?.id).toBe("person-2");
    expect(resolvePerson(PEOPLE, "alice example").match?.id).toBe("person-1");
  });

  it("reports an ambiguous name instead of guessing", async () => {
    const { resolvePerson } = await import("./toolHelpers.ts");
    const result = resolvePerson(PEOPLE, "Ali");
    expect(result.match).toBeUndefined();
    expect(result.candidates.map((c) => c.id)).toEqual(["person-1", "person-3"]);
  });

  it("finds nobody for an unknown name", async () => {
    const { resolvePerson } = await import("./toolHelpers.ts");
    expect(resolvePerson(PEOPLE, "Zed").candidates).toEqual([]);
  });
});

describe("photrix MCP tools", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    overrideConfig({ PHOTRIX_PUBLIC_URL: undefined });
  });

  it("asks Photrix for one sorted page rather than sorting a big page itself", async () => {
    const { api, queries } = fakeApi();
    const session = await connect(api);
    close = session.close;

    const result = await session.call("on_this_day", { month: 1, day: 2, limit: 5 });

    expect(queries[0]).toMatchObject({ pageSize: 5, page: 1, sort: "rating:desc" });
    expect(result.text).toContain("Showing 1–2 of 45. Pass page: 2 for more.");
  });

  it("looks a person up by first name and queries their photos with the face filter", async () => {
    const { api, queries } = fakeApi();
    const session = await connect(api);
    close = session.close;

    const result = await session.call("get_person_photos", {
      person: "bob",
      dateFrom: "2020-01-01",
      dateTo: "2020-12-31",
      sort: "best",
      page: 2,
      limit: 10,
    });

    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("person-2 (Bob Example)");
    expect(queries[0]).toMatchObject({ page: 2, pageSize: 10, sort: "rating:desc" });
    expect(queries[0].filter).toEqual({
      operation: "and",
      conditions: [
        { faceCluster: [2] },
        {
          dateTaken: {
            min: Date.parse("2020-01-01"),
            max: Date.parse("2020-12-31") + 24 * 60 * 60 * 1000 - 1,
          },
        },
      ],
    });
  });

  it("lists the candidates when a name is ambiguous", async () => {
    const { api } = fakeApi();
    const session = await connect(api);
    close = session.close;

    const result = await session.call("get_person_photos", { person: "Ali" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("person-1 (Alice Diane Example)");
    expect(result.text).toContain("person-3 (Alison Other)");
  });

  it("filters list_people by name and counts faces, not photos", async () => {
    const { api } = fakeApi();
    const session = await connect(api);
    close = session.close;

    const result = await session.call("list_people", { name: "example" });

    expect(result.text).toContain("person-1: Alice Diane Example — 50 face(s)");
    expect(result.text).toContain("person-2: Bob Example");
    expect(result.text).not.toContain("person-3");
  });

  it("links results to the public URL when one is configured", async () => {
    const { api } = fakeApi();
    const session = await connect(api, {
      PHOTRIX_PUBLIC_URL: "https://photos.example.com/",
    });
    close = session.close;

    const result = await session.call("query_photos", { minRating: 5 });

    expect(result.text).toContain(
      "view: https://photos.example.com/?preview=%2F2020%2Fa.jpg",
    );
    expect(result.text).toContain("/2021/b.mp4 — video");
  });

  // A bare /api/files link carries no sign-in (the web app keeps its token in
  // local storage and sends it as a header), so it fails even for someone
  // signed in to Photrix in that browser. Every view link must open the web
  // app's viewer instead, and the photo's path must survive the trip intact.
  it("links every result to the web app's viewer, never to a raw file", async () => {
    const folder = "/2016/12/Wedding/Temple/";
    const fileName = "Brady Peterson - Wedding 2016-12-28 Sarah & Scott-142.jpg";
    const path = `${folder}${fileName}`;
    const item = { folder, fileName, rating: 5, dateTaken: Date.UTC(2016, 11, 28) };
    const { api } = fakeApi({
      searchPhotos: async () => ({ items: [item], total: 1, query: "wedding" }),
      queryFiles: async (opts) => ({
        items: [item],
        total: 1,
        page: 1,
        pageSize: opts.pageSize,
      }),
      getFile: async () => item,
    });
    const session = await connect(api, {
      PHOTRIX_PUBLIC_URL: "https://photos.example.com",
    });
    close = session.close;

    const results = await Promise.all([
      session.call("search_photos", { query: "wedding" }),
      session.call("query_photos", { minRating: 5 }),
      session.call("on_this_day", { month: 12, day: 28 }),
      session.call("get_person_photos", { person: "bob" }),
      session.call("get_photo_details", { path }),
    ]);

    for (const result of results) {
      expect(result.isError).toBeFalsy();
      expect(result.text).not.toContain("/api/files");
      expect(result.text).not.toContain("token");
      const links = [...result.text.matchAll(/view: (\S+)/g)].map((m) => new URL(m[1]));
      expect(links).toHaveLength(1);
      expect(links[0].origin).toBe("https://photos.example.com");
      expect(links[0].pathname).toBe("/");
      expect(links[0].searchParams.get("preview")).toBe(path);
    }
  });

  it("maps image sizes onto Photrix's standard heights and flags video frames", async () => {
    const { api, imageHeights } = fakeApi();
    const session = await connect(api);
    close = session.close;

    await session.call("get_photo_image", { path: "/2020/a.jpg" });
    await session.call("get_photo_image", { path: "/2020/a.jpg", size: "small" });
    const video = await session.call("get_photo_image", { path: "/2021/b.MP4" });

    expect(imageHeights).toEqual([1080, 320, 1080]);
    expect(video.text).toContain("is a video; this is a still frame");
  });

  it("rejects a size larger than the server can bound", async () => {
    const { api } = fakeApi();
    const session = await connect(api);
    close = session.close;

    const result = await session.call("get_photo_image", { path: "/a.jpg", size: 4096 });

    expect(result.isError).toBe(true);
  });
  it("finds photos with an exact number of faces that include the named people", async () => {
    const { api, queries } = fakeApi();
    const session = await connect(api);
    close = session.close;

    await session.call("query_photos", {
      people: ["Bob", "person-4"],
      peopleMatch: "any",
      minFaces: 4,
      maxFaces: 4,
    });

    expect(queries[0].filter).toEqual({
      operation: "and",
      conditions: [
        { operation: "or", conditions: [{ faceCluster: 2 }, { faceCluster: 4 }] },
        { faceCount: { min: 4, max: 4 } },
        { mimeType: { startsWith: "image/" } },
      ],
    });
  });
  it("finds photos of exactly the named people and no one else", async () => {
    const { api, queries } = fakeApi();
    const session = await connect(api);
    close = session.close;

    await session.call("query_photos", {
      people: ["Bob", "person-4"],
      peopleMatch: "only",
    });

    expect(queries[0].filter).toEqual({
      operation: "and",
      conditions: [{ faceCluster: [2, 4] }, { faceClusterOnly: [2, 4] }],
    });
  });
});
