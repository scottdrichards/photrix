import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import type http from "node:http";
import Database from "better-sqlite3";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { overrideConfig } from "../config/config.fixture.ts";

// Sessions from public test addresses must not reach a real IP-location
// service. The one test about place names turns lookups back on with a stub.
overrideConfig({ PHOTRIX_IP_LOCATION: "off" });

// A minimal stand-in for AsyncSqlite backed by a real in-memory sqlite db, just
// enough of the surface (all/run/get with the "sql, ...params" calling
// convention used throughout authService.ts) to exercise real SQL — needed for
// listShareLinks, whose revoked-link filtering lives in the query itself.
const makeTestDb = (raw = new Database(":memory:")): AsyncSqlite => {
  raw.exec(
    "CREATE TABLE share_links (token TEXT PRIMARY KEY, username TEXT, label TEXT, createdAt INTEGER, revokedAt INTEGER)",
  );
  raw.exec("CREATE TABLE share_link_selections (token TEXT PRIMARY KEY, paths TEXT)");
  raw.exec(
    "CREATE TABLE auth_sessions (token TEXT PRIMARY KEY, username TEXT, createdAt INTEGER, ip TEXT, lastSeenAt INTEGER)",
  );
  raw.exec(
    "CREATE TABLE api_tokens (token TEXT PRIMARY KEY, username TEXT, name TEXT, createdAt INTEGER, lastUsedAt INTEGER)",
  );
  raw.exec(
    "CREATE TABLE webauthn_credentials (credentialId TEXT PRIMARY KEY, username TEXT, publicKey TEXT, counter INTEGER, transports TEXT, name TEXT, createdAt INTEGER)",
  );
  return {
    all: async (sql: string, ...params: unknown[]) => raw.prepare(sql).all(...params),
    run: async (sql: string, ...params: unknown[]) => raw.prepare(sql).run(...params),
    runBookkeeping: async (sql: string, ...params: unknown[]) => raw.prepare(sql).run(...params),
    get: async (sql: string, ...params: unknown[]) => raw.prepare(sql).get(...params),
    exec: async (sql: string) => {
      raw.exec(sql);
    },
  } as unknown as AsyncSqlite;
};

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
});

const createJsonResponse = () => {
  let status = 0;
  let body = "";
  const res = {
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
    getJson: <T = Record<string, unknown>>() => JSON.parse(body || "{}") as T,
  };
};

