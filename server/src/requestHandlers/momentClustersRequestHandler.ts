import type * as http from "http";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { writeJson } from "../common/writeJson.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";

/**
 * Mutating endpoints for moment clusters (burst/near-duplicate stacks) — the
 * two persistent user actions the gallery's expanded-stack view offers:
 * picking a different representative, and permanently dissolving the stack.
 * Mirrors peopleRequestHandler.ts's shape (rename/merge/separate) for face
 * clusters. Read access (fetching a cluster's members) goes through the
 * regular /api/files query endpoint's `aggregate=momentClusterDetail`, same
 * as face clusters' `aggregate=peopleClusterDetail`.
 */
const MAX_ID_LENGTH = 64;
const MAX_PATH_LENGTH = 4096;

const REPRESENTATIVE = "Missing clusterId or path";
const representativeBody = z.object(
  {
    clusterId: z.string({ error: REPRESENTATIVE }).min(1).max(MAX_ID_LENGTH),
    path: z.string({ error: REPRESENTATIVE }).min(1).max(MAX_PATH_LENGTH),
  },
  { error: REPRESENTATIVE },
);
const dissolveBody = z.object(
  { clusterId: z.string({ error: "Missing clusterId" }).min(1).max(MAX_ID_LENGTH) },
  { error: "Missing clusterId" },
);

export const momentClustersRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // POST /api/moment-clusters/representative — override the auto-picked
  // representative and pin the choice so background re-scoring never
  // overwrites it.
  if (url.pathname === "/api/moment-clusters/representative" && req.method === "POST") {
    const body = await readValidatedJson(req, res, representativeBody, {
      withPath: false,
    });
    if (!body) return;
    const ok = await database.moments.setMomentClusterRepresentative(
      body.clusterId,
      body.path,
    );
    if (!ok) {
      writeJson(res, 404, { error: "Cluster or member not found" });
      return;
    }
    writeJson(res, 200, { ok: true });
    return;
  }

  // POST /api/moment-clusters/dissolve — permanently break the stack apart.
  // Every member goes back to showing individually in the gallery from now on
  // (the background task never re-clusters an already-processed file). The
  // client-only "temporary" unstack never calls this.
  if (url.pathname === "/api/moment-clusters/dissolve" && req.method === "POST") {
    const body = await readValidatedJson(req, res, dissolveBody, { withPath: false });
    if (!body) return;
    const ok = await database.moments.dissolveMomentCluster(body.clusterId);
    if (!ok) {
      writeJson(res, 404, { error: "Cluster not found" });
      return;
    }
    writeJson(res, 200, { ok: true });
    return;
  }

  writeJson(res, 404, { error: "Not found" });
};
