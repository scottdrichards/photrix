import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import { gps5Payload } from "./gpmf.fixture.ts";

const createFakeSpawnProcess = () => {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  return proc;
};

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
});

describe("getVideoMetadata", () => {
  it("parses ffprobe JSON output into metadata", async () => {
    const fakeProcess = createFakeSpawnProcess();

    const spawnMock = jest.fn(() => {
      queueMicrotask(() => {
        fakeProcess.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              format: {
                duration: "12.5",
                tags: { creation_time: "2024-03-10T12:34:56.000Z" },
              },
              streams: [
                {
                  codec_type: "video",
                  width: 1920,
                  height: 1080,
                  codec_name: "h264",
                  r_frame_rate: "30000/1001",
                  tags: { rotate: "90" },
                },
                {
                  codec_type: "audio",
                  codec_name: "aac",
                },
              ],
            }),
          ),
        );
        fakeProcess.emit("close", 0);
      });
      return fakeProcess;
    });

    jest.unstable_mockModule("child_process", () => ({
      spawn: spawnMock,
    }));

    const { getVideoMetadata } = await import("./getVideoMetadata.ts");
    const metadata = await getVideoMetadata("video.mp4");

    expect(spawnMock).toHaveBeenCalled();
    expect(metadata.duration).toBe(12.5);
    expect(metadata.dateTaken).toEqual(new Date("2024-03-10T12:34:56.000Z"));
    expect(metadata.dimensionWidth).toBe(1080);
    expect(metadata.dimensionHeight).toBe(1920);
    expect(metadata.orientation).toBe(6);
    expect(metadata.videoCodec).toBe("h264");
    expect(metadata.audioCodec).toBe("aac");
    expect(metadata.framerate).toBeCloseTo(29.97, 2);
  });

  it("rejects when ffprobe exits non-zero", async () => {
    const fakeProcess = createFakeSpawnProcess();

    const spawnMock = jest.fn(() => {
      queueMicrotask(() => {
        fakeProcess.stderr.emit("data", Buffer.from("ffprobe failed"));
        fakeProcess.emit("close", 1);
      });
      return fakeProcess;
    });

    jest.unstable_mockModule("child_process", () => ({
      spawn: spawnMock,
    }));

    const { getVideoMetadata } = await import("./getVideoMetadata.ts");

    await expect(getVideoMetadata("broken.mp4")).rejects.toThrow(/ffprobe failed/i);
  });

  it("rejects on invalid JSON output", async () => {
    const fakeProcess = createFakeSpawnProcess();

    const spawnMock = jest.fn(() => {
      queueMicrotask(() => {
        fakeProcess.stdout.emit("data", Buffer.from("not-json"));
        fakeProcess.emit("close", 0);
      });
      return fakeProcess;
    });

    jest.unstable_mockModule("child_process", () => ({
      spawn: spawnMock,
    }));

    const { getVideoMetadata } = await import("./getVideoMetadata.ts");

    await expect(getVideoMetadata("bad-json.mp4")).rejects.toThrow();
  });
});

