import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { createPhotrixApi, encodeRelativePath, viewUrl } from "./photrixApi.ts";

describe("encodeRelativePath", () => {
  it("encodes each segment and drops the leading slash", () => {
    expect(encodeRelativePath("/2023/trip/#2 a?b.jpg")).toBe("2023/trip/%232%20a%3Fb.jpg");
  });

  it.each([
    ["/..jpg", "..jpg"],
    ["/a/..hidden/x.jpg", "a/..hidden/x.jpg"],
    ["/a/b.c.jpg", "a/b.c.jpg"],
    ["/a/.jpg", "a/.jpg"],
    ["/a/...", "a/..."],
    ["/a/x..", "a/x.."],
    ["/a/.../b.jpg", "a/.../b.jpg"],
  ])("keeps ordinary names that contain dots: %s", (input, expected) => {
    expect(encodeRelativePath(input)).toBe(expected);
  });

  it("keeps an already-encoded spelling as literal text", () => {
    // `%` itself is encoded, so the server sees a file called `%2e%2e`, not `..`.
    expect(encodeRelativePath("/a/%2e%2e/b.jpg")).toBe("a/%252e%252e/b.jpg");
    expect(encodeRelativePath("/a/..%2f..%2fx")).toBe("a/..%252f..%252fx");
    expect(encodeRelativePath("/a/..\\..\\x")).toBe("a/..%5C..%5Cx");
  });

  it.each([
    "/a/../../api/feedback",
    "../x.jpg",
    "/a/./b.jpg",
    "/a/..",
    "/..",
    "/.",
    "a/b/../c.jpg",
    "//../x",
    "",
    "/",
  ])("refuses %j", (path) => {
    expect(() => encodeRelativePath(path)).toThrow("Not a library path");
  });
});

describe("photo paths in requests", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    jest.restoreAllMocks();
  });

  const recordFetch = () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "image/jpeg" },
      });
    }) as unknown as typeof fetch;
    return urls;
  };

  it("fetchImage sends nothing for a dot-segment path", async () => {
    const urls = recordFetch();
    await expect(createPhotrixApi("t").fetchImage("/a/../../api/feedback", 100)).rejects.toThrow(
      "Not a library path",
    );
    expect(urls).toEqual([]);
  });

  it("updateFile sends nothing for a dot-segment path", async () => {
    const urls = recordFetch();
    await expect(createPhotrixApi("t").updateFile("/a/%2e%2e/../b.jpg", {})).rejects.toThrow(
      "Not a library path",
    );
    expect(urls).toEqual([]);
  });

  it("viewUrl refuses a dot-segment path", () => {
    expect(() => viewUrl("/a/../../api/feedback")).toThrow("Not a library path");
  });

  it("fetchImage and updateFile reach the file route for a name with dots", async () => {
    const urls = recordFetch();
    const api = createPhotrixApi("t");
    await api.fetchImage("/trips/..jpg", 100);
    await api.updateFile("/trips/v1.2..final.jpg", {});
    expect(new URL(urls[0]).pathname).toBe("/api/files/trips/..jpg");
    expect(new URL(urls[1]).pathname).toBe("/api/files/trips/v1.2..final.jpg");
    expect(new URL(viewUrl("/trips/..jpg")).pathname).toBe("/api/files/trips/..jpg");
  });

  it("an encoded dot-segment stays inside the file route", async () => {
    const urls = recordFetch();
    await createPhotrixApi("t").fetchImage("/a/%2e%2e/b.jpg", 100);
    expect(new URL(urls[0]).pathname).toBe("/api/files/a/%252e%252e/b.jpg");
  });
});
