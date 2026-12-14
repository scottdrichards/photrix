import type { GpuAcceleration } from "./gpuAcceleration.ts";
import { hlsOutputFrameRate } from "./hlsOutputFrameRate.ts";
import {
  isHighBitDepthPixelFormat,
  type VideoSourceProfile,
} from "./getVideoMetadata.ts";

/**
 * Applies `rotation` (clockwise degrees, as reported by getVideoSourceProfile)
 * to already-scaled system-memory frames.
 *
 * Rotation is applied *after* the scale deliberately: rotating commutes with
 * scaling, and doing it second means the flip/transpose walks a 1280x720 frame
 * instead of a 3840x2160 one. Measured on a 4K 10-bit source: 0.26x realtime
 * rotating first vs 0.52x rotating last. For a 90/270 turn the scale target is
 * given as a *width* (`scale=720:-2`) so that the post-transpose height is the
 * variant height.
 *
 * The mapping is the inverse of ffmpeg's own auto-rotate: getVideoSourceProfile
 * normalizes the display matrix without ffmpeg's sign flip, so a phone-portrait
 * clip (display matrix -90) arrives here as 270 and needs transpose=clock.
 */
const rotationFilters = (rotation: number): string => {
  if (rotation === 90) return ",transpose=cclock";
  // Through planar yuv420p first: ffmpeg's hflip on semi-planar NV12 (what a
  // VAAPI download hands back) wipes the chroma and the clip comes out green.
  // Measured on a 180° clip: U-plane mean 57.6 against 126.4 in the source,
  // 3.6 dB PSNR; via yuv420p 45.6 dB. transpose is unaffected.
  if (rotation === 180) return ",format=yuv420p,hflip,vflip";
  if (rotation === 270) return ",transpose=clock";
  return "";
};

/** Scale filter for a variant, expressed pre-rotation (see rotationFilters). */
const scaleFilter = (height: number, rotation: number): string =>
  rotation === 90 || rotation === 270 ? `scale=${height}:-2` : `scale=-2:${height}`;

/**
 * Builds the Intel filter chain for a driver that can scale on the GPU: the
 * frames never leave the device at all — decode, fps drop, scale and rotate all
 * happen there and `h264_vaapi` encodes the surface in place. Measured on an
 * i7-10610U iGPU at 720p: 3.1x realtime from a 4K60 8-bit source and 2.0x from 4K 10-bit,
 * against 1.8x / 0.7x for the same sources when the frames have to come back to
 * system memory to be scaled.
 *
 * Rotation is explicit here for the same reason as in the transfer chain, but
 * for a sharper failure mode: ffmpeg's auto-rotate silently does *nothing* to
 * VAAPI-resident frames (verified — a portrait clip comes out landscape, no
 * warning), so `-noautorotate` plus transpose_vaapi is the only correct shape.
 */
const buildIntelVppFilters = (height: number, rotation: number, fps: string): string => {
  const turned = rotation === 90 || rotation === 270;
  const scale = turned
    ? `scale_vaapi=${height}:-2:format=nv12`
    : `scale_vaapi=-2:${height}:format=nv12`;
  const rotate =
    rotation === 90
      ? ",transpose_vaapi=cclock"
      : rotation === 180
        ? ",transpose_vaapi=reversal"
        : rotation === 270
          ? ",transpose_vaapi=clock"
          : "";
  // No hwupload tail here (gpu.vfExtra): the frames are already VAAPI surfaces.
  return `fps=${fps},${scale}${rotate}`;
};

/**
 * Builds the Intel filter chain that takes GPU-resident decoded frames down to
 * an encodable NV12 surface at the variant's size.
 *
 * The order is load-bearing:
 *  - `fps` runs first, while frames are still on the GPU, so half of a 60fps
 *    source's frames are dropped before anything is copied.
 *  - the copy back to system memory must name the *surface's own* format.
 *    Downloading a P010 (10-bit) surface as NV12 does not error — it produces
 *    silent green/purple garbage — so high-bit-depth sources must say p010le
 *    and convert to 8-bit afterwards, on the CPU, as part of the scale.
 *  - 8-bit sources use `hwmap` instead of `hwdownload`: on an iGPU the frame
 *    already lives in memory the CPU can address, so mapping it read-only skips
 *    the copy entirely (1.24x → 1.77x realtime on a 4K60 source). P010 surfaces
 *    can't be mapped this way (the encoder's hwupload then fails to write the
 *    surface), so they keep the copy.
 */
