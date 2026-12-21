import { access, mkdir, stat, writeFile } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { getMirroredHLSDirectory } from "../common/cacheUtils.ts";

/*
 * The adaptive-bitrate ladder and where its files live: which variants a
 * source gets, the HLS cache directory layout, and the master playlist that
 * advertises them. No encoding happens here (see generateMultibitrateHLS.ts).
 */

export type Variant = {
  height: number;
  bitrate: number;
  maxrate: string;
  bufsize: string;
  audioBitrate: string;
};

/**
 * HLS quality variants: 360p fast-start, 720p standard, 1080p quality, each at the
 * source's own frame rate up to 30fps (see hlsOutputFrameRate).
 *
 * All three are advertised in the master playlist and the player adapts between them
 * mid-stream (real ABR) from its own measured throughput. Each is encoded lazily and
 * only while actually being fetched: a single ffmpeg encode of one variant runs well
 * above real time, and an idle variant's encode is reaped within seconds of an ABR
 * switch, so at most ~1 (briefly 2, across a switch) run concurrently rather than all
 * three. A 4K source also gets {@link UHD_VARIANT}.
 */
const HLS_VARIANTS: readonly Variant[] = [
  { height: 360, bitrate: 800_000, maxrate: "1M", bufsize: "1.5M", audioBitrate: "96k" },
  { height: 720, bitrate: 2_500_000, maxrate: "4M", bufsize: "4M", audioBitrate: "128k" },
  {
    height: 1080,
    bitrate: 5_000_000,
    maxrate: "8M",
    bufsize: "8M",
    audioBitrate: "128k",
  },
] as const;

/**
 * 2160p (4K), feedback #165. Offered only when the source is at least that
 * size (both sides at least 2160 px), so nothing is ever upscaled.
 *
 * It is the one rung the encoder barely keeps up with. Measured on the dev
 * host's i7-10610U iGPU with the whole chain on the GPU, from 20 s of each
 * source: 4K30 8-bit 1.22x realtime, 4K60 1.08x, 4K30 10-bit 1.27x (1080p from
 * the same sources: 2.2-2.6x). That is enough for one viewer, not several, so
 * the client never climbs to it by itself: it is a choice in the quality
 * menu (see the client's hlsAbrGuard).
 */
const UHD_VARIANT: Variant = {
  height: 2160,
  bitrate: 16_000_000,
  maxrate: "24M",
  bufsize: "24M",
  audioBitrate: "160k",
};

/** Smallest side, in pixels, a source needs for {@link UHD_VARIANT}. */
const UHD_MIN_SHORT_SIDE = 2160;

/** Source dimensions as indexed; either may be unknown. */
type SourceSize = { width?: number | null; height?: number | null };

/** True when the source is big enough for the 4K rung. Unknown size counts as no. */
const isUhdSource = ({ width, height }: SourceSize): boolean =>
  typeof width === "number" &&
  typeof height === "number" &&
  Math.min(width, height) >= UHD_MIN_SHORT_SIDE;

/** The variants a source of this size is offered, lowest first. */
const variantsForSource = (size: SourceSize): readonly Variant[] =>
  isUhdSource(size) ? [...HLS_VARIANTS, UHD_VARIANT] : HLS_VARIANTS;

const VARIANT_BY_HEIGHT = new Map(
  [...HLS_VARIANTS, UHD_VARIANT].map((v) => [v.height, v]),
);

/** Every rung a source may be offered, lowest first. */
export const hlsLadder = (): readonly Variant[] => [...HLS_VARIANTS, UHD_VARIANT];

/** Fallback height for a request that names an unsupported one. */
const DEFAULT_HLS_HEIGHT = 720;

/** The rung for `height`, or the default rung for a height the ladder lacks. */
export const variantForHeight = (height: number): Variant | undefined =>
  VARIANT_BY_HEIGHT.get(height) ?? VARIANT_BY_HEIGHT.get(DEFAULT_HLS_HEIGHT);

/**
 * Clamps an arbitrary requested height to a variant this source is offered,
 * defaulting when unknown. 2160 for a smaller source is the 1080p rung.
 */
export const clampToSupportedHeight = (height: number, size: SourceSize): number => {
  if (height === UHD_VARIANT.height && !isUhdSource(size)) return 1080;
  return VARIANT_BY_HEIGHT.has(height) ? height : DEFAULT_HLS_HEIGHT;
};

