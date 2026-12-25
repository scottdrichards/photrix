import { describe, expect, it } from "@jest/globals";
import type { TaskOrchestrator } from "../taskOrchestrator/taskOrchestrator.ts";
import type { Task, TaskRunner } from "../taskOrchestrator/taskTypes.ts";
import { registerBackgroundTasks } from "./registerBackgroundTasks.ts";
import { createDeferred } from "../common/createDeferred.fixture.ts";

const createRunner = (promise: Promise<void>): TaskRunner => ({
  onComplete: () => promise,
});

describe("registerBackgroundTasks", () => {
  it("queues dependent background stages only after upstream completion", async () => {
    const queued: Array<{ queue: string; task: Task }> = [];
    const taskOrchestrator = {
      addTask: (task: Task, queue: string) => {
        queued.push({ task, queue });
      },
    } as TaskOrchestrator;

    const scan = createDeferred();
    const exif = createDeferred();
    const analysis = createDeferred();

    registerBackgroundTasks(taskOrchestrator, {
      fileSystemScan: {
        name: "File system scan",
        priority: "high",
        start: () => createRunner(scan.promise),
      },
      fileMetadata: {
        name: "File metadata processing",
        start: () => createRunner(Promise.resolve()),
      },
      fileHashes: {
        name: "File fingerprints",
        start: () => createRunner(Promise.resolve()),
      },
      exifMetadata: {
        name: "EXIF metadata processing",
        start: () => createRunner(exif.promise),
      },
      imageAnalysis: {
        name: "Image analysis (faces + CLIP)",
        start: () => createRunner(analysis.promise),
      },
      videoFaceAnalysis: {
        name: "Video faces",
        start: () => createRunner(Promise.resolve()),
      },
      faceAttributes: {
        name: "Face attributes (photo ready)",
        start: () => createRunner(Promise.resolve()),
      },
      faceClustering: {
        name: "Face clustering",
        start: () => createRunner(Promise.resolve()),
      },
      momentClustering: {
        name: "Moment clustering",
        start: () => createRunner(Promise.resolve()),
      },
      placeNames: {
        name: "Place names",
        start: () => createRunner(Promise.resolve()),
      },
      audioTranscription: {
        name: "Audio transcription (Whisper)",
        start: () => createRunner(Promise.resolve()),
      },
      audioEmbedding: {
        name: "Audio embedding (CLAP)",
        start: () => createRunner(Promise.resolve()),
      },
      thumbnailBackfill: {
        name: "Grid thumbnail backfill",
        start: () => createRunner(Promise.resolve()),
      },
    });

    expect(queued.map(({ task }) => task.name)).toEqual(["File system scan"]);

    const scanRunner = queued[0].task.start();
    scan.resolve();
    await scanRunner.onComplete();

    expect(queued.map(({ task }) => task.name)).toEqual([
      "File system scan",
      "File metadata processing",
      "EXIF metadata processing",
      "Image analysis (faces + CLIP)",
      "Grid thumbnail backfill",
    ]);

    const exifRunner = queued[2].task.start();
    exif.resolve();
    await exifRunner.onComplete();

    expect(queued.map(({ task }) => task.name)).toEqual([
      "File system scan",
      "File metadata processing",
      "EXIF metadata processing",
      "Image analysis (faces + CLIP)",
      "Grid thumbnail backfill",
      "Place names",
      "Audio transcription (Whisper)",
      "Audio embedding (CLAP)",
      "Video faces",
    ]);

    const analysisRunner = queued[3].task.start();
    analysis.resolve();
    await analysisRunner.onComplete();

    expect(queued.map(({ task }) => task.name)).toEqual([
      "File system scan",
      "File metadata processing",
      "EXIF metadata processing",
      "Image analysis (faces + CLIP)",
      "Grid thumbnail backfill",
      "Place names",
      "Audio transcription (Whisper)",
      "Audio embedding (CLAP)",
      "Video faces",
      "Face clustering",
      "Face attributes (photo ready)",
      "Moment clustering",
    ]);
  });

  it("re-queues drained pipeline stages when files change later", async () => {
    const queued: Array<{ queue: string; task: Task }> = [];
    const taskOrchestrator = {
      addTask: (task: Task, queue: string) => {
        queued.push({ task, queue });
      },
    } as TaskOrchestrator;

    // Every stage completes immediately so the initial pass fully drains.
    const immediate = (name: string): Task => ({
      name,
      start: () => createRunner(Promise.resolve()),
    });

    const { notifyFilesChanged } = registerBackgroundTasks(taskOrchestrator, {
      fileSystemScan: immediate("File system scan"),
      fileMetadata: immediate("File metadata processing"),
      fileHashes: immediate("File fingerprints"),
      exifMetadata: immediate("EXIF metadata processing"),
      imageAnalysis: immediate("Image analysis (faces + CLIP)"),
      videoFaceAnalysis: immediate("Video faces"),
      faceAttributes: immediate("Face attributes (photo ready)"),
      faceClustering: immediate("Face clustering"),
      momentClustering: immediate("Moment clustering"),
      placeNames: immediate("Place names"),
      audioTranscription: immediate("Audio transcription (Whisper)"),
      audioEmbedding: immediate("Audio embedding (CLAP)"),
      thumbnailBackfill: immediate("Grid thumbnail backfill"),
    });

    // Drive the initial run to completion by starting and awaiting each queued
    // task, which cascades the dependent stages.
    for (let i = 0; i < queued.length; i++) {
      await queued[i].task.start().onComplete();
    }

    const afterInitial = queued.length;
    expect(afterInitial).toBeGreaterThan(0);

    // A change arrives after everything drained: the entry stages re-queue.
    notifyFilesChanged();

    const requeued = queued.slice(afterInitial).map(({ task }) => task.name);
    expect(requeued).toEqual([
      "File metadata processing",
      "EXIF metadata processing",
      "Image analysis (faces + CLIP)",
      "Grid thumbnail backfill",
    ]);
  });

  it("fingerprints files once the info pass drains", async () => {
    const queued: Array<{ queue: string; task: Task }> = [];
    const taskOrchestrator = {
      addTask: (task: Task, queue: string) => {
        queued.push({ task, queue });
      },
    } as TaskOrchestrator;
    const immediate = (name: string): Task => ({
      name,
      start: () => createRunner(Promise.resolve()),
    });

    registerBackgroundTasks(taskOrchestrator, {
      fileSystemScan: immediate("File system scan"),
      fileMetadata: immediate("File metadata processing"),
      fileHashes: immediate("File fingerprints"),
      exifMetadata: immediate("EXIF metadata processing"),
      imageAnalysis: immediate("Image analysis (faces + CLIP)"),
      videoFaceAnalysis: immediate("Video faces"),
      faceAttributes: immediate("Face attributes (photo ready)"),
      faceClustering: immediate("Face clustering"),
      momentClustering: immediate("Moment clustering"),
      placeNames: immediate("Place names"),
      audioTranscription: immediate("Audio transcription (Whisper)"),
      audioEmbedding: immediate("Audio embedding (CLAP)"),
      thumbnailBackfill: immediate("Grid thumbnail backfill"),
    });

    const startNamed = (name: string) =>
      queued.find(({ task }) => task.name === name)!.task.start().onComplete();
    await startNamed("File system scan");
    expect(queued.map(({ task }) => task.name)).not.toContain("File fingerprints");

    await startNamed("File metadata processing");
    expect(queued.map(({ task }) => task.name)).toContain("File fingerprints");
  });

  it("clusters the faces a video pass found once it drains", async () => {
    const queued: Array<{ queue: string; task: Task }> = [];
    const taskOrchestrator = {
      addTask: (task: Task, queue: string) => {
        queued.push({ task, queue });
      },
    } as TaskOrchestrator;
    const immediate = (name: string): Task => ({
      name,
      start: () => createRunner(Promise.resolve()),
    });

    registerBackgroundTasks(taskOrchestrator, {
      fileSystemScan: immediate("File system scan"),
      fileMetadata: immediate("File metadata processing"),
      fileHashes: immediate("File fingerprints"),
      exifMetadata: immediate("EXIF metadata processing"),
      imageAnalysis: immediate("Image analysis (faces + CLIP)"),
      videoFaceAnalysis: immediate("Video faces"),
      faceAttributes: immediate("Face attributes (photo ready)"),
      faceClustering: immediate("Face clustering"),
      momentClustering: immediate("Moment clustering"),
      placeNames: immediate("Place names"),
      audioTranscription: immediate("Audio transcription (Whisper)"),
      audioEmbedding: immediate("Audio embedding (CLAP)"),
      thumbnailBackfill: immediate("Grid thumbnail backfill"),
    });

    const startNamed = (name: string) =>
      queued.find(({ task }) => task.name === name)!.task.start().onComplete();
    await startNamed("File system scan");
    await startNamed("EXIF metadata processing");
    expect(queued.map(({ task }) => task.name)).not.toContain("Face clustering");

    await startNamed("Video faces");
    expect(queued.map(({ task }) => task.name)).toContain("Face clustering");
  });

  it("does not re-queue a stage that is still running", async () => {
    const queued: Array<{ queue: string; task: Task }> = [];
    const taskOrchestrator = {
      addTask: (task: Task, queue: string) => {
        queued.push({ task, queue });
      },
    } as TaskOrchestrator;

    const fileMetadata = createDeferred();
    const immediate = (name: string): Task => ({
      name,
      start: () => createRunner(Promise.resolve()),
    });

    const { notifyFilesChanged } = registerBackgroundTasks(taskOrchestrator, {
      fileSystemScan: immediate("File system scan"),
      fileMetadata: {
        name: "File metadata processing",
        start: () => createRunner(fileMetadata.promise),
      },
      fileHashes: immediate("File fingerprints"),
      exifMetadata: immediate("EXIF metadata processing"),
      imageAnalysis: immediate("Image analysis (faces + CLIP)"),
      videoFaceAnalysis: immediate("Video faces"),
      faceAttributes: immediate("Face attributes (photo ready)"),
      faceClustering: immediate("Face clustering"),
      momentClustering: immediate("Moment clustering"),
      placeNames: immediate("Place names"),
      audioTranscription: immediate("Audio transcription (Whisper)"),
      audioEmbedding: immediate("Audio embedding (CLAP)"),
      thumbnailBackfill: immediate("Grid thumbnail backfill"),
    });

    // Complete the scan so the pipeline queues; start file-metadata but leave it
    // running (unresolved).
    await queued[0].task.start().onComplete();
    const fileMetaTask = queued.find(
      ({ task }) => task.name === "File metadata processing",
    )!.task;
    void fileMetaTask.start().onComplete();

    const before = queued.filter(
      ({ task }) => task.name === "File metadata processing",
    ).length;

    // A change while it is mid-run must not spawn a second concurrent instance.
    notifyFilesChanged();

    const after = queued.filter(
      ({ task }) => task.name === "File metadata processing",
    ).length;
    expect(after).toBe(before);
  });
});
