import { spawn } from "child_process";
import { appendWithLimit } from "./videoUtils.ts";

type RunFfmpegOptions = {
  signal?: AbortSignal;
  /**
   * Sees every stderr line as it arrives. The stderr that is returned, or
   * quoted in the error, is capped at 64 KB, which showinfo outgrows: it
   * writes a few hundred bytes per frame. Anything that must see every line
   * has to read it here.
   */
  onStderrLine?: (line: string) => void;
};

/**
 * Runs ffmpeg on two threads, since this is background work on a box that
 * serves the site, and kills it at `timeoutMs`. Resolves with stderr; rejects
 * with an Error that quotes the end of it.
 */
export const runFfmpeg = (
  args: string[],
  timeoutMs: number,
  { signal, onStderrLine }: RunFfmpegOptions = {},
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-threads", "2", ...args], {
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      ...(signal ? { signal } : {}),
    });
    let stderr = "";
    let partialLine = "";
    child.stdout?.on("data", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = appendWithLimit(stderr, text);
      if (!onStderrLine) return;
      const lines = (partialLine + text).split(/\r?\n|\r/);
      partialLine = lines.pop() ?? "";
      lines.forEach(onStderrLine);
    });
    child.on("error", reject);
    child.on("close", (code, killedBy) => {
      if (partialLine) onStderrLine?.(partialLine);
      if (code === 0) resolve(stderr);
      else
        reject(
          new Error(
            `ffmpeg ${killedBy ? `killed by ${killedBy}` : `exited ${code}`}: ${stderr.slice(-2_000)}`,
          ),
        );
    });
  });
