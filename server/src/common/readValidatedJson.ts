import type http from "node:http";
import type { z } from "zod";
import { readJsonRequest } from "./readBody.ts";
import { writeJson } from "./writeJson.ts";

type ReadOptions = Parameters<typeof readJsonRequest>[2] & {
  /**
   * Prefix the message with the field it is about (`tags: Too big`). Turn off
   * when the schema's own messages already name the field.
   */
  withPath?: boolean;
};

/** The first problem zod found, as one line a client can show: `tags: Too big`. */
const describeIssue = (error: z.ZodError, withPath: boolean): string => {
  const [issue] = error.issues;
  if (!issue) return "Invalid request body";
  const where = issue.path.join(".");
  return where && withPath ? `${where}: ${issue.message}` : issue.message;
};

/**
 * Reads a JSON body and checks it against `schema`. A body that's too large,
 * isn't JSON or doesn't match is answered here (413 or 400, with the reason)
 * and null is returned, so the handler only has to return.
 */
export const readValidatedJson = async <Schema extends z.ZodType>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  schema: Schema,
  { withPath = true, ...readOptions }: ReadOptions = {},
): Promise<z.infer<Schema> | null> => {
  const body = await readJsonRequest<unknown>(req, res, readOptions);
  if (body === null) return null;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    writeJson(res, 400, { error: describeIssue(parsed.error, withPath) });
    return null;
  }
  return parsed.data;
};
