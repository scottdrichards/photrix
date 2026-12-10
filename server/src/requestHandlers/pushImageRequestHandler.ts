import type http from "node:http";
import { writeJson } from "../common/writeJson.ts";
import { verifyPushImageUrl } from "../onThisDay/pushImageUrl.ts";
import { filesEndpointRequestHandler } from "./files/filesRequestHandler.ts";

type Options = Omit<Parameters<typeof filesEndpointRequestHandler>[2], "shareFilter">;

/**
 * `GET /api/push/image?path&size&expires&sig`: the picture in an "on this day"
 * notification. The browser fetches it without the app's sign-in token, so it
 * runs before the auth gate and the signature is the whole access check: one
 * photo, a small JPEG, until the link expires (see `pushImageUrl`).
 */
export const pushImageRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  options: Options,
): Promise<void> => {
  const grant = verifyPushImageUrl(new URL(req.url, "http://localhost").searchParams, new Date());
  if (!grant) {
    writeJson(res, 403, { error: "This link has expired or is not valid" });
    return;
  }
  const encodedPath = grant.path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
  // Served exactly as the app's own small JPEG copy of that one file; nothing
  // from the caller's query reaches the file handler.
  req.url = `/api/files/${encodedPath}?${new URLSearchParams({
    representation: "webSafe",
    height: String(grant.height),
    format: "jpeg",
  })}`;
  await filesEndpointRequestHandler(req, res, options);
};
