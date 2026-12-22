import type http from "node:http";
import type { TaskOrchestrator } from "../taskOrchestrator/taskOrchestrator.ts";
import { writeJson } from "../common/writeJson.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";

const ENABLED = "'enabled' must be a boolean";
const toggleBody = z.object(
  { enabled: z.boolean({ error: ENABLED }) },
  { error: ENABLED },
);

export const statusBackgroundTasksRequestHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  { taskOrchestrator }: { taskOrchestrator: TaskOrchestrator },
) => {
  const payload = await readValidatedJson(req, res, toggleBody, {
    withPath: false,
    maxBytes: 1024,
  });
  if (!payload) return;

  taskOrchestrator.setPerformBackgroundTasks(payload.enabled);
  writeJson(res, 200, { enabled: taskOrchestrator.getPerformBackgroundTasks() });
};
