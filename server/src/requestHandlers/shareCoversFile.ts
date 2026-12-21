import type { LibraryPath } from "../common/resolveLibraryPath.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";

/**
 * Whether a share link's filter covers a file: both the path that was asked
 * for and, when that is a symlink, the file it leads to.
 */
export const shareCoversFile = async (
  database: IndexDatabase,
  { relativePath, realRelativePath }: LibraryPath,
  shareFilter: FilterElement,
): Promise<boolean> => {
  for (const candidate of new Set([relativePath, realRelativePath])) {
    if (!(await database.fileQueries.fileMatchesFilter(candidate, shareFilter))) return false;
  }
  return true;
};
