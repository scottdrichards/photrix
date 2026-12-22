import type http from "node:http";
import { z } from "zod";
import type { UnreadableFilesResponse, UnreadableRetryResponse } from "@photrix/api-contract";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { writeJson } from "../common/writeJson.ts";
import {
  processThumbnailBackfill,
  readThumbnailBackfillLimits,
} from "../imageProcessing/thumbnailBackfill.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../taskOrchestrator/taskOrchestrator.ts";

type Deps = {
  database: IndexDatabase;
  taskOrchestrator: Pick<TaskOrchestrator, "addTask">;
};

/** GET /api/status/unreadable-files: every library file that can't be decoded, and why. */
export const unreadableFilesRequestHandler = async (
  res: http.ServerResponse,
  { database }: Pick<Deps, "database">,
) => {
  const body: UnreadableFilesResponse = { files: await database.unreadable.list() };
  writeJson(res, 200, body);
};

const PATH = "'path' must be a string";
const retryBody = z.object({ path: z.string({ error: PATH }).optional() }, { error: PATH });

/**
 * POST /api/status/unreadable-files/retry: queues another attempt at `path`, or
 * at every listed file without one. A file stays listed until it decodes.
 */
export const createUnreadableRetryHandler = ({ database, taskOrchestrator }: Deps) => {
  let running = false;
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const body = await readValidatedJson(req, res, retryBody, {
      withPath: false,
      maxBytes: 16 * 1024,
    });
    if (!body) return;

    const listed = (await database.unreadable.list()).map(({ path }) => path);
    const paths = body.path === undefined ? listed : listed.filter((p) => p === body.path);
    if (body.path !== undefined && paths.length === 0) {
      writeJson(res, 404, { error: "That file is not on the unreadable list" });
      return;
    }
    if (running) {
      writeJson(res, 409, { error: "A retry is already queued or running" });
      return;
    }
    if (paths.length > 0) {
      running = true;
      taskOrchestrator.addTask(
        {
          name: "Retry unreadable files",
          start: () => {
            const runner = processThumbnailBackfill(
              database,
              { ...readThumbnailBackfillLimits(), isEnabled: () => true },
              {},
              new Set(paths),
            );
            const completion = runner.onComplete().finally(() => {
              running = false;
            });
            return { ...runner, onComplete: () => completion };
          },
          resources: { cpu: 0.25 },
        },
        "background",
      );
    }
    const response: UnreadableRetryResponse = { queued: paths.length };
    writeJson(res, 202, response);
  };
};
