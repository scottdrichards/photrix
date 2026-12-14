import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type http from "node:http";
import { overrideConfig } from "../config/config.fixture.ts";

const SHARE_SECRET = "test-share-secret-of-at-least-32-chars";

const makeReq = (token: string | null) =>
  ({
    url: "/api/auth/share-token",
    headers: {
      host: "localhost",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  }) as http.IncomingMessage;

const load = async () => {
  const authService = await import("./authService.ts");
  const { resolveRouteCaller } = await import("./routeAuth.ts");
  return { authService, resolveRouteCaller };
};

afterEach(() => {
  overrideConfig({ PHOTRIX_ACCOUNTS: undefined, PHOTRIX_SHARE_TOKEN_SECRET: undefined });
  jest.resetModules();
});

const signInOn = () =>
  overrideConfig({
    PHOTRIX_ACCOUNTS: JSON.stringify([{ username: "alice", password: "pw" }]),
    PHOTRIX_SHARE_TOKEN_SECRET: SHARE_SECRET,
  });

describe("resolveRouteCaller", () => {
  it("asks for sign-in when there is no valid token", async () => {
    signInOn();
    const { resolveRouteCaller } = await load();
    expect(resolveRouteCaller(makeReq(null), "owner")).toMatchObject({ status: 401 });
    expect(resolveRouteCaller(makeReq("not-a-token"), "session")).toMatchObject({
      status: 401,
    });
  });

  it("answers 404, not 401, when sign-in is off, so the client keeps the app open", async () => {
    const { resolveRouteCaller } = await load();
    expect(resolveRouteCaller(makeReq(null), "session")).toMatchObject({ status: 404 });
  });

  it("lets a login session act for its account on either kind of route", async () => {
    signInOn();
    const { authService, resolveRouteCaller } = await load();
    const token = authService.issueToken("alice");
    expect(resolveRouteCaller(makeReq(token), "session")).toEqual({
      username: "alice",
      token,
    });
    expect(resolveRouteCaller(makeReq(token), "owner")).toEqual({
      username: "alice",
      token,
    });
    await authService.revokeToken(token);
  });

  it("lets an API key mint for its owner but not manage the account", async () => {
    signInOn();
    const { authService, resolveRouteCaller } = await load();
    const key = authService.issueApiToken("alice", "mcp").token;
    expect(resolveRouteCaller(makeReq(key), "owner")).toEqual({
      username: "alice",
      token: key,
    });
    expect(resolveRouteCaller(makeReq(key), "session")).toMatchObject({ status: 403 });
  });

  it("refuses a share link on both kinds of route", async () => {
    signInOn();
    const { authService, resolveRouteCaller } = await load();
    const share = authService.issueShareToken({ filter: { rating: { min: 4 } } });
    expect(resolveRouteCaller(makeReq(share), "owner")).toMatchObject({ status: 403 });
    expect(resolveRouteCaller(makeReq(share), "session")).toMatchObject({ status: 403 });
  });

  it("refuses a credential that has no resolvable owner", async () => {
    signInOn();
    const authService = await import("./authService.ts");
    jest.unstable_mockModule("./authService.ts", () => ({
      ...authService,
      validateToken: () => true,
      getTokenOwner: () => null,
    }));
    const { resolveRouteCaller } = await import("./routeAuth.ts");
    expect(resolveRouteCaller(makeReq("orphan"), "owner")).toMatchObject({ status: 403 });
  });
});