describe("probes reused across a playback", () => {
  // One ffprobe per file, not per request: an unindexed video's every HLS
  // segment request asks for its duration, and over a network share each
  // probe costs seconds.
  const answering = (payload: object, exitCode = 0) =>
    jest.fn(() => {
      const proc = createFakeSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(JSON.stringify(payload)));
        proc.emit("close", exitCode);
      });
      return proc;
    });

  it("probes a file's duration once for many requests", async () => {
    const spawnMock = answering({ format: { duration: "600.0" }, streams: [] });
    jest.unstable_mockModule("child_process", () => ({ spawn: spawnMock }));
    const { getCachedVideoDuration } = await import("./getVideoMetadata.ts");

    const durations = await Promise.all(
      Array.from({ length: 20 }, () => getCachedVideoDuration("long.mp4")),
    );
    expect(durations).toEqual(Array(20).fill(600));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    await getCachedVideoDuration("other.mp4");
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("does not keep a failed probe", async () => {
    const spawnMock = answering({}, 1);
    jest.unstable_mockModule("child_process", () => ({ spawn: spawnMock }));
    const { getCachedVideoSourceProfile } = await import("./getVideoMetadata.ts");

    await expect(getCachedVideoSourceProfile("flaky.mp4")).rejects.toThrow();
    await expect(getCachedVideoSourceProfile("flaky.mp4")).rejects.toThrow();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

// Landmark coordinates only (Golden Gate Bridge, Sydney Opera House, Eiffel Tower).
describe("videoMetadataFromProbe", () => {
  const load = async () => (await import("./getVideoMetadata.ts")).videoMetadataFromProbe;
  const video = { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 };

  it("reads an iPhone clip's location, camera, software and local capture time", async () => {
    const fromProbe = await load();
    const metadata = fromProbe({
      format: {
        tags: {
          creation_time: "2024-07-04T19:34:56.000000Z",
          "com.apple.quicktime.creationdate": "2024-07-04T12:34:56-0700",
          "com.apple.quicktime.location.ISO6709": "+37.8199-122.4783+067.000/",
          location: "+48.8584+002.2945/",
          "com.apple.quicktime.make": "Apple",
          "com.apple.quicktime.model": "iPhone 15 Pro",
          "com.apple.quicktime.software": "17.5.1",
        },
      },
      streams: [{ ...video, avg_frame_rate: "2997/100", r_frame_rate: "600/1" }],
    });
    expect(metadata).toMatchObject({
      dateTaken: new Date("2024-07-04T12:34:56.000Z"),
      dateTakenOffset: -420,
      locationLatitude: 37.8199,
      locationLongitude: -122.4783,
      locationAltitude: 67,
      cameraMake: "Apple",
      cameraModel: "iPhone 15 Pro",
      software: "17.5.1",
    });
    expect(metadata.framerate).toBeCloseTo(29.97, 2);
  });

  it("falls back from location to location-eng and converts a Samsung UTC time to local", async () => {
    const fromProbe = await load();
    const metadata = fromProbe({
      format: {
        tags: {
          creation_time: "2024-07-04T09:00:00.000000Z",
          "location-eng": "-33.8568+151.2153/",
          "com.samsung.android.utc_offset": "+1000",
        },
      },
      streams: [video],
    });
    expect(metadata).toMatchObject({
      dateTaken: new Date("2024-07-04T19:00:00.000Z"),
      dateTakenOffset: 600,
      locationLatitude: -33.8568,
      locationLongitude: 151.2153,
    });
    expect(metadata.cameraMake).toBeUndefined();
  });

  it("keeps a phone's UTC creation time when it has no offset, and rejects 0,0", async () => {
    const fromProbe = await load();
    const metadata = fromProbe({
      format: {
        tags: {
          creation_time: "2024-07-04T09:00:00.000000Z",
          location: "+00.0000+000.0000/",
        },
      },
      streams: [video],
    });
    expect(metadata.dateTaken).toEqual(new Date("2024-07-04T09:00:00.000Z"));
    expect(metadata.dateTakenOffset).toBeUndefined();
    expect(metadata.locationLatitude).toBeUndefined();
  });

  it("treats a GoPro's and a zone-less creation time as wall-clock time", async () => {
    const fromProbe = await load();
    const gopro = fromProbe({
      format: {
        tags: {
          creation_time: "2024-07-04T12:34:56.000000Z",
          firmware: "HD9.01.01.72.00",
        },
      },
      streams: [video, { index: 3, codec_type: "data", codec_tag_string: "gpmd" }],
    });
    expect(gopro).toMatchObject({
      dateTaken: new Date("2024-07-04T12:34:56.000Z"),
      cameraMake: "GoPro",
      software: "HD9.01.01.72.00",
    });
    expect(gopro.dateTakenOffset).toBeUndefined();

    const avi = fromProbe({
      format: { tags: { creation_time: "2009-11-07 18:34:43" } },
      streams: [video],
    });
    expect(avi.dateTaken).toEqual(new Date("2009-11-07T18:34:43.000Z"));
  });

  it("ignores placeholder epochs and blank camera tags", async () => {
    const fromProbe = await load();
    const metadata = fromProbe({
      format: {
        tags: { creation_time: "1904-01-01T00:00:00.000000Z", make: "", model: " " },
      },
      streams: [{ ...video, avg_frame_rate: "0/0", r_frame_rate: "30000/1001" }],
    });
    expect(metadata.dateTaken).toBeUndefined();
    expect(metadata.cameraMake).toBeUndefined();
    expect(metadata.cameraModel).toBeUndefined();
    expect(metadata.framerate).toBeCloseTo(29.97, 2);
  });
});

describe("getVideoCaptureMetadata on a GoPro clip", () => {
  // ffprobe answers with the container; ffmpeg streams the GPMF track: one
  // payload without a fix, then one at the Golden Gate Bridge.
  const mockTools = (firmware: string) => {
    const spawnMock = jest.fn((command: string) => {
      const proc = Object.assign(createFakeSpawnProcess(), { kill: jest.fn() });
      queueMicrotask(() => {
        const out =
          command === "ffprobe"
            ? Buffer.from(
                JSON.stringify({
                  format: {
                    tags: { creation_time: "2024-07-04T12:34:56.000000Z", firmware },
                  },
                  streams: [
                    {
                      index: 0,
                      codec_type: "video",
                      codec_name: "hevc",
                      width: 3840,
                      height: 2160,
                    },
                    { index: 3, codec_type: "data", codec_tag_string: "gpmd" },
                  ],
                }),
              )
            : Buffer.concat([
                gps5Payload(0, 9999, 1, 1),
                gps5Payload(3, 150, 37.8199, -122.4783, "240704163456.000"),
              ]);
        proc.stdout.emit("data", out);
        proc.emit("close", 0);
      });
      return proc;
    });
    jest.unstable_mockModule("child_process", () => ({ spawn: spawnMock }));
    return spawnMock;
  };

  it("adds the first GPS fix, the camera name and, for a local-clock HERO9, the UTC offset", async () => {
    const spawnMock = mockTools("HD9.01.01.72.00");
    const { getVideoCaptureMetadata } = await import("./getVideoMetadata.ts");
    const metadata = await getVideoCaptureMetadata("GX010001.MP4");

    expect(spawnMock.mock.calls.map(([command]) => command)).toEqual([
      "ffprobe",
      "ffmpeg",
    ]);
    expect(metadata).toMatchObject({
      dateTaken: new Date("2024-07-04T12:34:56.000Z"),
      dateTakenOffset: -240,
      cameraMake: "GoPro",
      cameraModel: "HERO9 Black",
      locationAltitude: 67,
    });
    expect(metadata.locationLatitude).toBeCloseTo(37.8199, 6);
    expect(metadata.locationLongitude).toBeCloseTo(-122.4783, 6);
  });

  it("derives no offset from a HERO11, whose creation time is UTC", async () => {
    mockTools("H22.01.02.32.00");
    const { getVideoCaptureMetadata } = await import("./getVideoMetadata.ts");
    const metadata = await getVideoCaptureMetadata("GX010002.MP4");
    expect(metadata.dateTakenOffset).toBeUndefined();
    expect(metadata.locationLatitude).toBeCloseTo(37.8199, 6);
  });
});
