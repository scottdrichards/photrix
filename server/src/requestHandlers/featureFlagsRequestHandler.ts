import type http from "node:http";
import { isFeatureFlagName } from "@photrix/api-contract/feature-flags";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";
import { attempt } from "../common/result.ts";
import { FeatureFlagPinnedError, type FeatureFlagStore } from "../featureFlags/featureFlagStore.ts";
import { writeJson } from "../common/writeJson.ts";

const PREFIX = "/api/feature-flags";

const ENABLED = "'enabled' must be true, false or null";
const overrideBody = z.object(
  { enabled: z.boolean({ error: ENABLED }).nullable() },
  { error: ENABLED },
);

/**
 * GET /api/feature-flags          every flag's state. Open to share links too:
 *                                 the client needs them to render.
 * PUT /api/feature-flags/<name>   { "enabled": true | false | null } sets or clears
 *                                 the runtime override. Signed-in sessions only.
 */
export const featureFlagsRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  { store, canChange }: { store: FeatureFlagStore; canChange: boolean },
): Promise<void> => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (req.method === "GET" && pathname === PREFIX) {
    writeJson(res, 200, { flags: store.list() });
    return;
  }
  if (req.method !== "PUT" || !pathname.startsWith(`${PREFIX}/`)) {
    writeJson(res, 404, { error: "Not found" });
    return;
  }
  if (!canChange) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }
  const name = decodeURIComponent(pathname.slice(PREFIX.length + 1));
  if (!isFeatureFlagName(name)) {
    writeJson(res, 404, { error: `No feature flag named "${name}"` });
    return;
  }
  const body = await readValidatedJson(req, res, overrideBody, {
    withPath: false,
    maxBytes: 1024,
  });
  if (!body) return;
  const set = await attempt(store.setOverride(name, body.enabled));
  if (!set.ok && set.error instanceof FeatureFlagPinnedError) {
    writeJson(res, 409, { error: set.error.message });
    return;
  }
  if (!set.ok) throw set.error;
  writeJson(res, 200, { flags: store.list() });
};
