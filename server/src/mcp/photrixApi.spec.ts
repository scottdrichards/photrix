import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { config } from "../config/config.ts";
import { createPhotrixApi } from "./photrixApi.ts";

describe("errors shown to MCP clients", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["unreachable", new Error("connect ECONNREFUSED"), /Could not reach Photrix/],
    [
      "too slow",
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      /timed out/,
    ],
  ])("don't name the server's address when it is %s", async (_name, cause, expected) => {
    jest.spyOn(globalThis, "fetch").mockRejectedValue(cause);
    const failure = await createPhotrixApi("token")
      .getDateRange()
      .then(
        () => null,
        (error: Error) => error,
      );
    expect(failure?.message).toMatch(expected);
    expect(failure?.message).not.toContain(config().mcp.baseUrl);
    expect(failure?.message).not.toContain("ECONNREFUSED");
  });

  it("say how long to wait when Photrix is limiting the key", async () => {
    jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json(
          { error: "Too many requests" },
          { status: 429, headers: { "retry-after": "4" } },
        ),
      );
    const api = createPhotrixApi("token");
    await expect(api.getDateRange()).rejects.toThrow(/limiting requests.*4 s/);
    await expect(api.fetchImage("/a.jpg", 320)).rejects.toThrow(/limiting requests.*4 s/);
  });
});

describe("library-wide reads", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("send the caller's key to the endpoints Photrix serves them from", async () => {
    const fetched = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ suggestions: [{ value: "beach & sea", count: 2 }] }),
      );
    const api = createPhotrixApi("caller-key");

    const values = await api.listFieldValues({
      field: "tags",
      search: "beach & sea",
      limit: 10,
    });
    await api.getDateHistogram();

    expect(values).toEqual([{ value: "beach & sea", count: 2 }]);
    const urls = fetched.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0].pathname).toBe("/api/suggestions");
    expect(Object.fromEntries(urls[0].searchParams)).toEqual({
      field: "tags",
      q: "beach & sea",
      limit: "10",
      includeCounts: "true",
    });
    expect(urls[1].pathname).toBe("/api/files/");
    expect(Object.fromEntries(urls[1].searchParams)).toEqual({
      aggregate: "dateHistogram",
      includeSubfolders: "true",
    });
    for (const [, init] of fetched.mock.calls) {
      expect(init?.headers).toMatchObject({ Authorization: "Bearer caller-key" });
    }
  });
});
