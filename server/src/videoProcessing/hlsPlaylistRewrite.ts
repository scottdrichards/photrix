/**
 * Rewrites the playlists ffmpeg writes so every entry points back at the
 * files API rather than at a path inside the cache directory.
 *
 * The auth token, when the request carried one, rides along on each rewritten
 * URL so native HLS players (Safari) and any client that can't add an
 * Authorization header can still authenticate the sub-requests.
 */

const tokenSuffix = (token: string | null): string =>
  token ? `&token=${encodeURIComponent(token)}` : "";

/** Prefix that a variant height is appended to, for the master playlist. */
export const variantUrlBase = (subPath: string, token: string | null): string =>
  `/api/files/${encodeURIComponent(subPath)}?representation=hls${tokenSuffix(token)}&variant=`;

/** Prefix that a segment file name is appended to, for a variant playlist. */
export const segmentUrlBase = (
  subPath: string,
  variant: string,
  token: string | null,
): string =>
  `/api/files/${encodeURIComponent(subPath)}?representation=hls&variant=${variant}${tokenSuffix(token)}&segment=`;

/**
 * Drops the rungs above `maxHeight` from a master playlist (each is an
 * `#EXT-X-STREAM-INF` line and the `<height>p/playlist.m3u8` line after it).
 * Always keeps the lowest rung, so a player is never left with nothing.
 */
export const limitMasterPlaylist = (
  content: string,
  maxHeight: number | null,
): string => {
  if (maxHeight === null) return content;
  const lines = content.split("\n");
  const heights = lines
    .map((line) => /^(\d+)p\/playlist\.m3u8$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
  const keepUpTo = Math.max(maxHeight, Math.min(...heights));
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const variant = /^(\d+)p\/playlist\.m3u8$/.exec(lines[i + 1] ?? "");
    if (
      lines[i].startsWith("#EXT-X-STREAM-INF") &&
      variant &&
      Number(variant[1]) > keepUpTo
    ) {
      i += 1;
      continue;
    }
    kept.push(lines[i]);
  }
  return kept.join("\n");
};

/** Points each `<height>p/playlist.m3u8` line of a master playlist at the API. */
export const rewriteMasterPlaylist = (content: string, baseUrl: string): string =>
  content.replace(
    /^(\d+)p\/playlist\.m3u8$/gm,
    (_, variantHeight: string) => `${baseUrl}${variantHeight}`,
  );

/** Points each `segment_NNN.ts` line of a variant playlist at the API. */
export const rewriteVariantPlaylist = (content: string, baseUrl: string): string =>
  content.replace(/^(segment_\d+\.ts)$/gm, (match) => `${baseUrl}${match}`);
