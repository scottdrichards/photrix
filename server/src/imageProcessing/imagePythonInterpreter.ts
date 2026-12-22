import { spawn } from "child_process";
import { resolve } from "path";
import { config } from "../config/config.ts";

// Finds the Python that runs process_image.py: PHOTRIX_PYTHON when set, else
// the server's .venv, else the system python, each probed for the image
// modules so a missing dependency fails at startup, not per request.

export type PythonInvocation = {
  command: string;
  baseArgs: string[];
};

let pythonInvocationPromise: Promise<PythonInvocation> | null = null;

// process_image.py imports these at module load. The interpreter probe validates
// it can import them (not merely that python launches) so a missing dependency
// fails loudly during resolution instead of silently 422-ing every image-serving
// request. Importing pillow_heif loads a native lib, so allow more time than a
// bare interpreter launch.
const REQUIRED_PYTHON_MODULES = ["PIL", "pillow_heif"] as const;
const PYTHON_PROBE_TIMEOUT_MS = 15_000;
const DEPENDENCY_GUIDANCE =
  "Ensure the interpreter has the image dependencies (bun run --filter server python:install, " +
  "which installs server/python/requirements.txt), " +
  "or set PHOTRIX_PYTHON to a Python that does (e.g. the project .venv).";

const runProbe = async (
  command: string,
  args: string[],
  timeoutMs = 2_000,
): Promise<{
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}> =>
  await new Promise((resolveProbe) => {
    const process = spawn(command, args, { windowsHide: true });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      process.kill();
    }, timeoutMs);

    process.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    process.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    process.on("close", (code) => {
      clearTimeout(timer);
      resolveProbe({
        ok: code === 0 && !timedOut,
        stdout,
        stderr,
        exitCode: code,
        timedOut,
      });
    });

    process.on("error", (error) => {
      clearTimeout(timer);
      resolveProbe({
        ok: false,
        stdout,
        stderr: `${stderr}${stderr ? "\n" : ""}${error.message}`,
        exitCode: null,
        timedOut,
      });
    });
  });

const isWindowsStorePythonShim = (sysExecutable: string): boolean =>
  /\\AppData\\Local\\Microsoft\\WindowsApps\\python\.exe$/i.test(sysExecutable.trim());

// Validate that `command` can both launch and import the modules process_image.py
// needs. Returns the interpreter's own sys.executable path on success (used to
// reject the Windows Store shim), or a human-readable reason string on failure.
const probeInterpreter = async (
  command: string,
  baseArgs: string[],
): Promise<{ ok: true; sysExecutable: string } | { ok: false; reason: string }> => {
  const probeCode = `import sys, ${REQUIRED_PYTHON_MODULES.join(", ")}; print(sys.executable)`;
  const probe = await runProbe(
    command,
    [...baseArgs, "-c", probeCode],
    PYTHON_PROBE_TIMEOUT_MS,
  );
  if (probe.ok) {
    return { ok: true, sysExecutable: probe.stdout.trim() };
  }
  const detail = probe.timedOut
    ? "timed out"
    : `exit=${probe.exitCode} ${probe.stderr.trim()}`;
  return { ok: false, reason: detail };
};

export const resolvePythonInvocation = async (): Promise<PythonInvocation> => {
  if (!pythonInvocationPromise) {
    // Reset the cache if resolution rejects so a transient probe failure (e.g. a
    // timeout under load) doesn't permanently pin conversion to a broken state.
    pythonInvocationPromise = resolvePythonInvocationUncached().catch((error) => {
      pythonInvocationPromise = null;
      throw error;
    });
  }
  return await pythonInvocationPromise;
};

const resolvePythonInvocationUncached = async (): Promise<PythonInvocation> => {
  // When explicitly configured, that interpreter is the answer — validate it and
  // fail loudly if it can't do the job rather than silently falling back to a
  // system python that would hide the misconfiguration.
  const configured = config().python.command;
  if (configured) {
    const probe = await probeInterpreter(configured, []);
    if (probe.ok) {
      return { command: configured, baseArgs: [] };
    }
    throw new Error(
      `PHOTRIX_PYTHON="${configured}" cannot run image conversion (${probe.reason}). ${DEPENDENCY_GUIDANCE}`,
    );
  }

  // The server's own virtualenv (server/.venv, where `pip install -r
  // requirements.txt` is documented to go) comes first: a system python rarely
  // has Pillow and pillow-heif, so without this every checkout that doesn't set
  // PHOTRIX_PYTHON — tests included — fails image conversion.
  const projectVenvPython =
    process.platform === "win32"
      ? resolve(process.cwd(), ".venv", "Scripts", "python.exe")
      : resolve(process.cwd(), ".venv", "bin", "python");
  const candidates: PythonInvocation[] = [
    { command: projectVenvPython, baseArgs: [] },
    ...(process.platform === "win32"
      ? [
          { command: "py", baseArgs: [] },
          { command: "python", baseArgs: [] },
        ]
      : [
          { command: "python3", baseArgs: [] },
          { command: "python", baseArgs: [] },
        ]),
  ];

  // Record why each candidate was rejected so a total failure names the actual
  // problem (interpreter absent vs present-but-missing-modules) instead of a
  // generic "not found".
  const rejections: string[] = [];
  for (const candidate of candidates) {
    const probe = await probeInterpreter(candidate.command, candidate.baseArgs);
    if (!probe.ok) {
      rejections.push(`${candidate.command}: ${probe.reason}`);
      continue;
    }
    if (
      process.platform === "win32" &&
      candidate.command === "python" &&
      isWindowsStorePythonShim(probe.sysExecutable)
    ) {
      // This commonly hangs or redirects to the Store; skip it.
      rejections.push(`${candidate.command}: Windows Store shim`);
      continue;
    }
    return candidate;
  }

  const guidance =
    process.platform === "win32"
      ? "Install Python from python.org (or via winget) so the `py` launcher is available, or set PHOTRIX_PYTHON to your python.exe. Also ensure App Execution Aliases for python.exe are disabled if you only have the Windows Store shim."
      : "Install Python 3 (python3) or set PHOTRIX_PYTHON to your python executable.";

  throw new Error(
    `No usable Python interpreter for image conversion. ${guidance} ${DEPENDENCY_GUIDANCE}\n` +
      `Tried:\n  ${rejections.join("\n  ")}`,
  );
};