const buildIntelGpuFrameFilters = (
  height: number,
  rotation: number,
  fps: string,
  highBitDepth: boolean,
  vfExtra: string,
): string => {
  const [transfer, transferFormat] = highBitDepth
    ? ["hwdownload", "p010le"]
    : ["hwmap=mode=read+direct", "nv12"];
  const chain = [
    `fps=${fps}`,
    transfer,
    `format=${transferFormat}`,
    scaleFilter(height, rotation),
    "format=nv12",
  ].join(",");
  // vfExtra is ",format=nv12,hwupload" — the push back onto the VAAPI surface.
  return `${chain}${rotationFilters(rotation)}${vfExtra}`;
};

/** Which pipeline an encode attempt uses; retried left to right as each fails. */
export type EncodeTier = "gpu-frames" | "system-frames" | "software";

/**
 * The decode → filter → encode pipeline for one output height, chosen from the
 * GPU that is present, the source's codec/rotation/bit depth, and the retry
 * tier. Shared by HLS playback and the MP4 share export so both get the same
 * GPU paths and the same fallbacks; only the muxer arguments differ.
 */
type EncodePipeline = {
  hwaccelArgs: string[];
  vf: string;
  videoCodec: string;
  encoderArgs: readonly string[];
  useCudaPipeline: boolean;
  useNvidia: boolean;
  useIntel: boolean;
  useIntelGpuFrames: boolean;
  /** Human-readable encoder name for logs. */
  encoderLabel: string;
};

