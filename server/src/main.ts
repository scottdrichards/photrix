import "./config/serverEnv.ts";
import { config } from "./config/config.ts";
import { exportToChildProcesses, childProcessEnv } from "./config/childEnv.ts";
import { initializeCacheDirectories } from "./common/cacheUtils.ts";
import { startCacheEviction } from "./common/cacheEviction.ts";
import { logger } from "./observability/logger.ts";

process.on("unhandledRejection", (reason) => {
  logger.error({ reason }, "Unhandled promise rejection");
});
process.on("uncaughtException", (error) => {
  logger.fatal({ err: error }, "Uncaught exception — shutting down");
  process.exit(1);
});
import { createServer } from "./createServer.ts";
import {
  analyzeFaceAttributes,
  analyzeImage,
  embedText,
  isFaceModelOnCpuFallback,
} from "./imageAnalysis/imageAnalysisWorker.ts";
import { processImageAnalysis } from "./imageAnalysis/processImageAnalysis.ts";
import { processFaceAttributes } from "./imageAnalysis/processFaceAttributes.ts";
import { processVideoFaceAnalysis } from "./videoFaceAnalysis/processVideoFaceAnalysis.ts";
import { extractAnalysisFrames } from "./videoProcessing/extractAnalysisFrames.ts";
import { fileSystemScanFolder } from "./pipeline/fileSystemScanFolder.ts";
import { fileSystemMonitorFolder } from "./pipeline/fileSystemMonitorFolder.ts";
import { startPeriodicRescan } from "./pipeline/fileSystemRescanRecent.ts";
import { processExifMetadata } from "./pipeline/processExifMetadata.ts";
import { processFileInfoMetadata } from "./pipeline/processFileInfo.ts";
import { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "./indexDatabase/openIndexSqlite.ts";
import { FeedbackStore } from "./feedback/feedbackStore.ts";
import { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import { startOnThisDay } from "./onThisDay/startOnThisDay.ts";
import { processFaceClustering } from "./pipeline/processFaceClustering.ts";
import { processPlaceNames } from "./pipeline/processPlaceNames.ts";
import { processFileHashes } from "./pipeline/processFileHashes.ts";
import { processMomentClustering } from "./pipeline/processMomentClustering.ts";
import { initAuthService } from "./auth/authService.ts";
import { initPasskeyService } from "./auth/passkeyService.ts";
import { measureOperation } from "./observability/requestTrace.ts";
import { startTelemetry, stopTelemetry } from "./observability/telemetry.ts";
import { startPerfMonitor } from "./observability/perfMonitor.ts";
import { startMemoryLog } from "./observability/memoryLog.ts";
import { createTaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import {
  resumeComputeWorkers,
  suspendComputeWorkers,
  releaseGpuReclaim,
  isGpuReclaimed,
  shutdownComputeWorkers,
} from "./taskOrchestrator/computeWorkers.ts";
import { reapOrphanedComputeWorkers } from "./taskOrchestrator/reapOrphanedWorkers.ts";
import { transcribeWithWhisper } from "./audioProcessing/whisperWorker.ts";
import { processAudioTranscription } from "./audioProcessing/processAudioTranscription.ts";
import { embedAudioWithClap, embedTextWithClap } from "./audioProcessing/clapWorker.ts";
import { processAudioEmbedding } from "./audioProcessing/processAudioEmbedding.ts";
import { detectAccelerators } from "./accel/detectAccelerators.ts";
import { registerBackgroundTasks } from "./backgroundTasks/registerBackgroundTasks.ts";
import { setPlaybackLifecycleHooks } from "./videoProcessing/hlsSession.ts";
import { resolveDetectedImageAnalysisEnv } from "./imageAnalysis/imageAnalysisRuntime.ts";
import { listPeopleFaces } from "./imageProcessing/faceCropBackfill.ts";
import { ensureImageConversionReady } from "./imageProcessing/convertImage.ts";
import { shutdownImageConversionWorkers } from "./imageProcessing/imageWorkerPool.ts";
import { startMcpServer } from "./mcp/mcpServer.ts";
import { renderPushImage } from "./requestHandlers/pushImageRequestHandler.ts";
import {
  processThumbnailBackfill,
  readThumbnailBackfillLimits,
} from "./imageProcessing/thumbnailBackfill.ts";
import { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";

const startServer = async () => {
  // Kill any ML workers left resident by a prior instance before we spawn our
  // own. Node doesn't reap its attached children on exit, so every restart
  // (graceful or hard-killed) otherwise leaks a full set of GPU-resident
  // workers; on a small card those orphans starve user video transcodes off
  // NVENC/NVDEC and into a buffering libx264 fallback. Must run before any of
  // our own workers spawn (below) so it can't kill them.
  await reapOrphanedComputeWorkers();

  startMemoryLog();
  await initializeCacheDirectories();
  startCacheEviction();

  // Serving photos is core, and the conversion path shells out to Python. Validate
  // the interpreter and its image dependencies up front so a broken setup fails
  // loudly at boot with an actionable message, rather than silently 422-ing every
  // image request once the app is already "up".
  try {
    await ensureImageConversionReady();
  } catch (err) {
    logger.fatal({ err }, "Image conversion unavailable — refusing to start");
    process.exit(1);
  }

  const { root: mediaRoot } = config().media;
  // serverEnv.ts has already refused to start without one.
  if (mediaRoot === undefined) throw new Error("MEDIA_ROOT is not set");
  // One connection, handed to each module that owns tables in it. init()
  // creates every module's tables, so it runs before any of them reads.
  const indexSqlite = await openIndexSqlite();
  const { sqlite } = indexSqlite;
  const database = new IndexDatabase(mediaRoot, indexSqlite);
  await database.init();
  const featureFlags = await FeatureFlagStore.load(sqlite, config().featureFlags);
  await initAuthService(sqlite);
  initPasskeyService(sqlite);

  const taskOrchestrator = createTaskOrchestrator({
    // Freeze the heavy ML worker processes (SIGSTOP) while a user request is in
    // flight so their in-flight native passes yield the CPU immediately, and
    // thaw them (SIGCONT) once the request window lapses. Restartable by design:
    // models stay loaded, so this is far cheaper than killing and respawning.
    computeThrottle: {
      suspend: suspendComputeWorkers,
      resume: resumeComputeWorkers,
      releaseReclaim: releaseGpuReclaim,
    },
    isGpuReclaimed,
    // Every image-analysis-typed task shares the one worker and its face model,
    // so a CPU fallback slows all of them.
    holdupHint: ({ type }) =>
      type === "imageAnalysis" && isFaceModelOnCpuFallback()
        ? { reason: "faces-on-cpu" }
        : undefined,
  });
  // An active HLS playback counts as user activity for its entire session
  // lifetime (until the idle reaper fires), not just per segment fetch. A
  // buffering player goes HTTP-quiet for seconds at a time; without this the
  // 2s activity cooldown lapses mid-playback, background ML workers respawn
  // and refill the VRAM that was reclaimed for the transcode, and the next
  // ABR variant switch loses NVENC to a libx264 fallback that can't sustain
  // realtime above ~360p.
  setPlaybackLifecycleHooks({
    onSessionStart: () => taskOrchestrator.beginUserRequest("HLS playback"),
  });

  // Bind the HTTP port now, before the GPU probes, model warmups, and background
  // ingestion wiring below. None of those are preconditions for serving the
  // library: accelerator detection only feeds background-ML scheduling, the warmups are
  // best-effort, and the ingestion tasks process *new* work. So anything that
  // blocks here is pure dead time during which the client gets connection-refused
  // (surfaced as a proxy 500) — and a cold `import torch` in the accelerator probe alone can
  // take several seconds. Everything after this line runs with the socket already
  // accepting requests, so existing photos load immediately and the rest warms in
  // behind it.
  const pushSubscriptions = new PushSubscriptionStore(sqlite);
  const server = createServer(database, mediaRoot, {
    featureFlags,
    feedback: new FeedbackStore(sqlite),
    pushSubscriptions,
    taskOrchestrator,
  });
  logger.info({ mediaRoot, port: config().server.port }, "Server started");

  const stopOnThisDay = startOnThisDay(
    database,
    pushSubscriptions,
    renderPushImage(mediaRoot),
  );

  // Start the MCP server in-process alongside the main app by default, so AI
  // agents wired to it don't depend on a second process (`npm run mcp`) being
  // started and kept alive separately — a past source of orphaned processes
  // across restarts. Set MCP_AUTOSTART=false to keep running it standalone
  // instead (e.g. deploying it on a different host, per its README). Best
  // effort: a failure here (e.g. MCP_PORT already bound by a standalone
  // instance) is logged, not fatal — it never blocks serving photos.
  let mcpServer: Awaited<ReturnType<typeof startMcpServer>> | undefined;
  if (config().mcp.autostart) {
    try {
      mcpServer = await startMcpServer();
    } catch (err) {
      logger.warn({ err }, "MCP server failed to start (continuing without it)");
    }
  }

  // One probe for every ML worker: which torch device runs a real op, and which
  // ONNX Runtime provider the face models get. See python/accel.py.
  const accelerators = await detectAccelerators();
  logger.info(
    {
      torchDevice: accelerators.torch.device,
      torchBackend: accelerators.torch.backend,
      torchVersion: accelerators.torch.version,
      torchRejected: accelerators.torch.rejected,
      torchError: accelerators.torch.error,
      faceProvider: accelerators.ort.provider,
      ortProviders: accelerators.ort.available,
      ortError: accelerators.ort.error,
    },
    "Accelerator detection complete",
  );
  const cudaAvailable = accelerators.torch.device === "cuda";
  // Emergency kill switch for the CLAP/Whisper worker class of bug (repeated
  // CUDA-init-failure/VRAM-exhaustion incidents, 2026-08-25/08-27): flipping
  // this skips spawning both audio workers entirely — no CLAP text warmup, no
  // audioTranscription/audioEmbedding background tasks — while still
  // satisfying `BackgroundTaskPlan`'s required keys (registerBackgroundTasks
  // gets a no-op runner for each instead of the real one). Meant to be
  // temporary on hardware with tight VRAM if this class of bug recurs, not a
  // permanent config knob.
  const audioDisabled = config().python.audioDisabled;
  if (audioDisabled) {
    logger.warn(
      "PHOTRIX_DISABLE_AUDIO=1: audio transcription and embedding are disabled for this run",
    );
  }
  // The ML workers read their device from the environment they are spawned with.
  exportToChildProcesses(
    resolveDetectedImageAnalysisEnv(childProcessEnv(), accelerators),
  );
  // Prime semantic search before the background backlog starts churning, so the
  // first query after a restart is fast instead of timing out. Three independent
  // cold costs are warmed:
  //   - the in-memory vector index loads every embedding from the database;
  //   - the CLIP text model loads lazily on first use (~seconds);
  //   - the CLAP audio model likewise — and a search awaits all enabled sources,
  //     so a cold CLAP that times out at 15s pins the whole response there even
  //     when the image results already resolved.
  // Bracketed as a user request so background ML work stays suspended while the
  // models load: cold, those loads otherwise lose the CPU to the analysis
  // backlog and take a minute-plus, during which early queries time out. Tasks
  // are added below *after* this begins, so none churn until warmup completes.
  // Best-effort: failures are logged, never block startup, and always release
  // the request bracket so background work resumes.
  const warmupLease = taskOrchestrator.beginUserRequest("startup search warmup");
  // Cached models load in ~35 s. A first run downloads them, which takes
  // minutes, and holding the lease that long leaves a new install showing an
  // empty library because the file-system scan is background work too. Hold
  // background work at most this long; the models keep loading either way.
  const warmupHoldTimer = setTimeout(() => {
    logger.warn(
      "Search models still loading after 60 s; starting background work alongside",
    );
    warmupLease.release();
  }, 60_000);
  warmupHoldTimer.unref();
  void Promise.allSettled([
    embedText("warmup").then(() => logger.info("CLIP text-embedding model warmed")),
    audioDisabled
      ? Promise.resolve()
      : embedTextWithClap("warmup").then(() =>
          logger.info("CLAP text-embedding model warmed"),
        ),
  ]).then(async (modelResults) => {
    const scanResult = await Promise.allSettled([database.vectorIndexLoaded]);
    clearTimeout(warmupHoldTimer);
    warmupLease.release();
    for (const r of [...modelResults, ...scanResult]) {
      if (r.status === "rejected") {
        logger.warn({ err: r.reason }, "Search warmup step failed (non-fatal)");
      }
    }
    logger.info("Semantic search warmup complete");
  });

  // On GPU the audio workers run on the GPU and barely touch CPU, so they don't
  // conflict with the CPU-bound image-analysis task and can run concurrently.
  // CUDA only: Whisper's faster-whisper backend has no other GPU path.
  const audioComputeResources = cudaAvailable ? { gpu: 0.5 } : { cpu: 0.5 };

  // When the background queue drains, the read connection goes quiet — the ideal
  // moment for a blocking WAL checkpoint to fully write back and truncate the WAL
  // (passive autocheckpoints get starved while background readers are busy). The
  // periodic timer in IndexDatabase covers the steady-state; this covers the gaps.
  taskOrchestrator.onQueueExhausted(() => {
    void database.maintenance.checkpointWal();
  });

  // Keep the index live: a watcher tracks creates, deletes, moves, and in-place
  // edits, re-queueing the processing pipeline so changes on disk are reflected
  // without a restart. Started before the scan, which waits for it: whatever
  // changes after the scan has looked is then reported by the watcher.
  const fileSystemMonitor = fileSystemMonitorFolder(database, {
    onChange: () => notifyFilesChanged(),
  });

  const thumbnailBackfillConfig = readThumbnailBackfillLimits();
  const { notifyFilesChanged } = registerBackgroundTasks(taskOrchestrator, {
    fileSystemScan: {
      name: "File system scan",
      start: () => fileSystemScanFolder(database, undefined, fileSystemMonitor.ready),
      type: "diskInfo",
      // Discovering files is foundational for everything else, so it keeps
      // running under load and only yields to in-flight user requests.
      priority: "high",
    },
    fileMetadata: {
      name: "File metadata processing",
      start: () => processFileInfoMetadata(database),
      type: "mediaMetadata",
    },
    fileHashes: {
      name: "File fingerprints (content hashes)",
      start: () => processFileHashes(database),
      // Reads every byte of the library once over the NAS; little CPU.
      resources: { disk: 0.5, cpu: 0.25 },
    },
    exifMetadata: {
      name: "EXIF metadata processing",
      start: () => processExifMetadata(database),
      type: "mediaMetadata",
    },
    imageAnalysis: {
      name: "Image analysis (faces + CLIP)",
      start: () => processImageAnalysis(database, analyzeImage),
      type: "imageAnalysis",
    },
    videoFaceAnalysis: {
      name: "Video faces",
      start: () =>
        processVideoFaceAnalysis(database, analyzeImage, extractAnalysisFrames),
      // Same shared Python worker as image analysis, plus a CPU ffmpeg decode,
      // so it books the same budget and the two never run at once.
      type: "imageAnalysis",
    },
    faceAttributes: {
      name: "Face attributes (photo ready)",
      start: () => processFaceAttributes(database, analyzeFaceAttributes),
      // Same shared Python worker and the same decode-bound profile as image
      // analysis, so it books the same resources rather than a second budget.
      type: "imageAnalysis",
    },
    faceClustering: {
      name: "Face clustering",
      start: () => processFaceClustering(database),
      resources: { cpu: 0.25 },
    },
    momentClustering: {
      name: "Moment clustering (burst/near-duplicate stacks)",
      start: () => processMomentClustering(database),
      // Each file also pays for a small sharp() decode + sharpness pass, not
      // just the in-memory embedding comparison faceClustering does.
      resources: { cpu: 0.5 },
    },
    placeNames: {
      name: "Place names (nearest city, state, country)",
      start: () => processPlaceNames(database),
      resources: { cpu: 0.25 },
    },
    audioTranscription: {
      name: "Audio transcription (Whisper)",
      // `BackgroundTaskPlan` requires this key present even when audio is
      // disabled (see PHOTRIX_DISABLE_AUDIO above) — swap in an immediately-
      // resolved no-op runner rather than trying to omit the key.
      start: audioDisabled
        ? () => ({ onComplete: () => Promise.resolve() })
        : () => processAudioTranscription(database, transcribeWithWhisper),
      type: "audioTranscription",
      resources: { ...audioComputeResources, memoryMB: 3500 },
    },
    audioEmbedding: {
      name: "Audio embedding (CLAP)",
      start: audioDisabled
        ? () => ({ onComplete: () => Promise.resolve() })
        : () => processAudioEmbedding(database, embedAudioWithClap),
      type: "audioEmbedding",
      resources: { ...audioComputeResources, memoryMB: 2000 },
    },
    thumbnailBackfill: {
      name: "Grid thumbnail backfill",
      start: () =>
        processThumbnailBackfill(database, {
          ...thumbnailBackfillConfig,
          isEnabled: () => featureFlags.isEnabled("thumbnailBackfill"),
          listPeopleFaces: () => listPeopleFaces(database),
        }),
      // One file at a time through the shared conversion pool: about one
      // decode's worth of CPU, so it fits beside image analysis. It also
      // stands aside on its own whenever the machine is busy.
      resources: { cpu: 0.25 },
    },
  });

  // Complements the watcher above: inotify never sees writes made directly to
  // the NAS over CIFS from another client, so a periodic scoped rescan (dir
  // mtimes only, not a full recursive file scan) catches what the watcher
  // misses. See fileSystemRescanRecent.ts.
  const stopPeriodicRescan = startPeriodicRescan(database, notifyFilesChanged);

  // Graceful shutdown: stop accepting new connections and let in-flight requests
  // drain, then exit. A hard timeout guards against connections that never close.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down");

    const forceExit = setTimeout(() => {
      logger.warn("Forced exit after shutdown timeout");
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    fileSystemMonitor.stop();
    stopPeriodicRescan();
    stopOnThisDay();
    // Free the GPU on the way out so the next instance isn't starved by our
    // orphaned, still-VRAM-resident workers.
    shutdownComputeWorkers();
    shutdownImageConversionWorkers();
    // In-process, so there's no separate PID to orphan — but close its
    // listener explicitly so a fast restart can rebind MCP_PORT immediately.
    mcpServer?.close();

    server.close((err) => {
      if (err) {
        logger.error({ err }, "Error while closing server");
        process.exit(1);
      }
      logger.info("Shutdown complete");
      // Flush buffered spans; exiting straight away drops the final requests' traces.
      void stopTelemetry().finally(() => process.exit(0));
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  // SIGHUP fires when the controlling terminal closes (window closed, SSH
  // dropped). node's default is to exit without our cleanup, orphaning the ML
  // workers' VRAM; route it through the same shutdown so they're killed too.
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  // A dead SQLite worker isn't replaced, so every DB call fails from then on.
  // Exit and let systemd (Restart=always) bring up a fresh process.
  sqlite.onFailure((err) => {
    logger.fatal({ err }, "SQLite worker died — restarting");
    shutdown("sqlite-worker-failure");
  });
};

await startTelemetry();
startPerfMonitor();

await measureOperation("bootstrap.startServer", startServer, {
  category: "other",
  detail: "server-bootstrap",
  logWithoutRequest: true,
});
