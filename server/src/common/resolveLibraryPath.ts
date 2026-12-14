import { realpath } from "node:fs/promises";
import path from "node:path";

export type LibraryPath = {
  /** Where to read the file. */
  absolutePath: string;
  /** The same file relative to the library, with `/` separators: the form the index stores. */
  relativePath: string;
};

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/**
 * Resolves a library path from a request, or returns null when it points
 * outside the library.
 *
 * The check is made twice: once on the path as written, after `..` and `.`
 * are folded, and again on the real path once symlinks are followed, so a
 * link inside the library can't lead out of it. A name that only starts with
 * `..`, like `..notes.jpg`, is an ordinary file. A path that doesn't exist
 * passes on the first check alone, so the caller can answer 404.
 *
 * Use `relativePath` for share checks and index lookups, so they see the
 * same file that is read.
 */
export const resolveLibraryPath = async (
  storageRoot: string,
  subPath: string,
): Promise<LibraryPath | null> => {
  const root = path.resolve(storageRoot);
  const absolutePath = path.join(root, subPath);
  if (!isInside(root, absolutePath)) return null;

  let realTarget: string;
  try {
    realTarget = await realpath(absolutePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    realTarget = "";
  }
  if (realTarget && !isInside(await realpath(root), realTarget)) return null;

  return {
    absolutePath,
    relativePath: path.relative(root, absolutePath).split(path.sep).join("/"),
  };
};
