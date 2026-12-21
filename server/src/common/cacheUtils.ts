import { createHash, randomBytes } from "crypto";
import { mkdir, rm, stat, writeFile } from "fs/promises";
import { userInfo } from "os";
import { basename, dirname, extname, join, parse, resolve } from "path";
import { config } from "../config/config.ts";

export const mediaCacheDir = (): string => join(config().media.cacheDir, "media");

// mkdir(recursive) succeeds silently when the directory already exists, even if
// it's owned by another user and unwritable to us — so a cache dir left behind by
// a prior root-run instance passes creation but then EACCES-es on the first
// per-file mkdir, surfacing as an opaque 500 at request time. Probe writability
// explicitly here so a misowned cache dir fails loudly at boot instead.
const assertWritableDirectory = async (dir: string): Promise<void> => {
  const probe = join(dir, `.write-probe-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(probe, "");
  } catch (error) {
    const owner = await stat(dir)
      .then(({ uid }) => `uid ${uid}`)
      .catch(() => "unknown owner");
    const { username, uid } = userInfo();
    throw new Error(
      `Cache directory ${dir} is not writable (owned by ${owner}; ` +
        `server runs as ${username}/uid ${uid}). This usually means the ` +
        `directory was created by a different user (e.g. a prior root-run ` +
        `instance). Fix ownership (chown -R ${username} ${dir}) or remove it, ` +
        `then restart. Original error: ${
          error instanceof Error ? error.message : String(error)
        }`,
    );
  } finally {
    await rm(probe, { force: true });
  }
};

export const initializeCacheDirectories = async () =>
  Promise.all(
    [config().media.cacheDir, mediaCacheDir(), config().hls.cacheDir].map(async (dir) => {
      await mkdir(dir, { recursive: true });
      await assertWritableDirectory(dir);
    }),
  );

export const getHash = (filePath: string, modifiedTimeMs: number): string => {
  const hashInput = `${filePath}:${modifiedTimeMs}`;
  return createHash("md5").update(hashInput).digest("hex");
};

const getRootKey = (rootPath: string): string => {
  const normalized = rootPath
    .replace(/[\\/:]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return normalized || "root";
};

/**
 * The cache folder name for a source file: its name without the extension.
 * `..jpg` and `...jpg` would leave `.` and `..`, which name the folder they are
 * in and the one above, where other files' caches live, so those two get a
 * name of their own. Every other name is kept, so existing caches stay valid.
 */
const cacheFolderName = (absolutePath: string): string => {
  const stem = basename(absolutePath, extname(absolutePath));
  return stem === "." || stem === ".." ? `${stem}%stem` : stem;
};

const getMirroredSourceParts = (
  filePath: string,
): {
  rootKey: string;
  relativeDirectory: string;
  sourceName: string;
} => {
  const absolutePath = resolve(filePath);
  const { root } = parse(absolutePath);
  const pathAfterRoot = absolutePath.slice(root.length);
  const rawRelativeDirectory = dirname(pathAfterRoot);
  return {
    rootKey: getRootKey(root),
    relativeDirectory: rawRelativeDirectory === "." ? "" : rawRelativeDirectory,
    sourceName: cacheFolderName(absolutePath),
  };
};

export const getMirroredCacheBaseDirectory = (filePath: string): string => {
  const { rootKey, relativeDirectory, sourceName } = getMirroredSourceParts(filePath);
  return join(mediaCacheDir(), rootKey, relativeDirectory, sourceName);
};

export const getMirroredCachedFilePath = (
  filePath: string,
  suffix: string | number,
  extension: string,
): string => join(getMirroredCacheBaseDirectory(filePath), `${suffix}.${extension}`);

export const getMirroredHLSDirectory = (
  filePath: string,
  ...subdirectories: string[]
): string => {
  const { rootKey, relativeDirectory, sourceName } = getMirroredSourceParts(filePath);
  return join(
    config().hls.cacheDir,
    rootKey,
    relativeDirectory,
    sourceName,
    "hls",
    ...subdirectories,
  );
};
