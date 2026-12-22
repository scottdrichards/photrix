import { config } from "../config/config.ts";

/*
 * The server's upload link is shared by everyone watching from outside the
 * local network: on a home connection it is the narrowest pipe in the whole
 * path, and two viewers who each measured a fast downlink can still fill it
 * together. This keeps a running tally of what each active stream is expected
 * to send, so a new viewer is only offered what fits in the rest
 * (PHOTRIX_UPLOAD_BUDGET_MBPS).
 *
 * A stream is one viewer watching one video: an HLS player counts at the
 * bitrate of the quality it is fetching, a direct play at the original's
 * average bitrate. It counts while it has a request open and for STREAM_TTL_MS
 * after its last one, which covers an HLS player sitting on a full buffer
 * between segment fetches.
 */

const STREAM_TTL_MS = 30_000;

type Stream = { mbps: number; lastSeen: number; open: number };

const streams = new Map<string, Stream>();

const isActive = (stream: Stream, now: number): boolean =>
  stream.open > 0 || now - stream.lastSeen < STREAM_TTL_MS;

const prune = (now: number): void => {
  for (const [key, stream] of streams) if (!isActive(stream, now)) streams.delete(key);
};

/** The key for one viewer watching one video. */
export const streamKey = (clientIp: string | null, subPath: string): string =>
  `${clientIp ?? "unknown"}|${subPath}`;

/**
 * Records that stream `key` is sending at `mbps`. Call on every request of the
 * stream; the latest rate wins, so an HLS player that switches quality is
 * counted at its new one. Returns the function to call when this request's
 * response ends.
 */
export const noteStream = (key: string, mbps: number): (() => void) => {
  const now = Date.now();
  const stream = streams.get(key) ?? { mbps, lastSeen: now, open: 0 };
  stream.mbps = mbps;
  stream.lastSeen = now;
  stream.open += 1;
  streams.set(key, stream);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    stream.open = Math.max(0, stream.open - 1);
    stream.lastSeen = Date.now();
  };
};

/** Mbps that streams other than `exceptKey` are expected to be sending now. */
export const committedUploadMbps = (exceptKey?: string): number => {
  const now = Date.now();
  prune(now);
  let total = 0;
  for (const [key, stream] of streams) if (key !== exceptKey) total += stream.mbps;
  return total;
};

/**
 * Mbps of the upload budget not spent by other streams, for a viewer about to
 * start `exceptKey`. Null when there is no budget (it is off, or the viewer is
 * on the local network and never touches the upload link).
 */
export const availableUploadMbps = (
  exceptKey: string,
  usesUplink: boolean,
): number | null => {
  const budget = config().hls.uploadBudgetMbps;
  if (budget <= 0 || !usesUplink) return null;
  return Math.max(0, budget - committedUploadMbps(exceptKey));
};

/** For tests: forget every stream. */
export const resetUploadBudget = (): void => streams.clear();
