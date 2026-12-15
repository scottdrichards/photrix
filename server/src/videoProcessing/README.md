# videoProcessing

Everything ffmpeg does to a video: probing it, single frames, on-demand HLS,
share exports and the frames the face pass looks at.

| File | What it owns |
| --- | --- |
| `getVideoMetadata.ts` | ffprobe with a timeout; `VideoSourceProfile` (rotation, codec, bit depth, HDR) |
| `parseIso6709.ts` | the location tag phones write (`+37.8199-122.4783+067.000/`) |
| `parseGpmf.ts`, `readGoProTelemetry.ts` | a GoPro clip's first good GPS fix and camera name, from its `gpmd` telemetry track |
| `gpuAcceleration.ts` | which hardware encoder/decoder to use (NVENC, VAAPI, AMF) and its ffmpeg args |
| `hlsService.ts` | `serveHls`: answers one HLS request (master, variant playlist or segment) as a typed result the handler maps to a response |
| `hlsEncodeQueue.ts` | claims an encode for a variant and queues it on the orchestrator's blocking queue |
| `hlsPlaylistRewrite.ts`, `hlsSegmentNames.ts` | points ffmpeg's playlists at the files API; `segment_NNN.ts` names |
| `hlsLayout.ts` | the bitrate ladder (360p to 2160p), the HLS cache layout and the master playlist |
| `encodePipeline.ts` | the decode, filter and encode pipeline for a GPU and source, and its fallback tiers (also used by the share export) |
| `generateMultibitrateHLS.ts` | one on-demand ffmpeg encode per HLS variant |
| `buildHlsPlaylist.ts`, `hlsOutputFrameRate.ts` | the synthetic VOD playlist and the output frame rate |
| `hlsSession.ts` | encode lifecycle: kill an idle encode, delete an idle tree, restart on a far seek, cap encodes running at once |
| `uploadBudget.ts` | the server's shared upload: what each viewer outside the local network is streaming, and what's left for a new one |
| `hlsSegmentWatcher.ts` | lets a segment request wait for the encoder to write it |
| `videoUtils.ts` | thumbnail and scrub-frame extracts (tonemapped for HDR) |
| `videoStoryboard.ts` | the scrub storyboard JPEG (layout in `@photrix/api-contract/video-storyboard`) |
| `exportShareVideo.ts` | the web-safe download offered by the share dialog |
| `extractAnalysisFrames.ts` | picks the few frames `videoFaceAnalysis/` runs faces on |

Served through `requestHandlers/files/videoRepresentations.ts` (`tryHLSStream`,
`tryVideoThumbnail`, …), which only parses the request and maps the result;
playback negotiation is `requestHandlers/video/`. The end to end flow is "Video
playback" in `/documentation/ARCHITECTURE.md`.

- HLS encodes are queued by `hlsEncodeQueue.ts` on the task orchestrator's
  **blocking** queue, so playback never waits behind background work. A GPU encode first reclaims
  VRAM from the background ML workers (`ensureGpuHeadroom`).
- At most `PHOTRIX_HLS_MAX_ENCODES` encodes run at once across every viewer
  (paused ones don't count). A new one takes the slot of an encode nobody is
  using any more, or waits for one to free, so the running ones stay faster
  than realtime instead of all falling behind together.
- Viewers outside the local network share `PHOTRIX_UPLOAD_BUDGET_MBPS`. Playback
  negotiation gives a new viewer the original only if it fits in what's left,
  and otherwise offers only the HLS qualities that fit (`maxHeight`).
- Every ffmpeg/ffprobe run has a timeout: a damaged file or a stalled read from
  a network share must not hold a conversion slot forever.
- HLS output is ephemeral and lives under `CACHE_DIR`; nothing here writes next
  to the originals.