export const selectEncodePipeline = (
  height: number,
  gpu: GpuAcceleration | null,
  source: VideoSourceProfile,
  tier: EncodeTier = "gpu-frames",
  /** Encoder quality on the vendor's CQ/QP/CRF scale; lower is better. HLS uses 28. */
  quality = 28,
): EncodePipeline => {
  const rotation = source.rotation;
  const fps = hlsOutputFrameRate(source.frameRate);
  // Encode pipelines, in order of preference:
  //
  // 1. FULL CUDA (NVIDIA, landscape): decode→CUDA frames→scale_cuda→h264_nvenc.
  //    No CPU roundtrip at all. ~7× realtime for 4K. Requires rotation=0 because
  //    ffmpeg's auto-rotate (transpose) can't run on GPU-resident frames when
  //    -hwaccel_output_format cuda keeps them there.
  //
  // 2. NVDEC+NVENC (NVIDIA, rotated/portrait): -hwaccel cuda WITHOUT
  //    -hwaccel_output_format cuda. NVDEC decodes on GPU then transfers frames to
  //    CPU memory. ffmpeg's auto-rotate runs on those CPU frames. h264_nvenc
  //    re-uploads and encodes on GPU. ~4-6× realtime vs ~0.3× for pure CPU on
  //    4K HEVC — critical for phone portrait videos to avoid buffer starvation.
  //
  // 3. Intel Quick Sync, GPU frames (VAAPI, an iGPU-only host): VAAPI
  //    decode with frames left on the device and `fps` dropped there. If the
  //    driver has VPP, scale and rotation run on the GPU too and nothing ever
  //    reaches system memory (buildIntelVppFilters); if it doesn't, the frames
  //    are mapped or copied out for a CPU scale and pushed back with
  //    `hwupload` (buildIntelGpuFrameFilters). Needs a codec the iGPU can
  //    decode and explicit rotation handling either way. No dedicated VRAM,
  //    so no ensureGpuHeadroom reclaim.
  //
  // 4. Intel Quick Sync, system frames: as above but ffmpeg copies every
  //    decoded frame back itself and auto-rotates. Slower (a full-resolution
  //    copy per source frame), but tolerant of any codec — the retry tier.
  //
  // 5. CPU (no GPU or GPU-only-decode failed): libx264, all filters on CPU.
  //
  // All paths force 8-bit 4:2:0 output. Sources are frequently 10-bit HEVC
  // (HDR/HLG — default for iPhone and much GoPro footage). h264_nvenc/h264_vaapi
  // reject 10-bit outright, and browsers can't play 10-bit H.264 anyway. The GPU
  // paths convert on-chip; the CPU path uses format=yuv420p.
  const useNvidia = gpu?.vendor === "nvidia";
  const useCudaPipeline = useNvidia && rotation === 0;
  const useIntel = gpu?.vendor === "intel";
  const useIntelGpuFrames =
    useIntel &&
    tier === "gpu-frames" &&
    gpu.hardwareDecodableCodecs.includes(source.codec);

  let hwaccelArgs: string[];
  let vf: string;
  let videoCodec: string;
  let encoderArgs: readonly string[];

  if (useCudaPipeline) {
    // Full CUDA: frames never leave the GPU.
    hwaccelArgs = [...(gpu?.hwaccelArgs ?? []), "-hwaccel_output_format", "cuda"];
    vf = `scale_cuda=-2:${height}:format=yuv420p`;
    videoCodec = gpu?.h264Codec ?? "libx264";
    encoderArgs = gpu?.vbrArgs(quality) ?? [
      "-preset",
      "veryfast",
      "-crf",
      String(quality),
    ];
  } else if (useNvidia) {
    // NVDEC + CPU filters + NVENC: GPU decode, CPU auto-rotate, GPU encode.
    hwaccelArgs = [...(gpu?.hwaccelArgs ?? [])]; // -hwaccel cuda, no output format
    vf = `fps=${fps},scale=-2:${height},format=yuv420p`;
    videoCodec = gpu?.h264Codec ?? "libx264";
    encoderArgs = gpu?.vbrArgs(quality) ?? [
      "-preset",
      "veryfast",
      "-crf",
      String(quality),
    ];
  } else if (useIntelGpuFrames) {
    // VAAPI decode with frames left on the iGPU. With VPP the whole chain
    // runs there; without it, frames are mapped/copied out for a CPU scale
    // and pushed back for the encode.
    hwaccelArgs = [...gpu.hwaccelArgs, ...gpu.gpuFrameArgs];
    vf = gpu.supportsVideoProc
      ? buildIntelVppFilters(height, rotation, fps)
      : buildIntelGpuFrameFilters(
          height,
          rotation,
          fps,
          isHighBitDepthPixelFormat(source.pixelFormat),
          gpu.vfExtra,
        );
    videoCodec = gpu.h264Codec;
    encoderArgs = gpu.vbrArgs(quality);
  } else if (useIntel) {
    // VAAPI decode → system memory → CPU scale/rotate → hwupload → VAAPI
    // encode. See INTEL.hwaccelArgs for why scaling can't move onto this iGPU.
    // Rotation is explicit rather than ffmpeg's auto-rotate, which for a 180°
    // clip flips the downloaded NV12 frames directly (see rotationFilters).
    hwaccelArgs = [...(gpu?.hwaccelArgs ?? []), "-noautorotate"];
    vf = `fps=${fps},${scaleFilter(height, rotation)}${rotationFilters(rotation)}${gpu?.vfExtra ?? ""}`;
    videoCodec = gpu?.h264Codec ?? "libx264";
    encoderArgs = gpu?.vbrArgs(quality) ?? [
      "-preset",
      "veryfast",
      "-crf",
      String(quality),
    ];
  } else {
    // Pure CPU.
    hwaccelArgs = [];
    vf = `fps=${fps},scale=-2:${height},format=yuv420p`;
    videoCodec = "libx264";
    encoderArgs = ["-preset", "veryfast", "-crf", String(quality)];
  }

  const encoderLabel = useCudaPipeline
    ? `${gpu?.label ?? "NVIDIA"} (full CUDA)`
    : useNvidia
      ? `${gpu?.label ?? "NVIDIA"} (NVDEC+NVENC)`
      : useIntelGpuFrames
        ? `${gpu?.label ?? "Intel Quick Sync"} (${gpu?.supportsVideoProc ? "full VAAPI" : "GPU frames+CPU scale"})`
        : useIntel
          ? `${gpu?.label ?? "Intel Quick Sync"} (system frames+VAAPI)`
          : "software (libx264)";

  return {
    hwaccelArgs,
    vf,
    videoCodec,
    encoderArgs,
    useCudaPipeline,
    useNvidia,
    useIntel,
    useIntelGpuFrames: Boolean(useIntelGpuFrames),
    encoderLabel,
  };
};

/** The tier to retry on after a hardware failure of `pipeline`. */
export const nextEncodeTier = (pipeline: EncodePipeline): EncodeTier =>
  pipeline.useIntelGpuFrames ? "system-frames" : "software";
