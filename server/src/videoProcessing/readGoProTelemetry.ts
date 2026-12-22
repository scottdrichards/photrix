import { spawn } from "child_process";
import { parseGpmf, type GpmfScan } from "./parseGpmf.ts";

// GPS usually locks within the first minute; past five a clip that never got a
// fix isn't going to. Each payload is one second of telemetry (~10-30 KB).
const MAX_PAYLOADS = 300;
const MAX_BYTES = 16 * 1024 * 1024;

/**
 * Reads a GoPro clip's GPMF telemetry track (`gpmd`) until the first usable
 * GPS fix, and the camera name it carries. ffmpeg copies only that track's
 * samples, seeking to each by the container's sample table, so a multi-GB clip
 * on a network share costs a few KB per second scanned, not the whole file.
 * Stops the moment a fix is found.
 */
export const readGoProTelemetry = (
  filePath: string,
  streamIndex: number,
): Promise<GpmfScan> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-i",
        filePath,
        "-map",
        `0:${streamIndex}`,
        "-c",
        "copy",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { timeout: 60_000, killSignal: "SIGKILL" },
    );
    const scan: GpmfScan = { payloads: 0, consumed: 0 };
    let pending = Buffer.alloc(0);
    let received = 0;
    let done = false;
    let stderr = "";
    const finish = () => {
      if (done) return;
      done = true;
      proc.kill("SIGKILL");
      resolve(scan);
    };
    proc.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      received += chunk.length;
      pending = Buffer.concat([pending.subarray(scan.consumed), chunk]);
      scan.consumed = 0;
      parseGpmf(pending, scan);
      if (scan.fix || scan.payloads >= MAX_PAYLOADS || received >= MAX_BYTES) finish();
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on("close", (code) => {
      if (done) return;
      if (code === 0) finish();
      else {
        done = true;
        reject(new Error(`ffmpeg could not read the GPMF track: ${stderr.trim()}`));
      }
    });
    proc.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
