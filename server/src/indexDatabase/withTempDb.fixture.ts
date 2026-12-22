import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { IndexDatabase } from "./indexDatabase.ts";
import { openIndexSqlite } from "./openIndexSqlite.ts";
import { overrideConfig } from "../config/config.fixture.ts";

/**
 * Time limit for a test that starts a database, set with jest.setTimeout at the
 * top of each such spec file. Opening one spawns the SQLite worker threads and
 * runs every migration, ~0.5 s locally and up to ~1.2 s on CI, so Jest's 5 s
 * default left room for a 4x slowdown and no more. On 2026-12-15 a GitHub
 * runner paused every process for ~5 s at once and two such tests failed with
 * nothing wrong. 15 s rides out a pause like that and still catches a hang.
 */
export const DATABASE_TEST_TIMEOUT_MS = 15_000;

/**
 * Runs `testFn` against a fresh, empty database over an empty media root, then
 * closes it and deletes both directories.
 *
 * `init()` resolves before startup maintenance and the vector index load, which
 * both run in the background. Both are awaited first: maintenance can clear
 * fields a test just set, and cleanup must not delete the directory under a
 * load still in progress.
 */
export const withTempDb = async (
  testFn: (db: IndexDatabase, sqlite: AsyncSqlite) => Promise<void>,
) => {
  const mediaRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-media-root-"));
  const dbRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-db-root-"));
  overrideConfig({ INDEX_DB_LOCATION: dbRoot });
  let db: IndexDatabase | undefined;
  try {
    const indexSqlite = await openIndexSqlite();
    db = new IndexDatabase(mediaRoot, indexSqlite);
    await db.init();
    await db.startupMaintenance;
    await db.vectorIndexLoaded;
    await testFn(db, indexSqlite.sqlite);
  } finally {
    await db?.close();
    rmSync(mediaRoot, { recursive: true, force: true });
    rmSync(dbRoot, { recursive: true, force: true });
  }
};
