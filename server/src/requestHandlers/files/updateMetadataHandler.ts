import type * as http from "http";
import { z } from "zod";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import { writeJson } from "../../common/writeJson.ts";
import { readValidatedJson } from "../../common/readValidatedJson.ts";

const MAX_TAGS = 200;
const MAX_TAG_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 10_000;

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * The editable fields. A field left out is unchanged; `null` clears it. Ratings
 * are 0 to 5, where 0 means unrated (the store keeps 0 as NULL).
 */
const metadataPatch = z
  .object({
    rating: z.number().min(0).max(5).nullable(),
    tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS),
    editAdj: z.string().refine(isJson, "must be valid JSON").nullable(),
    description: z.string().max(MAX_DESCRIPTION_LENGTH).nullable(),
  })
  .partial()
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: "Provide at least one of: rating, tags, editAdj, description",
  });

/**
 * PATCH /api/files/{path} — update the user-editable tagging fields (star
 * `rating`, freeform `tags`, and free-text `description`) on a single file.
 * Share links never reach it: the route is forbidden to them.
 */
export const updateFileMetadataHandler = async (
  req: http.IncomingMessage,
  subPath: string,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const patch = await readValidatedJson(req, res, metadataPatch, {
    maxBytes: 64 * 1024,
    ifEmpty: {},
  });
  if (!patch) return;

  const updated = await database.files.updateUserMetadata(subPath, patch);
  if (!updated) {
    writeJson(res, 404, { error: "File not found" });
    return;
  }

  writeJson(res, 200, { ok: true });
};