const makeReq = (url: string, method: string, token: string | null, body?: unknown) => {
  const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
  req.url = url;
  req.method = method;
  req.headers = {
    host: "localhost",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  queueMicrotask(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
};

// Runs the handler as createServer runs its route, whose `auth: "session"`
// answers anyone without a login session before the handler sees them.
const load = async () => {
  const { accountRequestHandler: handle } = await import("./accountRequestHandler.ts");
  const { resolveRouteCaller } = await import("../auth/routeAuth.ts");
  const { writeJson } = await import("../common/writeJson.ts");
  const authService = await import("../auth/authService.ts");
  const accountRequestHandler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const caller = resolveRouteCaller(req, "session");
    if ("status" in caller) {
      writeJson(res, caller.status, { error: caller.error });
      return;
    }
    await handle(req, res, caller);
  };
  return { accountRequestHandler, authService };
};

describe("accountRequestHandler", () => {
  it("rejects requests without a login session", async () => {
    overrideConfig({ PHOTRIX_ACCOUNTS: JSON.stringify([{ username: "alice", password: "pw" }]) });
    try {
      const { accountRequestHandler, authService } = await load();
      const apiToken = authService.issueApiToken("alice", "k").token;
      const { res, getStatus } = createJsonResponse();

      // An API token is not an interactive session, so it must be rejected.
      await accountRequestHandler(makeReq("/api/account", "GET", apiToken), res);
      expect(getStatus()).toBe(403);
    } finally {
      overrideConfig({ PHOTRIX_ACCOUNTS: undefined });
    }
  });

  it("does not answer 401 when auth is disabled, so the client is not bounced to a login screen", async () => {
    const { accountRequestHandler } = await load();
    const { res, getStatus } = createJsonResponse();

    // The client treats any 401 as "signed out". With auth off there is
    // nothing to sign in to, so opening the Account panel must not log out.
    await accountRequestHandler(makeReq("/api/account", "GET", null), res);
    expect(getStatus()).toBe(404);
  });

  it("returns the current username for a session token", async () => {
    const { accountRequestHandler, authService } = await load();
    const token = authService.issueToken("bob");
    const { res, getStatus, getJson } = createJsonResponse();

    await accountRequestHandler(makeReq("/api/account", "GET", token), res);

    expect(getStatus()).toBe(200);
    expect(getJson<{ username: string }>().username).toBe("bob");
    await authService.revokeToken(token);
  });

  it("creates, lists (without leaking the raw token), and revokes an MCP key", async () => {
    const { accountRequestHandler, authService } = await load();
    const token = authService.issueToken("carol");

    // Create
    const created = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/mcp-keys", "POST", token, { name: "Claude" }),
      created.res,
    );
    expect(created.getStatus()).toBe(200);
    const key = created.getJson<{ token: string; id: string; name: string }>();
    expect(key.token).toContain("photrix-mcp-v1.");
    expect(key.name).toBe("Claude");
    // The freshly minted key authenticates against Photrix.
    expect(authService.validateToken(key.token)).toBe(true);

    // List — the raw token must not come back, only its id/metadata.
    const listed = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/mcp-keys", "GET", token),
      listed.res,
    );
    const { keys } = listed.getJson<{ keys: Array<{ id: string; token?: string }> }>();
    expect(keys).toHaveLength(1);
    expect(keys[0].id).toBe(key.id);
    expect(keys[0].token).toBeUndefined();

    // Revoke
    const revoked = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/mcp-keys/revoke", "POST", token, { id: key.id }),
      revoked.res,
    );
    expect(revoked.getStatus()).toBe(200);
    expect(authService.validateToken(key.token)).toBe(false);

    await authService.revokeToken(token);
  });

  it("does not let a user revoke another user's MCP key", async () => {
    const { accountRequestHandler, authService } = await load();
    const carolToken = authService.issueToken("carol");
    const malloryToken = authService.issueToken("mallory");

    // Carol mints a key and we learn its id from her own list.
    const carolKey = authService.issueApiToken("carol", "secret");
    const carolList = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/mcp-keys", "GET", carolToken),
      carolList.res,
    );
    const carolKeyId = carolList.getJson<{ keys: Array<{ id: string }> }>().keys[0].id;

    // Mallory tries to revoke Carol's key by its real id — it is not in her list,
    // so the handler 404s and Carol's key keeps working.
    const attempt = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/mcp-keys/revoke", "POST", malloryToken, { id: carolKeyId }),
      attempt.res,
    );
    expect(attempt.getStatus()).toBe(404);
    expect(authService.validateToken(carolKey.token)).toBe(true);

    await authService.revokeToken(carolToken);
    await authService.revokeToken(malloryToken);
    await authService.revokeApiToken("carol", carolKeyId);
  });

  it("lists sessions with a current marker and signs out everywhere", async () => {
    const { accountRequestHandler, authService } = await load();
    const t1 = authService.issueToken("dave");
    const t2 = authService.issueToken("dave");

    const listed = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account/sessions", "GET", t1), listed.res);
    const { sessions } = listed.getJson<{
      sessions: Array<{ id: string; current: boolean }>;
    }>();
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);

    const out = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/sessions/revoke-all", "POST", t1),
      out.res,
    );
    expect(out.getStatus()).toBe(200);
    expect(authService.validateToken(t1)).toBe(false);
    expect(authService.validateToken(t2)).toBe(false);
  });

  it("names the rough place of an internet session, and never looks up a local one", async () => {
    const realFetch = globalThis.fetch;
    overrideConfig({ PHOTRIX_IP_LOCATION: undefined });
    const asked: string[] = [];
    const stub = async (url: string) => {
      asked.push(url);
      return Response.json({ city: "Portland", region: "Oregon", country: "US" });
    };
    globalThis.fetch = stub as typeof fetch;
    try {
      const { accountRequestHandler, authService } = await load();
      const local = authService.issueToken("gail", "100.64.0.5");
      const remote = authService.issueToken("gail", "203.0.113.50");

      const listed = createJsonResponse();
      await accountRequestHandler(makeReq("/api/account/sessions", "GET", local), listed.res);
      const { sessions } = listed.getJson<{
        sessions: Array<{ ip: string | null; place: string | null }>;
      }>();
      expect(sessions).toEqual([
        expect.objectContaining({ ip: "203.0.113.50", place: "Portland, Oregon, United States" }),
        expect.objectContaining({ ip: "100.64.0.5", place: null }),
      ]);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("203.0.113.50");

      await authService.revokeToken(local);
      await authService.revokeToken(remote);
    } finally {
      globalThis.fetch = realFetch;
      overrideConfig({ PHOTRIX_IP_LOCATION: "off" });
    }
  });

  it("includes a coarse IP/location classification per session", async () => {
    const { accountRequestHandler, authService } = await load();
    const local = authService.issueToken("erin", "192.168.1.42");
    const remote = authService.issueToken("erin", "203.0.113.7");

    const listed = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account/sessions", "GET", local), listed.res);
    const { sessions } = listed.getJson<{
      sessions: Array<{ ip: string | null; location: string }>;
    }>();
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ip: "192.168.1.42", location: "Local network" }),
        expect.objectContaining({ ip: "203.0.113.7", location: "Internet" }),
      ]),
    );

    await authService.revokeToken(local);
    await authService.revokeToken(remote);
  });

  it("lists internet sessions above local ones (feedback #152)", async () => {
    const { accountRequestHandler, authService } = await load();
    const server = authService.issueToken("faye", "127.0.0.1");
    const lan = authService.issueToken("faye", "100.64.0.9");
    const remote = authService.issueToken("faye", "198.51.100.4");

    const listed = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account/sessions", "GET", lan), listed.res);
    const { sessions } = listed.getJson<{ sessions: Array<{ location: string }> }>();
    expect(sessions.map((s) => s.location)).toEqual([
      "Internet",
      "Local network",
      "This server",
    ]);

    for (const t of [server, lan, remote]) await authService.revokeToken(t);
  });

  it("revokes every other session but keeps the caller signed in", async () => {
    const { accountRequestHandler, authService } = await load();
    const keep = authService.issueToken("frank");
    const other1 = authService.issueToken("frank");
    const other2 = authService.issueToken("frank");

    const res = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/sessions/revoke-others", "POST", keep),
      res.res,
    );

    expect(res.getStatus()).toBe(200);
    expect(authService.validateToken(keep)).toBe(true);
    expect(authService.validateToken(other1)).toBe(false);
    expect(authService.validateToken(other2)).toBe(false);

    await authService.revokeToken(keep);
  });

  it("hides revoked share links from the list", async () => {
    const { accountRequestHandler, authService } = await load();
    await authService.initAuthService(makeTestDb());
    const token = authService.issueToken("grace");
    authService.recordShareLink("grace", "photrix-share-v1.one", "Trip A");
    authService.recordShareLink("grace", "photrix-share-v1.two", "Trip B");
    // Give the fire-and-forget INSERTs a tick to land before revoking/listing.
    await new Promise((r) => setTimeout(r, 0));
    await authService.revokeShareLink("grace", "photrix-share-v1.one");

    const listed = createJsonResponse();
    await accountRequestHandler(
      makeReq("/api/account/share-links", "GET", token),
      listed.res,
    );
    const { links } = listed.getJson<{ links: Array<{ label: string }> }>();
    expect(links.map((l) => l.label)).toEqual(["Trip B"]);

    await authService.revokeToken(token);
  });

  it("lists and revokes a share link minted with an MCP key", async () => {
    overrideConfig({ PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars" });
    try {
      const { accountRequestHandler, authService } = await load();
      const { authShareTokenHandler } = await import("./authRequestHandler.ts");
      await authService.initAuthService(makeTestDb());
      const session = authService.issueToken("ivy");
      const key = authService.issueApiToken("ivy", "agent").token;

      const { resolveRouteCaller } = await import("../auth/routeAuth.ts");
      const minted = createJsonResponse();
      const mintRequest = makeReq("/api/auth/share-token", "POST", key, {
        filter: { rating: { min: 4 } },
        label: "From key",
      });
      // The route's `auth: "owner"` resolves an MCP key to the account that owns it.
      const owner = resolveRouteCaller(mintRequest, "owner");
      if ("status" in owner) throw new Error(`Route refused the key: ${owner.status}`);
      await authShareTokenHandler(mintRequest, minted.res, {} as never, owner.username);
      expect(minted.getStatus()).toBe(200);
      const shareToken = minted.getJson<{ token: string }>().token;
      await new Promise((r) => setTimeout(r, 0));

      const listed = createJsonResponse();
      await accountRequestHandler(makeReq("/api/account/share-links", "GET", session), listed.res);
      const { links } = listed.getJson<{ links: Array<{ token: string; label: string }> }>();
      expect(links.map((l) => l.label)).toEqual(["From key"]);

      const revoked = createJsonResponse();
      await accountRequestHandler(
        makeReq("/api/account/share-links/revoke", "POST", session, { token: links[0].token }),
        revoked.res,
      );
      expect(revoked.getStatus()).toBe(200);
      expect(authService.validateToken(shareToken)).toBe(false);
    } finally {
      overrideConfig({ PHOTRIX_SHARE_TOKEN_SECRET: undefined });
    }
  });

  it("only reports passkeysAvailable once a public RP origin is configured", async () => {
    const { accountRequestHandler, authService } = await load();
    const passkeyService = await import("../auth/passkeyService.ts");
    // Passkey storage is "ready" (db configured) in both cases — only the RP
    // origin should gate the flag.
    passkeyService.initPasskeyService(makeTestDb());
    const token = authService.issueToken("henry");

    overrideConfig({ PHOTRIX_RP_ORIGIN: undefined });
    const withoutOrigin = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account", "GET", token), withoutOrigin.res);
    expect(withoutOrigin.getJson<{ passkeysAvailable: boolean }>().passkeysAvailable).toBe(
      false,
    );

    overrideConfig({ PHOTRIX_RP_ORIGIN: "https://photos.example.com" });
    const withOrigin = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account", "GET", token), withOrigin.res);
    expect(withOrigin.getJson<{ passkeysAvailable: boolean }>().passkeysAvailable).toBe(true);

    await authService.revokeToken(token);
    overrideConfig({ PHOTRIX_RP_ORIGIN: undefined });
  });
});

