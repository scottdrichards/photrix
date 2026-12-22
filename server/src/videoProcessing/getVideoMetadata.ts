import { toError } from "../common/toError.ts";
import { attempt } from "../common/result.ts";
import { getLogger } from "../observability/logger.ts";
import { spawn } from "child_process";
import { parseIso6709 } from "./parseIso6709.ts";
import type { GpsFix } from "./parseGpmf.ts";
import { readGoProTelemetry } from "./readGoProTelemetry.ts";

const log = getLogger("getVideoMetadata");

// A probe reads headers and returns in well under a second; one that hangs (a
// damaged file, a stalled media-share read) would otherwise block whatever is
// awaiting it — an HLS start, the metadata pass — indefinitely.
const FFPROBE_SPAWN_OPTIONS = { timeout: 60_000, killSignal: "SIGKILL" } as const;

type FFProbeStream = {
  index?: number;
  codec_type?: string;
  /** e.g. "gpmd" for a GoPro telemetry track. */
  codec_tag_string?: string;
  width?: number;
  height?: number;
  codec_name?: string;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  /** e.g. "bt709" (SDR), "smpte2084" (HDR10/HDR10+ PQ), "arib-std-b67" (HLG). */
  color_transfer?: string;
  tags?: {
    rotate?: string;
  };
  side_data_list?: Array<{
    rotation?: number;
  }>;
};

// Container-level tags. MP4/QuickTime keys as ffprobe names them; which are
// present depends on the writer (iOS, Android, GoPro, a camera, an encoder).
type FFProbeFormatTags = Partial<
  Record<
    | "creation_time"
    | "com.apple.quicktime.creationdate"
    | "com.apple.quicktime.location.ISO6709"
    | "com.apple.quicktime.make"
    | "com.apple.quicktime.model"
    | "com.apple.quicktime.software"
    | "com.samsung.android.utc_offset"
    | "location"
    | "location-eng"
    | "make"
    | "model"
    | "software"
    | "firmware"
    | "encoder",
    string
  >
>;

type FFProbeOutput = {
  format?: {
    duration?: string;
    tags?: FFProbeFormatTags;
  };
  streams?: FFProbeStream[];
};