/**
 * Returns the base directory for HLS output.
 */
export const getMultibitrateHLSDirectory = (filePath: string): string =>
  getMirroredHLSDirectory(filePath, "abr");

/**
 * Returns the path to the master playlist.
 */
export const getMasterPlaylistPath = (hlsDir: string): string =>
  join(hlsDir, "master.m3u8");

/**
 * Returns the path to a variant's playlist.
 */
export const getVariantPlaylistPath = (hlsDir: string, height: number): string =>
  join(hlsDir, `${height}p`, "playlist.m3u8");

/**
 * Returns the path to a variant's segment, always a file directly inside the
 * variant's directory. Throws on a name that would be anything else.
 */
export const getVariantSegmentPath = (
  hlsDir: string,
  height: number,
  segmentName: string,
): string => {
  const variantDir = resolve(hlsDir, `${height}p`);
  const segmentPath = resolve(variantDir, segmentName);
  if (dirname(segmentPath) !== variantDir || basename(segmentPath) !== segmentName) {
    throw new Error("Invalid HLS segment name");
  }
  return segmentPath;
};

/**
 * True once master.m3u8 has been written (structure initialized, encoding may still be in progress).
 */
export const multibitrateHLSInitialized = async (hlsDir: string): Promise<boolean> =>
  access(getMasterPlaylistPath(hlsDir)).then(
    () => true,
    () => false,
  );

/**
 * Get HLS info for a video file.
 */
export const getMultibitrateHLSInfo = async (
  filePath: string,
): Promise<{
  hlsDir: string;
  masterPlaylistPath: string;
  /** Structure is initialized (master.m3u8 exists); encoding may still be in progress. */
  initialized: boolean;
}> => {
  await stat(filePath);
  const hlsDir = getMultibitrateHLSDirectory(filePath);
  const masterPlaylistPath = getMasterPlaylistPath(hlsDir);
  const initialized = await multibitrateHLSInitialized(hlsDir);
  return { hlsDir, masterPlaylistPath, initialized };
};

/** Approximate 16:9 resolutions for each supported variant height. */
const VARIANT_RESOLUTIONS: Record<number, string> = {
  360: "640x360",
  720: "1280x720",
  1080: "1920x1080",
  2160: "3840x2160",
};

const resolutionFor = (variant: Variant): string =>
  VARIANT_RESOLUTIONS[variant.height] ??
  `${Math.round((variant.height * 16) / 9)}x${variant.height}`;

/**
 * Creates the master playlist advertising every variant, ordered lowest→highest
 * bitrate. Written immediately (before ffmpeg starts) so the player can begin
 * requesting a variant playlist and segments right away.
 *
 * All variants are advertised so the client's HLS player can adapt between them
 * mid-stream (real ABR): it starts on the lowest and climbs as its *measured*
 * throughput allows, then drops again if the link degrades. Each variant is only
 * actually encoded once the player fetches its segments (lazy, see the request
 * handler), and an idle variant's encode is reaped, so advertising all three does
 * not mean encoding all three at once.
 */
const createMasterPlaylist = async (
  hlsDir: string,
  variants: readonly Variant[],
): Promise<void> => {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (const variant of variants) {
    lines.push(
      "",
      `#EXT-X-STREAM-INF:BANDWIDTH=${variant.bitrate},RESOLUTION=${resolutionFor(variant)}`,
      `${variant.height}p/playlist.m3u8`,
    );
  }
  await writeFile(getMasterPlaylistPath(hlsDir), lines.join("\n"), "utf-8");
};

/**
 * Creates the HLS directory structure and multi-variant master playlist without
 * running FFmpeg. Call this first to return the master to the client immediately;
 * then encoding for whichever variant the player requests is started lazily.
 *
 * Idempotent — safe to call multiple times.
 */
export const prepareMultibitrateHLSStructure = async (
  filePath: string,
  sourceSize: SourceSize,
): Promise<void> => {
  await stat(filePath);
  const hlsDir = getMultibitrateHLSDirectory(filePath);
  const variants = variantsForSource(sourceSize);

  await Promise.all(
    variants.map((v) => mkdir(join(hlsDir, `${v.height}p`), { recursive: true })),
  );

  const masterExists = await access(getMasterPlaylistPath(hlsDir)).then(
    () => true,
    () => false,
  );
  if (!masterExists) {
    await createMasterPlaylist(hlsDir, variants);
  }
};
