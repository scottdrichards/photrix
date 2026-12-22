import type * as http from "http";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { QueryOptions } from "../indexDatabase/indexDatabase.type.ts";
import { writeJson } from "../common/writeJson.ts";
import { readJsonRequest } from "../common/readBody.ts";
import { FilterCompileError, filterToSQL } from "../indexDatabase/filterToSQL.ts";

/**
 * Single-user app settings (feedback #95). Currently just the default
 * exclusion filter — a standing "hide these by default" filter (e.g. a face
 * cluster or folder) applied to every /api/files-backed view unless the
 * caller passes `includeExcluded=true`. See queryHandler.ts for where it's
 * applied, and resolveShareFilter for share links, which can't opt out.
 */
export const settingsRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === "/api/settings/default-exclusion" && req.method === "GET") {
    const filter = await database.maintenance.getDefaultExclusionFilter();
    writeJson(res, 200, { filter });
    return;
  }

  if (url.pathname === "/api/settings/default-exclusion" && req.method === "POST") {
    const body = await readJsonRequest<unknown>(req, res, {
      ifEmpty: {},
      maxBytes: 64 * 1024,
    });
    if (!body) return;
    const filter = (body as { filter?: QueryOptions["filter"] | null }).filter ?? null;
    // Every gallery query applies this filter, so one that can't compile would
    // break them all. Refuse it here, where the reason can be shown.
    if (filter !== null) {
      try {
        filterToSQL(filter);
      } catch (error) {
        if (!(error instanceof FilterCompileError)) throw error;
        writeJson(res, 400, { error: `Invalid filter: ${error.message}` });
        return;
      }
    }
    await database.maintenance.setDefaultExclusionFilter(filter);
    writeJson(res, 200, { ok: true });
    return;
  }

  writeJson(res, 404, { error: "Not found" });
};
