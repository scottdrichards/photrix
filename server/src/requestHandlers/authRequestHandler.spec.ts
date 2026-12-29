import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { overrideConfig } from "../config/config.fixture.ts";

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
  overrideConfig({ PHOTRIX_SHARE_TOKEN_SECRET: undefined });
});

const createJsonResponse = () => {
  let status = 0;
  let body = "";
  const res = {
    setHeader: jest.fn(),
    writeHead: jest.fn((code: number) => {
      status = code;
      return res;
    }),
    end: jest.fn((chunk?: string) => {
      if (chunk) body += chunk;
      return res;
    }),
  } as unknown as http.ServerResponse;
  return {
    res,
    getStatus: () => status,
    getJson: () => JSON.parse(body) as { token?: string; count?: number },
  };
};

const makeReq = (token: string, body: unknown, url = "/api/auth/share-token") => {
  const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
  req.url = url;
  req.headers = {
    host: "localhost",
    authorization: `Bearer ${token}`,
  };

  queueMicrotask(() => {
    req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });

  return req;
};

// Share titling only reaches the database to resolve face-cluster names, which
// none of these filters use.
const fakeDatabase = {
  faces: {
    getFaceClusterNames: () => Promise.resolve(new Map<number, string>()),
  },
} as unknown as import("../indexDatabase/indexDatabase.ts").IndexDatabase;

// Runs the handler as createServer runs its route, whose `auth: "owner"`
// resolves the account the link is recorded under.
const loadShareHandler = async () => {
  const { authShareTokenHandler } = await import("./authRequestHandler.ts");
  const { resolveRouteCaller } = await import("../auth/routeAuth.ts");
  return async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    database: import("../indexDatabase/indexDatabase.ts").IndexDatabase,
  ) => {
    const caller = resolveRouteCaller(req, "owner");
    if ("status" in caller) throw new Error(`Route refused the caller: ${caller.status}`);
    await authShareTokenHandler(req, res, database, caller.username);
  };
};

