import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { FileMetadataPatch } from "./photrixApi.ts";
import { connect, fakeApi } from "./buildServer.fixture.ts";

beforeEach(() => {
  jest.resetModules();
});

const PHOTO = {
  folder: "/2020/",
  fileName: "a.jpg",
  rating: 3,
  tags: ["beach", "family"],
  description: "Old caption",
  dateTaken: Date.UTC(2020, 6, 4),
};

describe("photo MCP tools", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("describes a photo with its faces", async () => {
    const { api } = fakeApi({
      getFile: async () => PHOTO,
      getFacesForFile: async () => [
        {
          faceId: 1,
          box: { x: 0, y: 0, width: 1, height: 1 },
          personId: "person-2",
          name: "Bob",
        },
        {
          faceId: 2,
          box: { x: 0, y: 0, width: 1, height: 1 },
          personId: "unclustered-2",
          name: null,
          unclustered: true,
        },
      ],
    });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("get_photo_details", { path: "/2020/a.jpg" });

    expect(text).toContain("Date taken: 2020-07-04");
    expect(text).toContain("Rating: 3/5");
    expect(text).toContain("Tags: beach, family");
    expect(text).toContain("- face 1: person-2 (Bob)");
    expect(text).toContain("- face 2: not assigned to anyone");
  });

  it("adds and removes tags against the current list and reports the old values", async () => {
    const patches: FileMetadataPatch[] = [];
    const { api } = fakeApi({
      getFile: async () => PHOTO,
      updateFile: async (_path, patch) => {
        patches.push(patch);
      },
    });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("update_photo", {
      path: "/2020/a.jpg",
      addTags: ["vacation"],
      removeTags: ["family"],
      rating: 0,
    });

    expect(patches).toEqual([{ rating: null, tags: ["beach", "vacation"] }]);
    expect(text).toContain("rating cleared (was 3)");
    expect(text).toContain("(were beach, family)");
  });

  it("changes nothing for a file that isn't there", async () => {
    const patches: FileMetadataPatch[] = [];
    const { api } = fakeApi({
      updateFile: async (_path, patch) => {
        patches.push(patch);
      },
    });
    const client = await connect(api);
    close = client.close;

    const { isError } = await client.call("update_photo", {
      path: "/nope.jpg",
      rating: 5,
    });

    expect(isError).toBe(true);
    expect(patches).toEqual([]);
  });
});
