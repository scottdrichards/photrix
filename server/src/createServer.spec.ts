import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "./indexDatabase/openIndexSqlite.ts";
import { FeedbackStore } from "./feedback/feedbackStore.ts";
import { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import { pushImageUrl } from "./onThisDay/pushImageUrl.ts";
import { walkFiles } from "./fileHandling/fileUtils.ts";
import { createTaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";
import { issueApiToken, issueShareToken, issueToken } from "./auth/authService.ts";
import { resetLoginThrottle } from "./auth/loginThrottle.ts";
import { resetTokenRateLimits, trackedTokenCount } from "./auth/tokenRateLimit.ts";
import { resetShareLinkLimits } from "./shareScope/shareLinkLimit.ts";
import { overrideConfig } from "./config/config.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

// Port 0: the OS picks a free port, so this suite can run alongside the others.
overrideConfig({ PORT: "0" });
const { createServer } = await import("./createServer.ts");

type Response = { status: number; headers: http.IncomingHttpHeaders; body: string };

/**
 * A library of three files in three folders: `root.jpg` (unrated),
 * `subFolder/child.jpg` (5 stars) and `otherFolder/other.jpg` (2 stars).
 */
describe("createServer", () => {
  let server: http.Server;
  let database: IndexDatabase;
  let mediaRoot: string;
  let dbRoot: string;

  const request = (
    requestPath: string,
    {
      method = "GET",
      body,
      token,
      headers: extraHeaders = {},
    }: {
      method?: string;
      body?: unknown;
      token?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> =>
    new Promise((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const headers: Record<string, string> = { ...extraHeaders };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const req = http.request(
        { hostname: "localhost", port, path: requestPath, method, headers },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }),
          );
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });

  beforeEach(async () => {
    mediaRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-server-spec-media-"));
    dbRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-server-spec-db-"));
    overrideConfig({ INDEX_DB_LOCATION: dbRoot });

    mkdirSync(path.join(mediaRoot, "subFolder"));
    mkdirSync(path.join(mediaRoot, "otherFolder"));
    writeFileSync(path.join(mediaRoot, "root.jpg"), "root");
    writeFileSync(path.join(mediaRoot, "subFolder", "child.jpg"), "child");
    writeFileSync(path.join(mediaRoot, "otherFolder", "other.jpg"), "other");

    const indexSqlite = await openIndexSqlite();
    database = new IndexDatabase(mediaRoot, indexSqlite);
    await database.init();
    await database.startupMaintenance;
    const mediaPaths: string[] = [];
    for await (const filePath of walkFiles(mediaRoot)) {
      mediaPaths.push(path.relative(mediaRoot, filePath));
    }
    await database.files.addPaths(mediaPaths);
    await database.files.addOrUpdateFileData("subFolder/child.jpg", {
      exifProcessedAt: "2026-01-01T00:00:00.000Z",
      rating: 5,
    });
    await database.files.addOrUpdateFileData("otherFolder/other.jpg", {
      exifProcessedAt: "2026-01-01T00:00:00.000Z",
      rating: 2,
    });

    server = createServer(database, mediaRoot, {
      taskOrchestrator: createTaskOrchestrator(database),
      featureFlags: await FeatureFlagStore.load(indexSqlite.sqlite, {}),
      feedback: new FeedbackStore(indexSqlite.sqlite),
      pushSubscriptions: new PushSubscriptionStore(indexSqlite.sqlite),
    });
    if (!server.listening)
      await new Promise((resolve) => server.once("listening", resolve));
  });

  afterEach(async () => {
    overrideConfig({ AUTH_PASSWORD: undefined });
    overrideConfig({ PHOTRIX_SHARE_TOKEN_SECRET: undefined });
    await new Promise((resolve) => server.close(resolve));
    await database.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(dbRoot, { recursive: true, force: true });
  });

  describe("protocol", () => {
    it("answers /api/health with ok while the library is mounted", async () => {
      const response = await request("/api/health");
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        status: "ok",
        message: "Server is running",
      });
    });

    it("tags every response with an X-Request-Id", async () => {
      const response = await request("/api/health");
      expect(response.headers["x-request-id"]).toMatch(/.+/);
    });

    it("tells browsers not to guess content types", async () => {
      const response = await request("/api/health");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("answers a CORS preflight with 204 and the allowed methods", async () => {
      const response = await request("/api/health", { method: "OPTIONS" });
      expect(response.status).toBe(204);
      expect(response.headers["access-control-allow-methods"]).toBe(
        "GET, POST, PATCH, OPTIONS",
      );
    });

    it("answers an unknown route with a JSON 404", async () => {
      const response = await request("/nope");
      expect(response.status).toBe(404);
      expect(JSON.parse(response.body)).toEqual({ error: "Not found" });
    });
  });

  describe("daily notification subscriptions", () => {
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/device",
      keys: {
        p256dh: Buffer.alloc(65, 4).toString("base64url"),
        auth: Buffer.alloc(16).toString("base64url"),
      },
    };
    const post = (action: string, token?: string, body: unknown = subscription) =>
      request(`/api/push/${action}`, { method: "POST", body, token });

    beforeEach(() => {
      overrideConfig({
        AUTH_PASSWORD: "pw",
        PHOTRIX_SHARE_TOKEN_SECRET: "x".repeat(32),
        PHOTRIX_VAPID_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64url"),
      });
    });
    afterEach(() => overrideConfig({ PHOTRIX_VAPID_PRIVATE_KEY: undefined }));

    it("need a login session: no token, a share link and an API key are all refused", async () => {
      const share = issueShareToken({ filter: { rating: { min: 5 } } });
      const apiKey = issueApiToken("admin", "agent").token;
      for (const action of ["subscribe", "unsubscribe"]) {
        expect((await post(action)).status).toBe(401);
        expect((await post(action, share)).status).toBe(403);
        expect((await post(action, apiKey)).status).toBe(403);
      }
      expect((await request("/api/push")).status).toBe(401);
      expect((await request("/api/push", { token: share })).status).toBe(403);
    });

    it("accept a browser's subscription and refuse an address that isn't a push service", async () => {
      const token = issueToken("admin");
      const { publicKey } = JSON.parse((await request("/api/push", { token })).body);
      expect(Buffer.from(publicKey, "base64url")).toHaveLength(65);
      expect((await post("subscribe", token)).status).toBe(200);
      expect((await post("unsubscribe", token)).status).toBe(200);
      const lan = { ...subscription, endpoint: "https://127.0.0.1/x" };
      expect((await post("subscribe", token, lan)).status).toBe(400);
      expect(
        (await post("subscribe", token, { endpoint: subscription.endpoint })).status,
      ).toBe(400);
    });

    it("serve a notification's picture from its signed link alone, and nothing else", async () => {
      copyFileSync(
        path.join(process.cwd(), "exampleFolder", "Misc", "no_metadata.jpg"),
        path.join(mediaRoot, "subFolder", "photo.jpg"),
      );
      const link = pushImageUrl("/subFolder/photo.jpg", "icon", new Date());
      if (!link) throw new Error("notifications are on in this suite");
      const picture = await request(link);
      expect(picture.status).toBe(200);
      expect(picture.headers["content-type"]).toBe("image/jpeg");

      const forged = new URL(link, "http://localhost");
      forged.searchParams.set("path", "/subFolder/child.jpg");
      expect((await request(forged.pathname + forged.search)).status).toBe(403);
      expect(
        (await request("/api/push/image?path=%2FsubFolder%2Fphoto.jpg")).status,
      ).toBe(403);
    });
  });

  describe("routes, with auth disabled", () => {
    it("serves an uncacheable payload of the requested size for bandwidth probing", async () => {
      const response = await request("/api/network-probe?bytes=65536");
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe(
        "no-store, no-cache, must-revalidate",
      );
      expect(response.headers["content-type"]).toBe("application/octet-stream");
      expect(response.body).toHaveLength(64 * 1024);
    });

    it("answers a bandwidth probe whose Host header is malformed", async () => {
      const response = await request("/api/network-probe?bytes=65536", {
        headers: { Host: "[" },
      });
      expect(response.status).toBe(200);
    });

    it("lists the subfolders of a folder, with a count, narrowed by a filter", async () => {
      const root = await request("/api/folders/");
      const nested = await request("/api/folders/subFolder/");
      const fiveStars = await request(
        `/api/folders/?filter=${encodeURIComponent(JSON.stringify({ rating: { min: 5 } }))}`,
      );

      expect(JSON.parse(root.body).folders).toEqual([
        { name: "otherFolder", count: 1 },
        { name: "subFolder", count: 1 },
      ]);
      expect(JSON.parse(nested.body).folders).toEqual([]);
      expect(JSON.parse(fiveStars.body).folders).toEqual([
        { name: "subFolder", count: 1 },
      ]);
    });

    it("queries a folder's own files, or its whole subtree with includeSubfolders", async () => {
      const root = JSON.parse((await request("/api/files/")).body);
      const subtree = JSON.parse(
        (await request("/api/files/?includeSubfolders=true")).body,
      );

      expect(root.items.map((item: { fileName: string }) => item.fileName)).toEqual([
        "root.jpg",
      ]);
      expect(subtree.total).toBe(3);
    });

    it("serves a file's bytes, and refuses a path that climbs out of the library", async () => {
      expect((await request("/api/files/root.jpg")).status).toBe(200);
      expect((await request("/api/files/..%2F..%2Fetc%2Fpasswd")).status).toBe(403);
    });

    it("pauses background tasks and reports it in /api/status", async () => {
      const toggle = await request("/api/status/background-tasks", {
        method: "POST",
        body: { enabled: false },
      });
      const status = await request("/api/status");

      expect(JSON.parse(toggle.body)).toEqual({ enabled: false });
      expect(JSON.parse(status.body).maintenance.backgroundTasksEnabled).toBe(false);
    });
  });

  describe("access, with auth enabled", () => {
    // A share link scoped to the 5-star photo only.
    const shareScope = { filter: { rating: { min: 5 } } };

    beforeEach(() => {
      overrideConfig({ AUTH_PASSWORD: "test-password" });
      overrideConfig({
        PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
        PHOTRIX_RATE_API_BURST: undefined,
        PHOTRIX_RATE_SHARE_BURST: undefined,
        PHOTRIX_RATE_SHARE_PER_SECOND: undefined,
      });
      resetTokenRateLimits();
    });

    it("refuses a request with no token", async () => {
      expect((await request("/api/folders/")).status).toBe(401);
    });

    it("leaves /api/health public", async () => {
      expect((await request("/api/health")).status).toBe(200);
    });

    it("keeps refusing password guesses for one account when each claims a new X-Forwarded-For", async () => {
      resetLoginThrottle();
      const guess = (n: number) =>
        request("/api/auth/login", {
          method: "POST",
          body: { username: "admin", password: `wrong-${n}` },
          headers: { "X-Forwarded-For": `203.0.113.${n}` },
        });
      for (let n = 0; n < 10; n++) expect((await guess(n)).status).toBe(401);
      const refused = await guess(10);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
      resetLoginThrottle();
    });

    it("accepts a signed-in session", async () => {
      expect((await request("/api/folders/", { token: issueToken() })).status).toBe(200);
    });

    // `auth` on a route: the server answers before the handler runs.
    it("lets only the right kind of caller reach a route that acts for an account", async () => {
      const mint = (token?: string) =>
        request("/api/auth/share-token", {
          method: "POST",
          token,
          body: { filter: { rating: { min: 5 } } },
        });
      expect((await mint()).status).toBe(401);
      expect((await mint(issueShareToken(shareScope))).status).toBe(403);
      expect((await mint(issueToken())).status).toBe(200);

      const share = issueShareToken(shareScope);
      expect((await request("/api/account", { token: share })).status).toBe(403);
      expect((await request("/api/account", { token: issueToken() })).status).toBe(200);
    });

    it("answers 429 with Retry-After once a token has spent its burst, and only that token", async () => {
      overrideConfig({
        PHOTRIX_RATE_SHARE_BURST: "3",
        PHOTRIX_RATE_SHARE_PER_SECOND: "0.01",
      });
      const token = issueShareToken(shareScope);
      const get = (as: string) => request("/api/folders/", { token: as });
      for (let n = 0; n < 3; n++) expect((await get(token)).status).toBe(200);
      const refused = await get(token);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(90);
      expect(refused.body).not.toContain(token);

      expect((await get(issueShareToken(shareScope))).status).toBe(200);
      expect((await get(issueToken())).status).toBe(200);
      expect((await get(issueApiToken("admin", "k").token)).status).toBe(200);
      expect((await request("/api/health")).status).toBe(200);
    });

    it("counts the link preview page against the same share link", async () => {
      overrideConfig({
        PHOTRIX_RATE_SHARE_BURST: "2",
        PHOTRIX_RATE_SHARE_PER_SECOND: "0.01",
      });
      const token = issueShareToken(shareScope);
      const preview = (as: string) => request(`/share?token=${encodeURIComponent(as)}`);
      expect((await preview(token)).status).not.toBe(429);
      expect((await request("/api/folders/", { token })).status).toBe(200);
      expect((await preview(token)).status).toBe(429);
    });

    it("sends an unknown token away with 401 and tracks nothing for it", async () => {
      overrideConfig({ PHOTRIX_RATE_API_BURST: "1", PHOTRIX_RATE_SHARE_BURST: "1" });
      for (let n = 0; n < 5; n++) {
        expect((await request("/api/folders/", { token: `nope-${n}` })).status).toBe(401);
        expect((await request(`/share?token=nope-${n}`)).status).toBe(403);
      }
      expect(trackedTokenCount()).toBe(0);
    });

    it("lets the grid load pages of 200 thumbnails at once with the default limits", async () => {
      for (const token of [issueToken(), issueShareToken(shareScope)]) {
        resetTokenRateLimits();
        const page = () =>
          Promise.all(
            Array.from({ length: 200 }, () => request("/api/folders/", { token })),
          );
        for (let n = 0; n < 4; n++) {
          expect(new Set((await page()).map((r) => r.status))).toEqual(new Set([200]));
        }
      }
    });

    it("narrows a share link's library to the share's filter", async () => {
      const response = await request("/api/files/?includeSubfolders=true", {
        token: issueShareToken(shareScope),
      });
      const fileNames = JSON.parse(response.body).items.map(
        (item: { fileName: string }) => item.fileName,
      );
      expect(fileNames).toEqual(["child.jpg"]);
    });

    it("gives a share link a smaller bandwidth probe than a signed-in user", async () => {
      const probe = async (token: string) =>
        (await request("/api/network-probe?bytes=99999999", { token })).body.length;
      expect(await probe(issueShareToken(shareScope))).toBe(2 * 1024 * 1024);
      expect(await probe(issueToken())).toBe(20 * 1024 * 1024);
    });

    it("lets a share link submit feedback and report its own diagnostics", async () => {
      const token = issueShareToken(shareScope);
      const feedback = await request("/api/feedback", {
        method: "POST",
        token,
        body: { text: "from a shared link" },
      });
      const diagnostics = await request("/api/diagnostics/events", {
        method: "POST",
        token,
        body: { events: [] },
      });

      expect(feedback.status).not.toBe(403);
      expect(diagnostics.status).not.toBe(403);
    });

    it("caps how much feedback one share link can submit, and leaves a signed-in user alone", async () => {
      resetShareLinkLimits();
      const send = (token: string) =>
        request("/api/feedback", { method: "POST", token, body: { text: "again" } });
      const shareToken = issueShareToken(shareScope);
      for (let n = 0; n < 10; n++) expect((await send(shareToken)).status).not.toBe(429);

      const refused = await send(shareToken);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);

      // Another link has its own budget, and the owner has none.
      expect((await send(issueShareToken(shareScope))).status).not.toBe(429);
      expect((await send(issueToken())).status).not.toBe(429);
      resetShareLinkLimits();
    });

    // Every route a share link must never reach: owner-only state, the whole
    // library's diagnostics, or anything that mutates the index.
    it.each([
      ["GET", "/api/status"],
      ["GET", "/api/status/stream"],
      ["POST", "/api/status/background-tasks"],
      ["POST", "/api/status/clear-hls"],
      ["GET", "/api/diagnostics/events"],
      ["GET", "/api/diagnostics/perf"],
      ["GET", "/api/diagnostics/report"],
      ["GET", "/api/day-photo/2026-01-01"],
      ["GET", "/api/photos/caption?path=root.jpg"],
      ["GET", "/api/photos/suggest-rotation?path=root.jpg"],
      ["GET", "/api/feedback"],
      ["POST", "/api/search/interpret"],
      ["POST", "/api/search/warm"],
      ["POST", "/api/faces/identify"],
      ["GET", "/api/people/tags"],
      ["GET", "/api/settings/default-exclusion"],
      ["POST", "/api/moment-clusters/dissolve"],
      ["PATCH", "/api/files/subFolder/child.jpg"],
    ])("forbids a share link from %s %s", async (method, route) => {
      const response = await request(route, {
        method,
        token: issueShareToken(shareScope),
      });
      expect(response.status).toBe(403);
    });
  });
});

describe("listenHost", () => {
  afterEach(() => {
    overrideConfig({
      AUTH_PASSWORD: undefined,
      PHOTRIX_ALLOW_UNAUTHENTICATED: undefined,
    });
  });

  it("keeps an open server on this machine unless told otherwise", async () => {
    const { listenHost } = await import("./createServer.ts");
    overrideConfig({ AUTH_PASSWORD: undefined });
    expect(listenHost()).toBe("127.0.0.1");
    overrideConfig({ PHOTRIX_ALLOW_UNAUTHENTICATED: "true" });
    expect(listenHost()).toBeUndefined();
  });

  it("listens everywhere once sign-in is on", async () => {
    const { listenHost } = await import("./createServer.ts");
    overrideConfig({ AUTH_PASSWORD: "test-password" });
    expect(listenHost()).toBeUndefined();
  });
});