describe("authShareTokenHandler", () => {
  it("stores a stateless live semantic share definition in the token", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    await handler(
      makeReq(authToken, {
        filter: { rating: { min: 4 } },
        semanticQuery: "sunset beach",
        // A client from before the kinds merged names an old source.
        searchSources: ["image"],
      }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(200);
    const shareToken = getJson().token;
    expect(shareToken).toBeDefined();
    expect(authService.getShareScope(shareToken ?? "")).toEqual({
      filter: {
        rating: { min: 4 },
      },
      semanticQuery: "sunset beach",
      // Bounded by what the search finds, set by the server and not the client.
      searchResults: true,
      searchSources: ["semantic"],
      // No PHOTRIX_OLLAMA_URL in tests, so the deterministic facet summary
      // stands in for the generated title.
      description: '"sunset beach" · Only favorites, 4 stars or more',
    });

    await authService.revokeToken(authToken);
    if (shareToken) await authService.revokeToken(shareToken);
  });

  it("keeps the view and the whole-folder setting, and takes no scope from the view", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    await handler(
      makeReq(authToken, {
        filter: { rating: { min: 4 } },
        expandToFolder: true,
        // Neither can be asked for: one is the server's, one is another link's.
        searchResults: true,
        view: "/trip?rating=min4&expand=1&token=someone-elses",
      }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(200);
    expect(authService.getShareScope(getJson().token ?? "")).toEqual({
      filter: { rating: { min: 4 } },
      expandToFolder: true,
      view: "/trip?rating=min4&expand=1",
      description: "Only favorites, 4 stars or more",
    });
    await authService.revokeToken(authToken);
  });

  it("rejects invalid semantic share source lists", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus } = createJsonResponse();

    await handler(
      makeReq(authToken, {
        filter: {},
        semanticQuery: "sunset beach",
        searchSources: ["bogus"],
      }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(400);

    await authService.revokeToken(authToken);
  });

  it("allows live semantic shares without resolving them up front", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    await handler(
      makeReq(authToken, {
        filter: {},
        semanticQuery: "sunset beach",
        searchSources: ["image"],
      }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(200);
    expect(getJson().token).toBeDefined();

    await authService.revokeToken(authToken);
  });

  it.each([
    ["an empty filter", {}],
    ["a root folder", { folder: { folder: "/", recursive: true } }],
    ["an injected field name", { "1) OR (1": "x" }],
  ])("refuses a share scoped by %s", async (_label, filter) => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    await handler(makeReq(authToken, { filter }), res, fakeDatabase);

    expect(getStatus()).toBe(400);
    expect(getJson().token).toBeUndefined();

    await authService.revokeToken(authToken);
  });

  it("shares the whole library only when asked for by name (feedback #187)", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    await handler(
      makeReq(authToken, { filter: {}, wholeLibrary: true }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(200);
    const shareToken = getJson().token ?? "";
    expect(authService.getShareScope(shareToken)).toEqual({
      filter: {},
      wholeLibrary: true,
      description: "All photos",
    });

    await authService.revokeToken(authToken);
    await authService.revokeToken(shareToken);
  });

  it("doesn't record a whole-library flag on a link that is scoped anyway", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getJson } = createJsonResponse();

    await handler(
      makeReq(authToken, { filter: { rating: { min: 4 } }, wholeLibrary: true }),
      res,
      fakeDatabase,
    );

    const shareToken = getJson().token ?? "";
    expect(authService.getShareScope(shareToken)?.wholeLibrary).toBeUndefined();

    await authService.revokeToken(authToken);
    await authService.revokeToken(shareToken);
  });

  it("refuses a whole-library share whose filter can't compile", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus } = createJsonResponse();

    await handler(
      makeReq(authToken, { filter: { "1) OR (1": "x" }, wholeLibrary: true }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(400);

    await authService.revokeToken(authToken);
  });

  it("refuses an injected field name on a semantic share", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus } = createJsonResponse();

    await handler(
      makeReq(authToken, { filter: { "1) OR (1": "x" }, semanticQuery: "sunset" }),
      res,
      fakeDatabase,
    );

    expect(getStatus()).toBe(400);

    await authService.revokeToken(authToken);
  });

  it("dryRun reports the share size without minting a token", async () => {
    overrideConfig({
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    const authService = await import("../auth/authService.ts");
    const authToken = authService.issueToken();
    const handler = await loadShareHandler();
    const { res, getStatus, getJson } = createJsonResponse();

    const queryFiles = jest.fn(() => Promise.resolve({ items: [], total: 4321 }));
    const database = {
      queryFiles,
      faces: {
        getFaceClusterNames: () => Promise.resolve(new Map<number, string>()),
      },
      maintenance: { getDefaultExclusionFilter: async () => null },
    } as unknown as import("../indexDatabase/indexDatabase.ts").IndexDatabase;

    await handler(
      makeReq(
        authToken,
        { filter: { rating: { min: 4 } } },
        "/api/auth/share-token?dryRun=1",
      ),
      res,
      database,
    );

    expect(getStatus()).toBe(200);
    expect(getJson().count).toBe(4321);
    // A preflight must not leave a usable link behind.
    expect(getJson().token).toBeUndefined();
    expect(queryFiles).toHaveBeenCalled();
  });
});

// Registration used to take the username from the request body, so any signed-in
// user — or an API key — could add a passkey to another account and sign in as it.
describe("passkey registration", () => {
  const mockPasskeys = () => {
    const generatePasskeyRegistrationOptions = jest.fn(async () => ({
      options: {},
      sessionId: "s1",
    }));
    const verifyPasskeyRegistration = jest.fn(async () => true);
    jest.unstable_mockModule("../auth/passkeyService.ts", () => ({
      isPasskeySupported: () => true,
      isPublicOriginConfigured: () => true,
      generatePasskeyRegistrationOptions,
      verifyPasskeyRegistration,
      generatePasskeyAuthenticationOptions: jest.fn(),
      verifyPasskeyAuthentication: jest.fn(),
    }));
    return { generatePasskeyRegistrationOptions, verifyPasskeyRegistration };
  };

  it("registers for the account the route resolved", async () => {
    const { generatePasskeyRegistrationOptions } = mockPasskeys();
    const { passkeyRegistrationOptionsHandler } = await import("./authRequestHandler.ts");
    const { res, getStatus } = createJsonResponse();

    await passkeyRegistrationOptionsHandler(res, "alice");

    expect(getStatus()).toBe(200);
    expect(generatePasskeyRegistrationOptions).toHaveBeenCalledWith("alice");
  });

  it("verifies a registration only for the account that started it", async () => {
    const { verifyPasskeyRegistration } = mockPasskeys();
    const { passkeyRegistrationVerifyHandler } = await import("./authRequestHandler.ts");
    const { res, getStatus } = createJsonResponse();

    await passkeyRegistrationVerifyHandler(
      makeReq(
        "unused",
        { sessionId: "s1", response: { id: "x" } },
        "/api/auth/passkey/registration-verify",
      ),
      res,
      "alice",
    );

    expect(getStatus()).toBe(200);
    expect(verifyPasskeyRegistration).toHaveBeenCalledWith("s1", { id: "x" }, "alice");
  });
});

// The MCP server's OAuth page signs in with a passkey through these two
// endpoints, binding the challenge to its request; failures count against the
// same per-address login budget as passwords.
describe("passkey sign-in", () => {
  const mockPasskeys = (verified: string | null) => {
    const generatePasskeyAuthenticationOptions = jest.fn(async () => ({
      options: { challenge: "c" },
      sessionId: "s1",
    }));
    const verifyPasskeyAuthentication = jest.fn(async () => verified);
    jest.unstable_mockModule("../auth/passkeyService.ts", () => ({
      isPasskeySupported: () => true,
      isPublicOriginConfigured: () => true,
      generatePasskeyRegistrationOptions: jest.fn(),
      verifyPasskeyRegistration: jest.fn(),
      generatePasskeyAuthenticationOptions,
      verifyPasskeyAuthentication,
    }));
    return { generatePasskeyAuthenticationOptions, verifyPasskeyAuthentication };
  };

  const rawReq = (body: string) => {
    const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
    req.url = "/api/auth/passkey/authentication-options";
    req.headers = { host: "localhost" };
    queueMicrotask(() => {
      if (body) req.emit("data", Buffer.from(body));
      req.emit("end");
    });
    return req;
  };

  it("still answers the app's own request, which has no body", async () => {
    const { generatePasskeyAuthenticationOptions } = mockPasskeys("admin");
    const { passkeyAuthenticationOptionsHandler } = await import("./authRequestHandler.ts");
    const { res, getStatus } = createJsonResponse();
    await passkeyAuthenticationOptionsHandler(rawReq(""), res);
    expect(getStatus()).toBe(200);
    expect(generatePasskeyAuthenticationOptions).toHaveBeenCalledWith({});
  });

  it("binds the challenge when asked, and refuses a malformed binding", async () => {
    const { generatePasskeyAuthenticationOptions } = mockPasskeys("admin");
    const { passkeyAuthenticationOptionsHandler } = await import("./authRequestHandler.ts");
    const binding = "b".repeat(43);
    const ok = createJsonResponse();
    await passkeyAuthenticationOptionsHandler(rawReq(JSON.stringify({ binding })), ok.res);
    expect(ok.getStatus()).toBe(200);
    expect(generatePasskeyAuthenticationOptions).toHaveBeenCalledWith({ binding });

    for (const body of [JSON.stringify({ binding: "short" }), JSON.stringify({ binding: 7 }), "{"]) {
      const bad = createJsonResponse();
      await passkeyAuthenticationOptionsHandler(rawReq(body), bad.res);
      expect(bad.getStatus()).toBe(400);
    }
  });

  it("passes the binding on to the check", async () => {
    const { verifyPasskeyAuthentication } = mockPasskeys("admin");
    const { passkeyAuthenticationVerifyHandler } = await import("./authRequestHandler.ts");
    const binding = "b".repeat(43);
    const { res, getStatus } = createJsonResponse();
    await passkeyAuthenticationVerifyHandler(
      makeReq("unused", { sessionId: "s1", response: { id: "x" }, binding }),
      res,
    );
    expect(getStatus()).toBe(200);
    expect(verifyPasskeyAuthentication).toHaveBeenCalledWith("s1", { id: "x" }, { binding });
  });

  it("applies the login throttle to failed passkeys", async () => {
    overrideConfig({ PHOTRIX_LOGIN_MAX_FAILURES: "2" });
    const { verifyPasskeyAuthentication } = mockPasskeys(null);
    const { passkeyAuthenticationVerifyHandler } = await import("./authRequestHandler.ts");
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { res, getStatus } = createJsonResponse();
      await passkeyAuthenticationVerifyHandler(
        makeReq("unused", { sessionId: "s1", response: { id: "x" } }),
        res,
      );
      statuses.push(getStatus());
    }
    expect(statuses).toEqual([401, 401, 429]);
    // The throttled attempt never reached the check.
    expect(verifyPasskeyAuthentication).toHaveBeenCalledTimes(2);
    overrideConfig({ PHOTRIX_LOGIN_MAX_FAILURES: undefined });
  });
});

