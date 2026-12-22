import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { config } from "../config/config.ts";
import { createPhotrixApi } from "./photrixApi.ts";

describe("errors shown to MCP clients", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["unreachable", new Error("connect ECONNREFUSED"), /Could not reach Photrix/],
    ["too slow", Object.assign(new Error("aborted"), { name: "AbortError" }), /timed out/],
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
});
