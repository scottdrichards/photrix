import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "./indexDatabase/openIndexSqlite.ts";
import { FeedbackStore } from "./feedback/feedbackStore.ts";
import { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import { walkFiles } from "./fileHandling/fileUtils.ts";
import { createTaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";
import {
  initAuthService,
  issueApiToken,
  issueShareToken,
  issueToken,
} from "./auth/authService.ts";
import type { AsyncSqlite } from "./common/asyncSqlite.ts";
import { overrideConfig } from "./config/config.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

overrideConfig({ PORT: "0" });
const { createServer } = await import("./createServer.ts");

type Response = { status: number; body: string };

const IN_LIST = ["/Trip/GrandCanyon_2024-06-12.jpg", "/Burst/IMG_3001.jpg"];
const OUT_OF_LIST = "/Burst/IMG_3002.jpg";

/**
 * Selection links end to end, on a copy of the synthetic `exampleFolder`
 * library: minted by the owner, enforced on every request, revoked from the
 * account panel, and surviving a restart. Filter links are checked alongside so
 * the old token format is known to still work.
 */
describe("selection share links", () => {
  let server: http.Server;
  let database: IndexDatabase;
  let sqlite: AsyncSqlite;
  let mediaRoot: string;
  let dbRoot: string;
  let session: string;

  const request = (
    requestPath: string,
    {
      method = "GET",
      body,
      token,
    }: { method?: string; body?: unknown; token?: string } = {},
  ): Promise<Response> =>
    new Promise((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const req = http.request(
        { hostname: "localhost", port, path: encodeURI(requestPath), method, headers },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });

  const file = (relativePath: string, token: string) =>
    request(`/api/files${relativePath}`, { token });

  const listing = async (token: string): Promise<string[]> => {
    const response = await request(
      "/api/files/?includeSubfolders=true&collapseMomentClusters=false&pageSize=500",
      { token },
    );
    expect(response.status).toBe(200);
    return (
      JSON.parse(response.body) as { items: Array<{ folder: string; fileName: string }> }
    ).items
      .map((item) => `${item.folder}${item.fileName}`)
      .sort();
  };

  const mint = (paths: unknown, token = session) =>
    request("/api/auth/share-selection", { method: "POST", token, body: { paths } });

  const mintOk = async (paths: string[]) => {
    const response = await mint(paths);
    expect(response.status).toBe(200);
    return JSON.parse(response.body) as { token: string; label: string; count: number };
  };

  beforeEach(async () => {
    overrideConfig({
      AUTH_PASSWORD: "test-password",
      PHOTRIX_SHARE_TOKEN_SECRET: "test-share-secret-of-at-least-32-chars",
    });
    mediaRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-selection-media-"));
    dbRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-selection-db-"));
    overrideConfig({ INDEX_DB_LOCATION: dbRoot });
    cpSync(path.join(process.cwd(), "exampleFolder"), mediaRoot, { recursive: true });

    const indexSqlite = await openIndexSqlite();
    sqlite = indexSqlite.sqlite;
    database = new IndexDatabase(mediaRoot, indexSqlite);
    await database.init();
    await database.startupMaintenance;
    const mediaPaths: string[] = [];
    for await (const filePath of walkFiles(mediaRoot)) {
      mediaPaths.push(path.relative(mediaRoot, filePath));
    }
    await database.files.addPaths(mediaPaths);
    await initAuthService(sqlite);
    session = issueToken("admin");

    server = createServer(database, mediaRoot, {
      taskOrchestrator: createTaskOrchestrator(database),
      featureFlags: await FeatureFlagStore.load(sqlite, {}),
      feedback: new FeedbackStore(sqlite),
      pushSubscriptions: new PushSubscriptionStore(sqlite),
    });
    if (!server.listening)
      await new Promise((resolve) => server.once("listening", resolve));
  });

  afterEach(async () => {
    overrideConfig({ AUTH_PASSWORD: undefined, PHOTRIX_SHARE_TOKEN_SECRET: undefined });
    await new Promise((resolve) => server.close(resolve));
    await database.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(dbRoot, { recursive: true, force: true });
  });

  it("mints a short link whose length doesn't grow with the selection", async () => {
    const { token, count, label } = await mintOk(IN_LIST);

    expect(token).toMatch(/^photrix-sel-v1\.[\w-]{22}$/);
    expect(count).toBe(2);
    expect(label).toMatch(/^2 photos/);
  });

  it("serves the listed files (200) and refuses every other file (403)", async () => {
    const { token } = await mintOk(IN_LIST);

    for (const listed of IN_LIST) expect((await file(listed, token)).status).toBe(200);
    expect((await file(OUT_OF_LIST, token)).status).toBe(403);
    expect((await file("/Trip/Malibu_2024-06-14.mov", token)).status).toBe(403);
    expect(await listing(token)).toEqual([...IN_LIST].sort());
  });

  it("is fixed: a file added to the library later never enters it, unlike a filter link", async () => {
    const { token } = await mintOk(IN_LIST);
    const folderLink = issueShareToken({ filter: { folder: "/Trip/" } });

    copyFileSync(
      path.join(mediaRoot, "Trip", "GrandCanyon_2024-06-12.jpg"),
      path.join(mediaRoot, "Trip", "Added_later.jpg"),
    );
    await database.files.addPaths(["Trip/Added_later.jpg"]);

    expect(await listing(token)).not.toContain("/Trip/Added_later.jpg");
    expect((await file("/Trip/Added_later.jpg", token)).status).toBe(403);
    expect(await listing(folderLink)).toContain("/Trip/Added_later.jpg");
  });

  it("tells the recipient's page it is a selection, with its label", async () => {
    const { token, label } = await mintOk(IN_LIST);

    const selectionInfo = await request("/api/share-info", { token });
    const viewInfo = await request("/api/share-info", {
      token: issueShareToken({ filter: { folder: "/Trip/" }, description: "Trip" }),
    });
    const ownerInfo = await request("/api/share-info", { token: session });

    expect(JSON.parse(selectionInfo.body)).toEqual({ kind: "selection", label });
    expect(JSON.parse(viewInfo.body)).toEqual({ kind: "view", label: "Trip" });
    expect(JSON.parse(ownerInfo.body)).toEqual({ kind: null, label: null });
  });

  it("is listed and revoked from the account panel, and stays revoked across a restart", async () => {
    const revoked = await mintOk(IN_LIST);
    const kept = await mintOk([OUT_OF_LIST]);

    const listed = await request("/api/account/share-links", { token: session });
    const links = (
      JSON.parse(listed.body) as { links: Array<{ token: string; label: string }> }
    ).links;
    expect(links.map((link) => link.token).sort()).toEqual(
      [revoked.token, kept.token].sort(),
    );
    expect(links.find((link) => link.token === kept.token)?.label).toBe(kept.label);

    const revoke = await request("/api/account/share-links/revoke", {
      method: "POST",
      token: session,
      body: { token: revoked.token },
    });
    expect(revoke.status).toBe(200);
    expect((await file(IN_LIST[0], revoked.token)).status).toBe(401);
    expect((await request("/share?token=" + revoked.token)).status).toBe(403);

    // A restart rebuilds the links from the database.
    await initAuthService(sqlite);
    expect((await file(IN_LIST[0], revoked.token)).status).toBe(401);
    expect((await file(OUT_OF_LIST, kept.token)).status).toBe(200);
    expect((await file(IN_LIST[0], kept.token)).status).toBe(403);
  });

  it("keeps old filter links working, including the old path-list fallback", async () => {
    const pathListToken = issueShareToken({ filter: { relativePath: IN_LIST } });
    const folderToken = issueShareToken({ filter: { folder: "/Trip/" } });

    expect((await file(IN_LIST[0], pathListToken)).status).toBe(200);
    expect((await file(OUT_OF_LIST, pathListToken)).status).toBe(403);
    expect(await listing(pathListToken)).toEqual([...IN_LIST].sort());
    expect((await file("/Trip/GrandCanyon_2024-06-12.jpg", folderToken)).status).toBe(
      200,
    );
    expect((await file(OUT_OF_LIST, folderToken)).status).toBe(403);
  });

  it("can't be minted by a share link, nor from paths the library doesn't have", async () => {
    const { token } = await mintOk(IN_LIST);

    expect((await mint(IN_LIST, token)).status).toBe(403);
    expect(
      (await mint(IN_LIST, issueShareToken({ filter: { folder: "/Trip/" } }))).status,
    ).toBe(403);
    expect((await mint(IN_LIST, "")).status).toBe(401);
    expect((await mint([])).status).toBe(400);
    expect((await mint("/Trip/GrandCanyon_2024-06-12.jpg")).status).toBe(400);
    expect((await mint(["/nope/missing.jpg"])).status).toBe(400);
  });

  it("drops unknown paths and records a link minted with an API key under its owner", async () => {
    const key = issueApiToken("admin", "agent").token;
    const response = await mint([IN_LIST[0], "/nope/missing.jpg"], key);
    expect(response.status).toBe(200);
    const { token, count } = JSON.parse(response.body) as {
      token: string;
      count: number;
    };
    expect(count).toBe(1);

    const listed = await request("/api/account/share-links", { token: session });
    expect(listed.body).toContain(token);
  });

  it("puts the search the files were picked from in the title", async () => {
    const response = await request("/api/auth/share-selection", {
      method: "POST",
      token: session,
      body: { paths: IN_LIST, search: "canyon" },
    });
    expect((JSON.parse(response.body) as { label: string }).label).toMatch(/^2 photos · “canyon”/);
  });

  describe("a link to the current view", () => {
    const mintView = async (body: Record<string, unknown>) => {
      const response = await request("/api/auth/share-token", {
        method: "POST",
        token: session,
        body,
      });
      expect(response.status).toBe(200);
      return (JSON.parse(response.body) as { token: string }).token;
    };
    const search = async (query: string, token: string): Promise<string[]> => {
      const response = await request(`/api/search?q=${query}&sources=text&limit=200`, { token });
      expect(response.status).toBe(200);
      return (
        JSON.parse(response.body) as { items: Array<{ folder: string; fileName: string }> }
      ).items
        .map((item) => `${item.folder}${item.fileName}`)
        .sort();
    };
    // Text matching only, so no model is needed: "burst" is a folder's name.
    const burstSearch = {
      filter: {},
      semanticQuery: "burst",
      searchSources: ["text"],
      view: "/?q=burst&sources=text&sort=date%3Aasc",
    };

    it("opens on the search, with the same results the owner saw", async () => {
      const token = await mintView(burstSearch);
      const found = await search("burst", session);
      expect(found).toEqual(expect.arrayContaining(["/Burst/IMG_3001.jpg"]));
      expect(await search("burst", token)).toEqual(found);

      const page = await request(`/share?token=${token}`);
      expect(page.status).toBe(200);
      expect(page.body).toContain(
        `window.location.replace("./?token=${token}&q=burst&sources=text&sort=date%3Aasc")`,
      );
    });

    it("lets a visitor reach nothing past the results, whatever they ask for", async () => {
      const token = await mintView(burstSearch);
      const outside = "/Trip/GrandCanyon_2024-06-12.jpg";

      expect((await file("/Burst/IMG_3001.jpg", token)).status).toBe(200);
      expect((await file(outside, token)).status).toBe(403);
      expect(await search("trip", session)).toContain(outside);
      expect(await search("trip", token)).toEqual([]);
      expect(await listing(token)).toEqual(await search("burst", session));
    });

    it("takes no access from the view: a wider view opens no more files", async () => {
      const token = await mintView({
        filter: { folder: { folder: "/Trip", recursive: true } },
        view: "/?q=burst",
      });
      expect((await file("/Burst/IMG_3001.jpg", token)).status).toBe(403);
      expect(await search("burst", token)).toEqual([]);
    });

    it("stays live: a photo added later that the search finds is in it", async () => {
      const token = await mintView(burstSearch);
      copyFileSync(
        path.join(mediaRoot, "Burst", "IMG_3001.jpg"),
        path.join(mediaRoot, "Burst", "Added_later.jpg"),
      );
      await database.files.addPaths(["Burst/Added_later.jpg"]);
      expect(await search("burst", token)).toContain("/Burst/Added_later.jpg");
    });

    it("shows whole folders when the view did, and no other folder", async () => {
      const token = await mintView({
        filter: { fileName: "IMG_3001.jpg" },
        expandToFolder: true,
        view: "/?expand=1",
      });
      expect((await file("/Burst/IMG_3002.jpg", token)).status).toBe(200);
      expect((await file("/Trip/GrandCanyon_2024-06-12.jpg", token)).status).toBe(403);
    });
  });
});
