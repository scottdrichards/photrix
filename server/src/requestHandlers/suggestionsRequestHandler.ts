import type * as http from "http";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import { writeJson } from "../common/writeJson.ts";
import { FilterCompileError } from "../indexDatabase/filterToSQL.ts";
import { getLogger } from "../observability/logger.ts";
import { parseFilterParam } from "./parseFilterParam.ts";

const log = getLogger("suggestionsRequestHandler");

type SuggestionsField =
  | "personInImage"
  | "tags"
  | "aiTags"
  | "cameraMake"
  | "cameraModel"
  | "lens"
  | "rating";

type Options = {
  database: IndexDatabase;
  shareFilter?: unknown;
};

const suggestionFields: SuggestionsField[] = [
  "personInImage",
  "tags",
  "aiTags",
  "cameraMake",
  "cameraModel",
  "lens",
  "rating",
];

const isSuggestionsField = (value: string): value is SuggestionsField => {
  return suggestionFields.includes(value as SuggestionsField);
};

export const suggestionsRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  { database, shareFilter }: Options,
) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const fieldParam = url.searchParams.get("field") ?? "";
    const query = (url.searchParams.get("q") ?? "").trim();
    const path = (url.searchParams.get("path") ?? "").trim();
    const includeSubfolders = url.searchParams.get("includeSubfolders") === "true";
    const includeCounts = url.searchParams.get("includeCounts") === "true";
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10);

    if (!isSuggestionsField(fieldParam)) {
      writeJson(res, 400, { error: "Invalid field" });
      return;
    }

    const pathFilter: FilterElement = path
      ? {
          folder: {
            folder: path,
            recursive: includeSubfolders,
          },
        }
      : {};

    const extraFilter = parseFilterParam(url.searchParams.get("filter"));

    const filterParts: FilterElement[] = [
      ...(shareFilter ? [shareFilter] : []),
      pathFilter,
      ...(extraFilter ? [extraFilter] : []),
    ];

    const filter: FilterElement =
      filterParts.length === 1
        ? filterParts[0]
        : { operation: "and", conditions: filterParts };

    const limit = Number.isFinite(limitParam) ? limitParam : 8;

    if (includeCounts) {
      const suggestions = await (() =>
        database.suggestions.queryFieldSuggestionsWithCounts({
          field: fieldParam,
          search: query,
          filter,
          limit,
        }))();

      writeJson(res, 200, { suggestions });
      return;
    }

    const suggestions = await (() =>
      database.suggestions.queryFieldSuggestions({
        field: fieldParam,
        search: query,
        filter,
        limit,
      }))();

    writeJson(res, 200, { suggestions });
  } catch (error) {
    // The caller's mistake: createServer answers it with a 400.
    if (error instanceof FilterCompileError) throw error;
    // The message stays in the log: it can name absolute paths or SQL.
    log.error({ err: error }, "Suggestions query failed");
    writeJson(res, 500, { error: "Internal server error" });
  }
};
