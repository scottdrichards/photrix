import type http from "node:http";

const DEFAULT_PROBE_SIZE_BYTES = 1_000_000;
const MIN_PROBE_SIZE_BYTES = 64 * 1024;
const MAX_PROBE_SIZE_BYTES = 20 * 1024 * 1024;
/** Anyone may hold a share link, so it gets enough for an estimate and no more. */
const MAX_SHARE_PROBE_SIZE_BYTES = 2 * 1024 * 1024;

const clampProbeSize = (requestedSize: string | null, maxSize: number): number => {
  const parsedSize = Number.parseInt(requestedSize ?? "", 10);
  if (!Number.isFinite(parsedSize)) {
    return DEFAULT_PROBE_SIZE_BYTES;
  }

  return Math.min(maxSize, Math.max(MIN_PROBE_SIZE_BYTES, parsedSize));
};

export const networkProbeRequestHandler = (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  { isShareLink }: { isShareLink: boolean },
) => {
  // A fixed base: the Host header is the caller's, and a malformed one throws.
  const { searchParams } = new URL(req.url, "http://localhost");
  const payloadSize = clampProbeSize(
    searchParams.get("bytes"),
    isShareLink ? MAX_SHARE_PROBE_SIZE_BYTES : MAX_PROBE_SIZE_BYTES,
  );
  const payload = Buffer.alloc(payloadSize, "a");

  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": payload.length,
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });
  res.end(payload);
};