// Bodies are checked before anything else runs, so a malformed one is a 400
// with a reason rather than a 500 or work done on bad input.
describe("auth request bodies", () => {
  const errorOf = async (
    run: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
    body: unknown,
  ) => {
    const { res, getStatus, getJson } = createJsonResponse();
    await run(makeReq("unused", body), res);
    return { status: getStatus(), error: (getJson() as { error?: string }).error };
  };

  it.each([
    [{ semanticQuery: "dogs" }, "filter is required when issuing a share token"],
    [{ filter: null }, "filter is required when issuing a share token"],
    [{ filter: {}, semanticQuery: 5 }, "semanticQuery must be text"],
    [{ filter: {}, view: 5 }, "view must be a path in the app"],
    [{ filter: {}, view: "//elsewhere.example/" }, "view must be a path in the app"],
    [{ filter: {}, view: `/?q=${"x".repeat(4_000)}` }, "view must be a path in the app"],
    [{ filter: {}, semanticQuery: "x".repeat(1001) }, "semanticQuery is longer than 1000 characters"],
    [{ filter: { folder: "a" }, label: 5 }, "label must be text"],
    [{ filter: { folder: "a" }, label: "x".repeat(201) }, "label is longer than 200 characters"],
  ])("refuses a share token body %j", async (body, error) => {
    const { authShareTokenHandler } = await import("./authRequestHandler.ts");
    const result = await errorOf((req, res) => authShareTokenHandler(req, res, fakeDatabase, "alice"), body);
    expect(result).toEqual({ status: 400, error });
  });

  it.each([
    [{}, "paths must be a non-empty list of file paths"],
    [{ paths: [] }, "paths must be a non-empty list of file paths"],
    [{ paths: ["a.jpg", "  "] }, "paths must be a non-empty list of file paths"],
    [{ paths: ["a.jpg", 3] }, "paths must be a non-empty list of file paths"],
    [{ paths: ["x".repeat(4097)] }, "A path is longer than 4096 characters"],
  ])("refuses a selection body %j", async (body, error) => {
    const { authShareSelectionHandler } = await import("./authRequestHandler.ts");
    const queryFiles = jest.fn();
    const result = await errorOf(
      (req, res) => authShareSelectionHandler(req, res, { queryFiles } as never, "alice"),
      body,
    );
    expect(result).toEqual({ status: 400, error });
    expect(queryFiles).not.toHaveBeenCalled();
  });

  it.each([
    [{ username: "alice" }],
    [{ username: "alice", password: 5 }],
    [{ username: "alice", password: "x".repeat(1025) }],
    [{ username: "x".repeat(201), password: "pw" }],
  ])("refuses a login body %j before checking any password", async (body) => {
    const { authLoginHandler } = await import("./authRequestHandler.ts");
    const result = await errorOf(authLoginHandler, body);
    expect(result).toEqual({ status: 400, error: "username and password required" });
  });

  it.each([[null], [false], [0], [""]])("answers a login body of %j instead of hanging", async (body) => {
    const { authLoginHandler } = await import("./authRequestHandler.ts");
    const result = await errorOf(authLoginHandler, body);
    expect(result.status).toBe(400);
  });

  it.each([
    [{ sessionId: "s1" }],
    [{ sessionId: "s1", response: "x" }],
    [{ sessionId: "", response: {} }],
  ])("refuses a passkey sign-in body %j", async (body) => {
    jest.unstable_mockModule("../auth/passkeyService.ts", () => ({
      isPasskeySupported: () => true,
      isPublicOriginConfigured: () => true,
      generatePasskeyRegistrationOptions: jest.fn(),
      verifyPasskeyRegistration: jest.fn(),
      generatePasskeyAuthenticationOptions: jest.fn(),
      verifyPasskeyAuthentication: jest.fn(),
    }));
    const { passkeyAuthenticationVerifyHandler } = await import("./authRequestHandler.ts");
    const result = await errorOf(passkeyAuthenticationVerifyHandler, body);
    expect(result).toEqual({ status: 400, error: "sessionId and response required" });
  });
});

describe("authLogoutHandler", () => {
  it("ends a session", async () => {
    const { issueToken, validateToken } = await import("../auth/authService.ts");
    const { authLogoutHandler } = await import("./authRequestHandler.ts");
    const session = issueToken("alice");
    const { res, getStatus } = createJsonResponse();

    await authLogoutHandler(makeReq("", { token: session }, "/api/auth/logout"), res);

    expect(getStatus()).toBe(200);
    expect(validateToken(session)).toBe(false);
  });

  it("does not let a holder revoke a share link for everyone", async () => {
    overrideConfig({ PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars" });
    const { issueShareToken, validateToken } = await import("../auth/authService.ts");
    const { authLogoutHandler } = await import("./authRequestHandler.ts");
    const shareToken = issueShareToken({ filter: { folder: { folder: "/trip" } } });
    const { res, getStatus } = createJsonResponse();

    await authLogoutHandler(makeReq("", { token: shareToken }, "/api/auth/logout"), res);

    expect(getStatus()).toBe(200);
    expect(validateToken(shareToken)).toBe(true);
  });
});
