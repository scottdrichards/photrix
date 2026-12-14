import type http from "node:http";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import { combineFilters } from "../shareScope/shareScope.ts";
import { generateShareDescription } from "../shareDescription/generateShareDescription.ts";
import { writeJson } from "../common/writeJson.ts";
import { readJsonRequest } from "../common/readBody.ts";

const MAX_SEMANTIC_QUERY_LENGTH = 1000;

export const pageTitleRequestHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  database: IndexDatabase,
  shareFilter: unknown = null,
): Promise<void> => {
  // Share-link viewers call this too, and the title comes from a local model,
  // so the body is small and the query the model is asked about is capped.
  const body = await readJsonRequest<{ filter?: FilterElement; semanticQuery?: unknown }>(
    req,
    res,
    { maxBytes: 64 * 1024 },
  );
  if (!body) return;

  const callerFilter: FilterElement = body.filter ?? {};
  const title = await generateShareDescription({
    filter: shareFilter
      ? combineFilters([shareFilter, callerFilter])
      : callerFilter,
    semanticQuery:
      typeof body.semanticQuery === "string"
        ? body.semanticQuery.slice(0, MAX_SEMANTIC_QUERY_LENGTH)
        : undefined,
    database,
  });

  writeJson(res, 200, { title });
};
