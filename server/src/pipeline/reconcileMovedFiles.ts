import { stat } from "node:fs/promises";
import path from "node:path";
import { attempt } from "../common/result.ts";
import { stripLeadingSlash } from "../common/stripLeadingSlash.ts";
import { fullFileHash, quickFileHash } from "../fileHandling/fileFingerprint.ts";
import type { FileFingerprint } from "../indexDatabase/fileRecord.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { canonicalRelativePath } from "../indexDatabase/utils/pathUtils.ts";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("reconcileMovedFiles");

const noPause = () => Promise.resolve();

/**
 * Before a scan prunes paths it no longer finds, looks for each one at a new
 * path: a file moved by another computer on the share, or while photrix was
 * down, reaches the scan as one missing path and one new path, and pruning
 * would drop its rating, tags, faces and verdicts. A missing path is matched
 * to a file now on disk with the same size and quick hash, either one the scan
 * just found or an indexed copy with no in-app edits, and the match must be
 * confirmed: by full hash when the missing file had one, otherwise by the same
 * file name. Exactly one confirmed match moves the rows across
 * (`adoptMovedFile`); none, or more than one that the name can't separate,
 * leaves the path to be pruned as before. Returns the paths still missing.
 */
export const reconcileMovedFiles = async (
  database: IndexDatabase,
  missingPaths: string[],
  newPaths: string[],
): Promise<string[]> => {
  const missing = (await database.files.getFingerprints(missingPaths)).filter(
    (m): m is FileFingerprint & { quickHash: string; hashedSize: number } =>
      m.quickHash !== null && m.hashedSize !== null,
  );
  if (missing.length === 0) return missingPaths;

  const absolute = (relativePath: string) =>
    path.join(database.storagePath, stripLeadingSlash(relativePath));
  const missingSizes = new Set(missing.map((m) => m.hashedSize));

  // Quick-hash only the new files whose size some missing file had.
  const newBySize = new Map<number, string[]>();
  for (const newPath of newPaths.map(canonicalRelativePath)) {
    const stats = await attempt(stat(absolute(newPath)));
    if (!stats.ok || !missingSizes.has(Number(stats.value.size))) continue;
    const size = Number(stats.value.size);
    newBySize.set(size, [...(newBySize.get(size) ?? []), newPath]);
  }
  const quickHashes = new Map<string, string | null>();
  const quickOf = async (relativePath: string, size: number) => {
    if (!quickHashes.has(relativePath)) {
      const hashed = await attempt(quickFileHash(absolute(relativePath), size));
      quickHashes.set(relativePath, hashed.ok ? hashed.value : null);
    }
    return quickHashes.get(relativePath);
  };

  const missingSet = new Set(missingPaths);
  const claimed = new Set<string>();
  const adopted = new Set<string>();
  for (const m of missing) {
    const fromScan: string[] = [];
    for (const candidate of newBySize.get(m.hashedSize) ?? []) {
      if ((await quickOf(candidate, m.hashedSize)) === m.quickHash) fromScan.push(candidate);
    }
    const copies = (await database.files.findUneditedByQuickHash(m.hashedSize, m.quickHash))
      .filter((copy) => !missingSet.has(copy.relativePath));
    const storedFull = new Map(copies.map((copy) => [copy.relativePath, copy.fullHash]));
    const candidates = [...new Set([...fromScan, ...copies.map((c) => c.relativePath)])].filter(
      (candidate) => !claimed.has(candidate),
    );

    const confirmed: string[] = [];
    for (const candidate of candidates) {
      if (m.fullHash === null) {
        if (path.basename(candidate) === path.basename(m.relativePath)) confirmed.push(candidate);
        continue;
      }
      const stored = storedFull.get(candidate);
      const computed = stored
        ? null
        : await attempt(fullFileHash(absolute(candidate), m.hashedSize, noPause));
      const full = stored ?? (computed?.ok ? computed.value : null);
      if (full === m.fullHash) confirmed.push(candidate);
    }
    const sameName = confirmed.filter(
      (candidate) => path.basename(candidate) === path.basename(m.relativePath),
    );
    const match = confirmed.length === 1 ? confirmed[0] : sameName.length === 1 ? sameName[0] : null;
    if (match === null) {
      if (confirmed.length > 1) {
        log.warn(
          { path: m.relativePath, matches: confirmed.length },
          "A missing file matches several files; leaving it to be pruned",
        );
      }
      continue;
    }
    await database.files.adoptMovedFile(m.relativePath, match);
    log.info({ oldPath: m.relativePath, newPath: match }, "Moved file recognised by content");
    claimed.add(match);
    adopted.add(m.relativePath);
  }
  return missingPaths.filter((p) => !adopted.has(p));
};
