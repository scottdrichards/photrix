import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { issueShareToken, issueToken } from "./auth/authService.ts";
import { overrideConfig } from "./config/config.fixture.ts";
import { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";
import { FeedbackStore } from "./feedback/feedbackStore.ts";
import { readFingerprint } from "./imageProcessing/diagnoseUnreadable.ts";
import { resolvePythonInvocation } from "./imageProcessing/imagePythonInterpreter.ts";
import { processThumbnailBackfill } from "./imageProcessing/thumbnailBackfill.ts";
import { shutdownImageConversionWorkers } from "./imageProcessing/imageWorkerPool.ts";
import { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "./indexDatabase/openIndexSqlite.ts";
import { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import { createTaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import type { Task } from "./taskOrchestrator/taskTypes.ts";
import { hasFfmpeg } from "./videoProcessing/brokenVideos.fixture.ts";

// Real decoders over real files: what counts is which failures they report.
jest.setTimeout(60_000);

overrideConfig({ PORT: "0" });
const { createServer } = await import("./createServer.ts");

const hasPython = await resolvePythonInvocation().then(
  () => true,
  () => false,
);
const itWithDecoders = hasFfmpeg && hasPython ? it : it.skip;

const config = { isEnabled: () => true, bytesPerSecond: 1e12, maxLoad: 1e9 };
const noWait = { sleep: async () => {}, getLoad: () => 0 };

const BROKEN = ["cut.jpg", "cut.heic", "empty.png", "clip.heic", "cut.mov"];

describe("unreadable files", () => {
  let root: string;
  let library: string;
  let database: IndexDatabase;

  const inLibrary = (name: string) => path.join(library, name);

  /** Opens the index as a fresh process would. */
  const start = async () => {
    const indexSqlite = await openIndexSqlite();
    database = new IndexDatabase(library, indexSqlite);
    await database.init();
    await database.startupMaintenance;
    return indexSqlite;
  };
  const restart = async () => {
    await database.close();
    await start();
  };
  const runPass = async (retryOnly?: ReadonlySet<string>) => {
    const runner = processThumbnailBackfill(database, config, noWait, retryOnly);
    await runner.onComplete();
    return (await runner.getStatus?.())?.description;
  };
  const listed = async () =>
    (await database.unreadable.list()).map(({ path: p, reason, contains }) => [
      p,
      reason,
      ...(contains ? [contains] : []),
    ]);

  const rememberDamaged = async (name: string) =>
    database.unreadable.remember(`/${name}`, await readFingerprint(inLibrary(name)), {
      reason: "damaged",
      contains: null,
    });

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "photrix-unreadable-"));
    library = path.join(root, "library");
    mkdirSync(library);
    mkdirSync(path.join(root, "db"));
    overrideConfig({
      INDEX_DB_LOCATION: path.join(root, "db"),
      CACHE_DIR: path.join(root, "cache"),
      PHOTRIX_THUMBNAIL_BACKFILL_MAX_LOAD: "1000", // don't wait for an idle machine
    });
    const noise = { width: 640, height: 480, channels: 3 as const, background: "teal" };
    const image = sharp({ create: { ...noise, noise: { type: "gaussian", mean: 128, sigma: 40 } } });
    const [jpeg, png] = [await image.jpeg().toBuffer(), await image.png().toBuffer()];
    writeFileSync(inLibrary("good.jpg"), jpeg);
    writeFileSync(inLibrary("cut.jpg"), jpeg.subarray(0, jpeg.length / 2));
    writeFileSync(inLibrary("cut.heic"), png.subarray(0, png.length / 2));
    writeFileSync(inLibrary("empty.png"), "");
    writeFileSync(inLibrary("clip.heic"), Buffer.from("\0\0\0\x14ftypqt  \0\0\0\0qt  \0\0\0\x08mdat", "latin1"));
    writeFileSync(inLibrary("cut.mov"), Buffer.from("\0\0\0\x14ftypqt  \0\0\0\0qt  \0\0\0\x08wide\0\0\xff\xffmdat123", "latin1"));
    await start();
    await database.files.addPaths(["good.jpg", ...BROKEN]);
  });

  afterEach(async () => {
    shutdownImageConversionWorkers();
    await database.close();
    overrideConfig({
      INDEX_DB_LOCATION: undefined,
      CACHE_DIR: undefined,
      PHOTRIX_THUMBNAIL_BACKFILL_MAX_LOAD: undefined,
      AUTH_PASSWORD: undefined,
      PHOTRIX_SHARE_TOKEN_SECRET: undefined,
    });
    rmSync(root, { recursive: true, force: true });
  });

  itWithDecoders("remembers files that can't be decoded, and why, across a restart", async () => {
    expect(await runPass()).toBe("Up to date (1 made, 5 unreadable)");
    expect(await listed()).toEqual([
      ["/clip.heic", "wrong-type", "video"],
      ["/cut.heic", "incomplete", "png"],
      ["/cut.jpg", "incomplete"],
      ["/cut.mov", "incomplete"],
      ["/empty.png", "empty"],
    ]);

    await restart();
    const remember = jest.spyOn(database.unreadable, "remember");
    expect(await runPass()).toBe("Up to date (0 made, 5 unreadable)");
    expect(remember).not.toHaveBeenCalled(); // no attempt was made
  });

  itWithDecoders("tries a file again once it changes, and forgets it when it decodes", async () => {
    await runPass();
    copyFileSync(inLibrary("good.jpg"), inLibrary("cut.jpg"));
    await restart();
    expect(await runPass()).toBe("Up to date (1 made, 4 unreadable)");
    expect((await listed()).map(([p]) => p)).not.toContain("/cut.jpg");
  });

  itWithDecoders("retries an unchanged file only when asked, and keeps it listed if it still fails", async () => {
    await runPass();
    await database.analysis.saveImageAnalysisDecodeError("/good.jpg");
    // As after a decoder fix: good.jpg is marked, but nothing is wrong with it.
    await rememberDamaged("good.jpg");
    await runPass(new Set(["/good.jpg", "/cut.jpg"]));
    expect((await listed()).map(([p]) => p)).toEqual([
      "/clip.heic",
      "/cut.heic",
      "/cut.jpg",
      "/cut.mov",
      "/empty.png",
    ]);
  });

  itWithDecoders("does not remember a file the media share could not deliver", async () => {
    rmSync(inLibrary("cut.jpg"));
    expect(await runPass()).toBe("Up to date (1 made, 1 failed, 4 unreadable)");
    expect((await listed()).map(([p]) => p)).not.toContain("/cut.jpg");
  });

  it("skips a remembered file after a restart, until it changes", async () => {
    await database.files.removePaths(
      ["good.jpg", ...BROKEN].filter((name) => name !== "cut.jpg").map((name) => `/${name}`),
    );
    await rememberDamaged("cut.jpg");
    await restart();
    expect(await runPass()).toBe("Up to date (0 made, 1 unreadable)");
    copyFileSync(inLibrary("good.jpg"), inLibrary("cut.jpg"));
    expect(await runPass()).not.toContain("unreadable");
  });

  it("does not blame the file when the converter can't start or write", async () => {
    // The cache path is a file, so no thumbnail can be written.
    overrideConfig({ CACHE_DIR: path.join(root, "cache2") });
    writeFileSync(path.join(root, "cache2"), "");
    await runPass();
    expect((await listed()).map(([p]) => p)).not.toContain("/good.jpg");
  });

  it("follows a file that is moved, re-synced or removed", async () => {
    for (const name of BROKEN) await rememberDamaged(name);
    await database.files.moveFile("/cut.jpg", "/sub/moved.jpg");
    await database.files.removeFile("/cut.mov");
    await database.files.removePaths(["/empty.png"]);
    await database.files.markFileForResync("/clip.heic");
    expect((await listed()).map(([p]) => p)).toEqual(["/cut.heic", "/sub/moved.jpg"]);
    await database.files.removeFolder("/sub");
    expect((await database.unreadable.getFingerprints()).size).toBe(1);
  });

  it("lists files only analysis failed on", async () => {
    await database.analysis.saveImageAnalysisDecodeError("/good.jpg");
    expect(await listed()).toEqual([["/good.jpg", "analysis"]]);
  });

  describe("routes", () => {
    let server: http.Server;
    let addTask: jest.Mock<(task: Task, queue: string) => void>;

    const call = async (method: string, route: string, token?: string, body?: unknown) => {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://localhost:${port}/api/status/${route}`, {
        method,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };

    beforeEach(async () => {
      await database.close();
      const { sqlite } = await start();
      overrideConfig({
        AUTH_PASSWORD: "test-password",
        PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
      });
      addTask = jest.fn();
      server = createServer(database, library, {
        taskOrchestrator: { ...createTaskOrchestrator(database), addTask },
        featureFlags: await FeatureFlagStore.load(sqlite, {}),
        feedback: new FeedbackStore(sqlite),
        pushSubscriptions: new PushSubscriptionStore(sqlite),
      });
      if (!server.listening)
        await new Promise((resolve) => server.once("listening", resolve));
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    it("refuses share links and callers who aren't signed in", async () => {
      const share = issueShareToken({ filter: { rating: { min: 0 } } });
      for (const [method, route] of [
        ["GET", "unreadable-files"],
        ["POST", "unreadable-files/retry"],
      ]) {
        expect((await call(method, route)).status).toBe(401);
        expect((await call(method, route, share)).status).toBe(403);
      }
      expect(addTask).not.toHaveBeenCalled();
    });

    it("lists files for the owner and queues one retry at a time", async () => {
      for (const name of BROKEN) await rememberDamaged(name);
      const owner = issueToken();
      const list = await call("GET", "unreadable-files", owner);
      expect(list.status).toBe(200);
      expect(list.body.files).toHaveLength(5);

      const retry = (body: unknown) => call("POST", "unreadable-files/retry", owner, body);
      expect((await retry({ path: "/good.jpg" })).status).toBe(404);
      expect((await retry({ path: 3 })).status).toBe(400);
      expect(await retry({})).toEqual({ status: 202, body: { queued: 5 } });
      expect((await retry({})).status).toBe(409);

      await addTask.mock.calls[0][0].start().onComplete();
      expect(await retry({ path: "/cut.jpg" })).toEqual({ status: 202, body: { queued: 1 } });
    });
  });
});