describe("account request bodies", () => {
  it.each([
    ["/api/account/mcp-keys/revoke", undefined, "id required"],
    ["/api/account/mcp-keys/revoke", { id: 3 }, "id required"],
    ["/api/account/sessions/revoke", { id: "x".repeat(513) }, "id required"],
    ["/api/account/passkeys/remove", {}, "credentialId required"],
    ["/api/account/share-links/revoke", { token: null }, "token required"],
    ["/api/account/mcp-keys", { name: 5 }, "name must be text of at most 100 characters"],
    ["/api/account/mcp-keys", { name: "x".repeat(101) }, "name must be text of at most 100 characters"],
  ])("POST %s with %j is a 400", async (url, body, error) => {
    const { accountRequestHandler } = await import("./accountRequestHandler.ts");
    const { res, getStatus, getJson } = createJsonResponse();
    await accountRequestHandler(makeReq(url, "POST", null, body), res, {
      username: "alice",
      token: "t",
    });
    expect(getStatus()).toBe(400);
    expect(getJson()).toEqual({ error });
  });

  it("answers 404 for a method a path doesn't take", async () => {
    const { accountRequestHandler } = await import("./accountRequestHandler.ts");
    const { res, getStatus } = createJsonResponse();
    await accountRequestHandler(makeReq("/api/account/sessions/revoke", "GET", null), res, {
      username: "alice",
      token: "t",
    });
    expect(getStatus()).toBe(404);
  });
});
