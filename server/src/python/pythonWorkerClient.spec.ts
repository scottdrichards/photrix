import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

type TimeoutEntry = { timeoutMs: number; onTimeout: () => void; cleared: boolean };

const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
const spawn = jest.fn();
const acquireGpuInitSlot = jest.fn(async () => () => {});
const killAndAwaitExit = jest.fn(async () => {});
const consumeDeliberateKill = jest.fn(() => false);
const markWorkerEvictedError = jest.fn((error: Error) => error);
const timeouts: TimeoutEntry[] = [];

jest.unstable_mockModule("node:fs/promises", () => ({ access: async () => undefined }));
jest.unstable_mockModule("node:child_process", () => ({ spawn }));
jest.unstable_mockModule("./pythonRuntime.ts", () => ({
  resolvePythonCommand: async () => "python3",
  buildPythonProcessEnv: async () => ({}),
}));
jest.unstable_mockModule("../taskOrchestrator/computeWorkers.ts", () => ({
  registerComputeWorker: jest.fn(),
  computeWorkerSpawned: jest.fn(),
  acquireGpuInitSlot,
  createSuspensionAwareTimeout: (_id: string, timeoutMs: number, onTimeout: () => void) => {
    const entry = { timeoutMs, onTimeout, cleared: false };
    timeouts.push(entry);
    return { clear: () => (entry.cleared = true) };
  },
  consumeDeliberateKill,
  killAndAwaitExit,
  markWorkerEvictedError,
}));

const { createPythonWorkerClient } = await import("./pythonWorkerClient.ts");

const fakeChild = () => {
  const stdin = Object.assign(new EventEmitter(), { write: jest.fn(() => true) });
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin,
    pid: 4242,
    kill: jest.fn(),
  });
};

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const say = (child: ReturnType<typeof fakeChild>, message: unknown) =>
  child.stdout.write(JSON.stringify(message) + "\n");

const client = (extra: Partial<Parameters<typeof createPythonWorkerClient>[0]> = {}) =>
  createPythonWorkerClient({
    workerId: "test-worker",
    name: "Test worker",
    log: logger as never,
    script: "test_worker.py",
    readyTimeoutMs: () => 60_000,
    ...extra,
  });

beforeEach(() => {
  spawn.mockReset();
  timeouts.length = 0;
  killAndAwaitExit.mockClear();
  acquireGpuInitSlot.mockClear();
});

describe("createPythonWorkerClient", () => {
  it("waits for ready, sends id-tagged lines and matches answers by id", async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const worker = client();

    const first = worker.request({ operation: "a" }, { timeoutMs: 1_000 });
    const second = worker.request({ operation: "b" }, { timeoutMs: 1_000 });
    expect(worker.isStarting()).toBe(true);
    say(child, { type: "ready" });
    await flush();

    expect(worker.isReady()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.stdin.write.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      { id: 1, operation: "a" },
      { id: 2, operation: "b" },
    ]);

    say(child, { id: 2, value: "second" });
    say(child, { id: 1, value: "first" });
    await expect(first).resolves.toEqual({ id: 1, value: "first" });
    await expect(second).resolves.toEqual({ id: 2, value: "second" });
  });

  it("rejects a failed answer with the worker's own error type", async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    class Permanent extends Error {}
    const worker = client({
      requestError: (message) => (message.permanent ? new Permanent(message.error) : new Error(message.error)),
    });

    const request = worker.request({}, { timeoutMs: 1_000 });
    say(child, { type: "ready" });
    await flush();
    say(child, { id: 1, error: "unreadable", permanent: true });
    await expect(request).rejects.toBeInstanceOf(Permanent);
  });

  it("kills the worker when a request times out, and rejects the rest when it exits", async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const worker = client();

    const stuck = worker.request({}, { timeoutMs: 5_000 });
    const queued = worker.request({}, { timeoutMs: 9_000 });
    say(child, { type: "ready" });
    await flush();

    timeouts.find((entry) => entry.timeoutMs === 5_000)?.onTimeout();
    await expect(stuck).rejects.toThrow("Test worker timed out for request 1");
    expect(child.kill).toHaveBeenCalled();

    child.emit("exit", null, "SIGTERM");
    await expect(queued).rejects.toThrow("Test worker exited with signal SIGTERM");
    expect(worker.isRunning()).toBe(false);
  });

  it("starts a fresh process for the next request after an exit", async () => {
    const first = fakeChild();
    const second = fakeChild();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const worker = client();

    const a = worker.request({}, { timeoutMs: 1_000 });
    say(first, { type: "ready" });
    await flush();
    first.emit("exit", 1, null);
    await expect(a).rejects.toThrow("exited with code 1");

    const b = worker.request({}, { timeoutMs: 1_000 });
    say(second, { type: "ready" });
    await flush();
    say(second, { id: 2, ok: true });
    await expect(b).resolves.toEqual({ id: 2, ok: true });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("fails the start on an init error or a ready timeout, and makes sure the process is gone", async () => {
    const broken = fakeChild();
    spawn.mockReturnValue(broken);
    const worker = client();

    const request = worker.request({}, { timeoutMs: 1_000 });
    say(broken, { type: "error", error: "CUDA out of memory" });
    await expect(request).rejects.toThrow("Test worker failed to initialise: CUDA out of memory");
    expect(killAndAwaitExit).toHaveBeenCalledWith(broken, { label: "test_worker.py" });

    const silent = fakeChild();
    spawn.mockReturnValue(silent);
    const again = worker.request({}, { timeoutMs: 1_000 });
    await flush();
    timeouts.find((entry) => entry.timeoutMs === 60_000 && !entry.cleared)?.onTimeout();
    await expect(again).rejects.toThrow("Test worker failed to become ready within 60000ms");
    expect(silent.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("refuses to start when beforeStart throws, and skips the GPU slot for a CPU worker", async () => {
    const worker = client({
      beforeStart: () => {
        throw new Error("disabled");
      },
    });
    await expect(worker.request({}, { timeoutMs: 1_000 })).rejects.toThrow("disabled");
    expect(spawn).not.toHaveBeenCalled();

    const child = fakeChild();
    spawn.mockReturnValue(child);
    const cpu = client({ usesGpu: () => false });
    const request = cpu.request({}, { timeoutMs: 1_000 });
    say(child, { type: "ready" });
    await flush();
    say(child, { id: 1 });
    await request;
    expect(acquireGpuInitSlot).not.toHaveBeenCalled();
  });
});
