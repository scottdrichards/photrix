import { attemptSync } from "../common/result.ts";
import { FilterCompileError } from "../indexDatabase/filterToSQL.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";

/**
 * The `filter` query parameter, or null when absent. Throws `FilterCompileError`
 * on malformed JSON, which the server answers with a 400.
 */
export const parseFilterParam = (raw: string | null): FilterElement | null => {
  if (!raw) return null;
  const parsed = attemptSync(() => JSON.parse(raw) as FilterElement);
  if (!parsed.ok) throw new FilterCompileError("filter must be valid JSON");
  return parsed.value;
};
