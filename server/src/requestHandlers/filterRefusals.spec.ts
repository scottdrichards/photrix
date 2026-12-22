import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "../indexDatabase/openIndexSqlite.ts";
import { FeedbackStore } from "../feedback/feedbackStore.ts";
import { PushSubscriptionStore } from "../onThisDay/pushSubscriptionStore.ts";
import { createTaskOrchestrator } from "../taskOrchestrator/taskOrchestrator.ts";
import { FeatureFlagStore } from "../featureFlags/featureFlagStore.ts";
import { issueShareToken, issueToken } from "../auth/authService.ts";
import { overrideConfig } from "../config/config.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "../indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

overrideConfig({
  PORT: "0",
  AUTH_PASSWORD: "test-password",
  PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
});
const { createServer } = await import("../createServer.ts");

// A name on which NESTED_QUANTIFIER takes longer than anyone would wait: a
// server that ran the pattern would time these tests out.
const SLOW_NAME = `${"a".repeat(60)}!.jpg`;
const NESTED_QUANTIFIER = "^(a+)+$";

/** Refusals are answered by the server's error handler, so this goes over HTTP. */
describe("a filter the server refuses", () => {
  let server: http.Server;
  let database: IndexDatabase;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "photrix-filter-refusals-"));
    const mediaRoot = path.join(root, "media");
    mkdirSync(path.join(mediaRoot, "shared"), { recursive: true });
    writeFileSync(path.join(mediaRoot, "shared", SLOW_NAME), "photo");
    overrideConfig({ INDEX_DB_LOCATION: root });

    const indexSqlite = await openIndexSqlite();
    database = new IndexDatabase(mediaRoot, indexSqlite);
    await database.init();
    await database.startupMaintenance;
    await database.files.addPaths([`shared/${SLOW_NAME}`]);
    server = createServer(database, mediaRoot, {
      taskOrchestrator: createTaskOrchestrator(database),
      featureFlags: await FeatureFlagStore.load(indexSqlite.sqlite, {}),
      feedback: new FeedbackStore(indexSqlite.sqlite),
      pushSubscriptions: new PushSubscriptionStore(indexSqlite.sqlite),
    });
    if (!server.listening)
      await new Promise((resolve) => server.once("listening", resolve));
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.close();
    rmSync(root, { recursive: true, force: true });
  });

  const callers = {
    "share link": () =>
      issueShareToken({ filter: { folder: { folder: "/shared/", recursive: true } } }),
    "signed-in user": () => issueToken(),
  };

  const get = async (caller: keyof typeof callers, route: string, filter: string) => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(
      `http://localhost:${port}${route}&filter=${encodeURIComponent(filter)}`,
      { headers: { Authorization: `Bearer ${callers[caller]()}` } },
    );
    return { status: response.status, body: await response.json() };
  };

  describe.each(["share link", "signed-in user"] as const)("from a %s", (caller) => {
    it.each([
      "/api/files/?includeSubfolders=true",
      "/api/files/?includeSubfolders=true&aggregate=dateRange",
      "/api/files/?includeSubfolders=true&cluster=true",
      "/api/folders/?",
      "/api/suggestions?field=tags&q=a",
      "/api/search?q=a&sources=text",
    ])("gives a 400 for a regex on %s, without running it", async (route) => {
      const filter = JSON.stringify({ fileName: { regex: NESTED_QUANTIFIER } });
      expect(await get(caller, route, filter)).toEqual({
        status: 400,
        body: {
          error: "Invalid filter: regex matching is not supported; use glob or includes",
        },
      });
    });

    it.each(["/api/folders/?", "/api/suggestions?field=tags&q=a"])(
      "gives a 400 for malformed JSON on %s",
      async (route) => {
        expect(await get(caller, route, "{")).toEqual({
          status: 400,
          body: { error: "Invalid filter: filter must be valid JSON" },
        });
      },
    );

    it("still answers a glob", async () => {
      const filter = JSON.stringify({ fileName: { glob: "aaa*.jpg" } });
      const { status, body } = await get(
        caller,
        "/api/files/?includeSubfolders=true",
        filter,
      );
      expect(status).toBe(200);
      expect(body).toMatchObject({ total: 1 });
    });
  });
});
