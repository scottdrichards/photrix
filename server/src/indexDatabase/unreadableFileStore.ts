import type { UnreadableFile, UnreadableReason } from "@photrix/api-contract";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { joinPath, splitPath } from "./utils/pathUtils.ts";

/** What a file looked like when it failed. The same values mean the same content. */
export type FileFingerprint = { sizeInBytes: number; mtimeMs: number };

export type UnreadableDiagnosis = {
  reason: Exclude<UnreadableReason, "analysis">;
  contains: UnreadableFile["contains"] | null;
};

type UnreadableRow = {
  folder: string;
  fileName: string;
  sizeInBytes: number | null;
  reason: UnreadableReason;
  contains: UnreadableFile["contains"] | null;
  failedAt: number;
};

/**
 * Library files that can't be decoded, so background work doesn't read them
 * again on every restart and the owner can see which they are.
 *
 * They have their own table, not columns on `files`: `prepareTables` drops
 * columns a build doesn't know, so rolling back would rewrite the whole `files`
 * table, while it leaves unknown tables alone. Reads join to `files`, so a row
 * left by a build that didn't maintain this table is never shown.
 *
 * Image and video analysis keep their own mark (`files.analysisDecodeErrorAt`).
 * The list includes files that only have that one.
 */
export class UnreadableFileStore {
  constructor(private readonly db: AsyncSqlite) {}

  /** Remembers that the file can't be decoded as it is now. */
  async remember(
    relativePath: string,
    { sizeInBytes, mtimeMs }: FileFingerprint,
    { reason, contains }: UnreadableDiagnosis,
  ): Promise<void> {
    const { folder, fileName } = splitPath(relativePath);
    await this.db.run(
      `INSERT OR REPLACE INTO unreadableFiles
         (folder, fileName, sizeInBytes, mtimeMs, reason, contains, failedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [folder, fileName, sizeInBytes, mtimeMs, reason, contains, Date.now()],
    );
  }

  /** Clears every mark on a file that turned out to be readable, so analysis tries it too. */
  async forget(relativePath: string): Promise<void> {
    const { folder, fileName } = splitPath(relativePath);
    await this.db.transaction([
      {
        sql: "DELETE FROM unreadableFiles WHERE folder = ? AND fileName = ?",
        params: [folder, fileName],
      },
      {
        sql: `UPDATE files SET analysisDecodeErrorAt = NULL
              WHERE folder = ? AND fileName = ? AND analysisDecodeErrorAt IS NOT NULL`,
        params: [folder, fileName],
      },
    ]);
  }

  /** Every remembered file, by relative path, as it was when it failed. */
  async getFingerprints(): Promise<Map<string, FileFingerprint>> {
    const rows = await this.db.all<{ folder: string; fileName: string } & FileFingerprint>(
      "SELECT folder, fileName, sizeInBytes, mtimeMs FROM unreadableFiles",
    );
    return new Map(
      rows.map(({ folder, fileName, sizeInBytes, mtimeMs }) => [
        joinPath(folder, fileName),
        { sizeInBytes, mtimeMs },
      ]),
    );
  }

  /** Every unreadable file still in the index, in folder order. */
  async list(): Promise<UnreadableFile[]> {
    const rows = await this.db.all<UnreadableRow>(
      `SELECT u.folder, u.fileName, u.sizeInBytes, u.reason, u.contains, u.failedAt
         FROM unreadableFiles u
         JOIN files f ON f.folder = u.folder AND f.fileName = u.fileName
       UNION ALL
       SELECT f.folder, f.fileName, f.sizeInBytes, 'analysis', NULL, f.analysisDecodeErrorAt
         FROM files f
        WHERE f.analysisDecodeErrorAt IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM unreadableFiles u
             WHERE u.folder = f.folder AND u.fileName = f.fileName
          )
       ORDER BY 1, 2`,
    );
    return rows.map(({ folder, fileName, sizeInBytes, reason, contains, failedAt }) => ({
      path: joinPath(folder, fileName),
      sizeInBytes,
      reason,
      ...(contains ? { contains } : {}),
      failedAt,
    }));
  }
}