const extractRotationDegrees = (streams: FFProbeStream[]): number => {
  const videoStream = streams.find((s) => s.codec_type === "video");
  if (!videoStream) return 0;

  let raw: number | undefined;
  if (videoStream.tags?.rotate) {
    raw = Number(videoStream.tags.rotate);
  } else if (videoStream.side_data_list) {
    const sd = videoStream.side_data_list.find((d) => d.rotation !== undefined);
    if (sd?.rotation !== undefined) raw = sd.rotation;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return ((Math.round(raw) % 360) + 360) % 360;
};

/**
 * The properties of a source video that decide which transcode pipeline can be
 * used for it: how it must be rotated for display, whether the GPU can decode
 * its codec at all, and — critically for the VAAPI path — how many bits per
 * component its decoded surfaces carry. A 10-bit surface downloaded as if it
 * were 8-bit yields silent garbage rather than an error, so the pixel format
 * has to be known before the filter chain is built.
 */
export type VideoSourceProfile = {
  /** Clockwise rotation in degrees (0, 90, 180, 270) needed to display correctly. */
  rotation: number;
  /** ffmpeg codec name of the video stream ("h264", "hevc", …), or "" if unknown. */
  codec: string;
  /** ffmpeg pixel format of the video stream ("yuv420p", "yuv420p10le", …), or "". */
  pixelFormat: string;
  /** ffmpeg color_transfer of the video stream ("bt709", "smpte2084", …), or "". */
  colorTransfer: string;
  /**
   * Frame rate as an ffmpeg rational ("24000/1001"), or "" if unknown. The
   * average, not `r_frame_rate`: for variable-frame-rate phone video
   * r_frame_rate is a timebase-ish ceiling (often 120 or 600), not the rate.
   * Containers that record no average report "0/0"; then r_frame_rate is it.
   */
  frameRate: string;
  /** Coded (pre-rotation) dimensions of the video stream, when ffprobe reports them. */
  width?: number;
  height?: number;
};

/**
 * True for HDR10/HDR10+ (PQ, "smpte2084") and HLG ("arib-std-b67") sources.
 * Both encode brightness on a curve a plain SDR (bt709/gamma) pipeline
 * doesn't know how to interpret — treating the samples as if they were SDR
 * (which a bare `scale` filter does) produces a flat, washed-out image
 * rather than an error, so this has to be checked explicitly rather than
 * discovered from a visibly-broken output.
 */
export const isHdrColorTransfer = (colorTransfer: string): boolean =>
  colorTransfer === "smpte2084" || colorTransfer === "arib-std-b67";

/**
 * True when the source decodes to more than 8 bits per component ("yuv420p10le",
 * "p010le", …), which VAAPI represents as P010 surfaces rather than NV12. Depth
 * is spelled as a trailing bit count plus endianness in every such ffmpeg format
 * name; plain 8-bit names ("yuv420p", "nv12") carry no such suffix.
 */
export const isHighBitDepthPixelFormat = (pixelFormat: string): boolean =>
  /(10|12|16)(le|be)$/.test(pixelFormat);

/**
 * Probes rotation, codec and pixel format in a single ffprobe call. One probe
 * rather than one per property: every HLS variant start pays this latency
 * before ffmpeg can even be spawned.
 */
export const getVideoSourceProfile = (filePath: string): Promise<VideoSourceProfile> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_streams", filePath],
      FFPROBE_SPAWN_OPTIONS,
    );
    let stdout = "";
    proc.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe failed for ${filePath}`));
        return;
      }
      try {
        const data = JSON.parse(stdout) as FFProbeOutput;
        const streams = data.streams ?? [];
        const video = streams.find((s) => s.codec_type === "video");
        resolve({
          rotation: extractRotationDegrees(streams),
          codec: video?.codec_name ?? "",
          pixelFormat: video?.pix_fmt ?? "",
          colorTransfer: video?.color_transfer ?? "",
          frameRate:
            video?.avg_frame_rate && video.avg_frame_rate !== "0/0"
              ? video.avg_frame_rate
              : (video?.r_frame_rate ?? ""),
          width: video?.width,
          height: video?.height,
        });
      } catch (e) {
        reject(toError(e));
      }
    });
    proc.on("error", reject);
  });

// Playback asks the same questions about a file many times: every HLS encode
// spawn needs the source profile (the first variant, every seek restart, every
// quality switch), and every HLS request of a file the index hasn't reached yet
// needs its duration. Over a network share an ffprobe costs seconds, not
// milliseconds, so each answer is probed once per file and reused. Short-lived
// and small: it only has to span a playback. A failed probe is not kept.
const PROBE_CACHE_TTL_MS = 10 * 60_000;
const PROBE_CACHE_MAX = 64;

const memoizePerFile = <T>(probe: (filePath: string) => Promise<T>) => {
  const cache = new Map<string, { at: number; value: Promise<T> }>();
  return (filePath: string): Promise<T> => {
    const now = Date.now();
    const hit = cache.get(filePath);
    if (hit && now - hit.at < PROBE_CACHE_TTL_MS) return hit.value;
    const value = probe(filePath);
    cache.delete(filePath);
    cache.set(filePath, { at: now, value });
    while (cache.size > PROBE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    value.catch(() => {
      if (cache.get(filePath)?.value === value) cache.delete(filePath);
    });
    return value;
  };
};

/**
 * getVideoSourceProfile, memoized per file for a few minutes. Call it early
 * (e.g. on the master playlist request) to have the answer ready by the time
 * the first encode spawns.
 */
export const getCachedVideoSourceProfile = memoizePerFile((filePath: string) =>
  getVideoSourceProfile(filePath),
);

/** What a video's container (and, for GoPro, its telemetry) says, in the index's metadata field names. */
export type VideoMetadata = {
  dateTaken?: Date;
  /** Minutes east of UTC at capture, when the file says. */
  dateTakenOffset?: number;
  duration?: number;
  orientation?: number;
  dimensionWidth?: number;
  dimensionHeight?: number;
  videoCodec?: string;
  framerate?: number;
  audioCodec?: string;
  locationLatitude?: number;
  locationLongitude?: number;
  locationAltitude?: number;
  cameraMake?: string;
  cameraModel?: string;
  software?: string;
};

const probeFormatAndStreams = (filePath: string): Promise<FFProbeOutput> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
      FFPROBE_SPAWN_OPTIONS,
    );
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    proc.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe failed: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as FFProbeOutput);
      } catch (e) {
        reject(toError(e));
      }
    });
    proc.on("error", reject);
  });

const nonEmpty = (value: string | undefined) => value?.trim() || undefined;

/** "-0600" / "+05:30" / "Z" as minutes east of UTC. */
const parseUtcOffset = (value: string | undefined): number | undefined => {
  if (value === "Z") return 0;
  const m = value?.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return undefined;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return minutes > 14 * 60 ? undefined : (m[1] === "-" ? -1 : 1) * minutes;
};

// The MP4/QuickTime epoch (1904) and the Unix one stand in for "no date".
const isPlausibleCaptureDate = (date: Date) =>
  !Number.isNaN(date.getTime()) && date.getUTCFullYear() > 1970;

/**
 * A capture time as the index stores it: the local wall-clock time, written as
 * if it were UTC (what EXIF DateTimeOriginal gives for photos), plus the offset
 * when one is known. Sources, best first:
 *
 * - iOS `com.apple.quicktime.creationdate`: local time with its offset.
 * - `creation_time`. MP4 defines it as UTC, and phones write it that way; with
 *   Samsung's `utc_offset` it converts to local time. A value with no zone
 *   (AVI) is already wall-clock time. Otherwise it is kept as written, having
 *   nothing to convert it with: UTC from phones and HERO11+, the camera's
 *   local clock from GoPros up to HERO9 (measured against their GPS time).
 */
const captureDate = (
  tags: FFProbeFormatTags,
): Pick<VideoMetadata, "dateTaken" | "dateTakenOffset"> => {
  const apple = tags["com.apple.quicktime.creationdate"]?.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})$/,
  );
  const appleOffset = parseUtcOffset(apple?.[2]);
  if (apple && appleOffset !== undefined) {
    const dateTaken = new Date(`${apple[1]}Z`);
    if (isPlausibleCaptureDate(dateTaken))
      return { dateTaken, dateTakenOffset: appleOffset };
  }

  const raw = tags.creation_time;
  if (!raw) return {};
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(raw);
  const asWritten = new Date(hasZone ? raw : `${raw.replace(" ", "T")}Z`);
  if (!isPlausibleCaptureDate(asWritten)) return {};
  if (!hasZone) return { dateTaken: asWritten };
  const offset = parseUtcOffset(tags["com.samsung.android.utc_offset"]);
  return offset === undefined
    ? { dateTaken: asWritten }
    : {
        dateTaken: new Date(asWritten.getTime() + offset * 60_000),
        dateTakenOffset: offset,
      };
};

// GoPro firmware strings: "HD9.01.01.72.00" (HERO9), "H22.01.02.32.00" (HERO11).
const GOPRO_FIRMWARE = /^(HD\d|H\d{2})\./;

const frameRate = (stream: FFProbeStream): number | undefined => {
  for (const rational of [stream.avg_frame_rate, stream.r_frame_rate]) {
    const [num, den] = (rational ?? "").split("/").map(Number);
    const rate = den ? num / den : num;
    if (Number.isFinite(rate) && rate > 0 && rate <= 1000) return rate;
  }
  return undefined;
};

/** Converts one ffprobe `-show_format -show_streams` report into index metadata. */
export const videoMetadataFromProbe = (data: FFProbeOutput): VideoMetadata => {
  const tags = data.format?.tags ?? {};
  const streams = data.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");
  const isGoPro =
    GOPRO_FIRMWARE.test(tags.firmware ?? "") ||
    streams.some((s) => s.codec_tag_string === "gpmd");

  const metadata: VideoMetadata = { ...captureDate(tags) };

  const point = [
    tags["com.apple.quicktime.location.ISO6709"],
    tags.location,
    tags["location-eng"],
  ]
    .map(parseIso6709)
    .find((p) => p !== undefined);
  if (point) {
    metadata.locationLatitude = point.latitude;
    metadata.locationLongitude = point.longitude;
    if (point.altitude !== undefined) metadata.locationAltitude = point.altitude;
  }

  const make = nonEmpty(tags["com.apple.quicktime.make"]) ?? nonEmpty(tags.make);
  const model = nonEmpty(tags["com.apple.quicktime.model"]) ?? nonEmpty(tags.model);
  if (make ?? isGoPro) metadata.cameraMake = make ?? "GoPro";
  if (model) metadata.cameraModel = model;
  const software =
    nonEmpty(tags["com.apple.quicktime.software"]) ??
    nonEmpty(tags.software) ??
    nonEmpty(tags.firmware) ??
    nonEmpty(tags.encoder);
  if (software) metadata.software = software;

  if (data.format?.duration) {
    metadata.duration = parseFloat(data.format.duration);
  }

  if (videoStream) {
    let width = videoStream.width;
    let height = videoStream.height;
    const rotate = extractRotationDegrees(streams);
    if (rotate === 90) metadata.orientation = 6;
    else if (rotate === 180) metadata.orientation = 3;
    else if (rotate === 270) metadata.orientation = 8;
    // FFmpeg auto-rotates output, so stored dimensions should reflect display dimensions
    if (rotate === 90 || rotate === 270) {
      [width, height] = [height, width];
    }
    metadata.dimensionWidth = width;
    metadata.dimensionHeight = height;
    metadata.videoCodec = videoStream.codec_name;
    const rate = frameRate(videoStream);
    if (rate !== undefined) metadata.framerate = rate;
  }

  if (audioStream) {
    metadata.audioCodec = audioStream.codec_name;
  }

  return metadata;
};

export const getVideoMetadata = async (filePath: string): Promise<VideoMetadata> =>
  videoMetadataFromProbe(await probeFormatAndStreams(filePath));

// Real UTC offsets are whole or half hours, bar a few quarter-hour zones.
const QUARTER_HOUR_ZONES = new Set([345, 525, 765, -345, -525, -765]);
// A camera clock this far from a real offset was simply set wrong.
const MAX_CLOCK_ERROR_MS = 2 * 60_000;

/**
 * The camera's UTC offset: the difference between a GoPro clip's start on its
 * own clock and in GPS time. Undefined when that difference isn't within two
 * minutes of a real-world offset, i.e. the camera's clock was wrong.
 */
const goProUtcOffset = (wallClockStart: Date, fix: GpsFix): number | undefined => {
  if (!fix.utc) return undefined;
  const differenceMs =
    wallClockStart.getTime() - (fix.utc.getTime() - fix.secondsIntoRecording * 1000);
  const offset = Math.round(differenceMs / 900_000) * 15;
  const isRealZone = offset % 30 === 0 || QUARTER_HOUR_ZONES.has(offset);
  return isRealZone &&
    Math.abs(offset) <= 14 * 60 &&
    Math.abs(differenceMs - offset * 60_000) <= MAX_CLOCK_ERROR_MS
    ? offset
    : undefined;
};

/**
 * getVideoMetadata plus what only a GoPro's telemetry track holds: the first
 * good GPS fix, the camera's model name, and from the two the UTC offset of
 * its clock. Meant for the indexing pass, not playback: the telemetry read
 * costs a second ffmpeg run on GoPro clips.
 */
export const getVideoCaptureMetadata = async (
  filePath: string,
): Promise<VideoMetadata> => {
  const data = await probeFormatAndStreams(filePath);
  const metadata = videoMetadataFromProbe(data);
  const gpmd = data.streams?.find((s) => s.codec_tag_string === "gpmd");
  if (gpmd?.index === undefined) return metadata;

  const telemetry = await attempt(readGoProTelemetry(filePath, gpmd.index));
  if (!telemetry.ok) {
    log.warn({ err: telemetry.error, path: filePath }, "GoPro telemetry unreadable");
    return metadata;
  }
  const { deviceName, fix } = telemetry.value;
  if (deviceName) metadata.cameraModel ??= deviceName;
  if (fix && metadata.locationLatitude === undefined) {
    metadata.locationLatitude = fix.latitude;
    metadata.locationLongitude = fix.longitude;
    if (fix.altitude !== undefined) metadata.locationAltitude = fix.altitude;
  }
  // Only HERO5-HERO9 ("HD" firmware) were measured to write their local clock
  // into creation_time; HERO11 writes UTC there, which would read as offset 0.
  const localClock = /^HD\d\./.test(data.format?.tags?.firmware ?? "");
  const offset =
    fix && localClock && metadata.dateTaken
      ? goProUtcOffset(metadata.dateTaken, fix)
      : undefined;
  if (offset !== undefined) metadata.dateTakenOffset ??= offset;
  return metadata;
};

/**
 * A video's duration in seconds from ffprobe, memoized per file for a few
 * minutes, or null when the container doesn't say. For the HLS path's
 * fallback when the index hasn't recorded the duration yet.
 */
export const getCachedVideoDuration = memoizePerFile(async (filePath: string) => {
  const { duration } = await getVideoMetadata(filePath);
  return typeof duration === "number" && Number.isFinite(duration) ? duration : null;
});
