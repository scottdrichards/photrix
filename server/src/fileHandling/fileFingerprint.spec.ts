import { describe, expect, it } from "@jest/globals";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fullFileHash, quickFileHash } from "./fileFingerprint.ts";

const sha256 = (...parts: Array<string | Buffer>) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

const withFile = async (bytes: Buffer, testFn: (filePath: string) => Promise<void>) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "photrix-fingerprint-"));
  try {
    const filePath = path.join(dir, "photo.jpg");
    await writeFile(filePath, bytes);
    await testFn(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const noPause = () => Promise.resolve();
const KB = 1024;

describe("fileFingerprint", () => {
  it("hashes a small file whole, with its size in the quick hash", async () => {
    const bytes = Buffer.from("tiny photo");
    await withFile(bytes, async (filePath) => {
      expect(await quickFileHash(filePath, bytes.length)).toBe(sha256(`${bytes.length}:`, bytes));
      expect(await fullFileHash(filePath, bytes.length, noPause)).toBe(sha256(bytes));
    });
  });

  it("samples a large file's start, middle and end only", async () => {
    const size = 1024 * KB;
    const original = Buffer.alloc(size, 7);
    // Byte 100 KB sits between the first and the middle sample.
    const edited = Buffer.from(original);
    edited[100 * KB] = 8;
    let quick = "";
    let full = "";
    await withFile(original, async (filePath) => {
      quick = await quickFileHash(filePath, size);
      full = await fullFileHash(filePath, size, noPause);
    });
    await withFile(edited, async (filePath) => {
      expect(await quickFileHash(filePath, size)).toBe(quick);
      expect(await fullFileHash(filePath, size, noPause)).not.toBe(full);
    });
  });

  it("refuses a file whose bytes don't match the size it was given", async () => {
    const bytes = Buffer.alloc(300 * KB, 1);
    await withFile(bytes, async (filePath) => {
      await expect(quickFileHash(filePath, bytes.length + 1)).rejects.toThrow();
      await expect(fullFileHash(filePath, bytes.length + 1, noPause)).rejects.toThrow();
    });
  });

  it("waits before every read of a full hash", async () => {
    const bytes = Buffer.alloc(9 * 1024 * KB, 2);
    let pauses = 0;
    await withFile(bytes, async (filePath) => {
      await fullFileHash(filePath, bytes.length, async () => {
        pauses++;
      });
    });
    // Three 4 MB reads that return bytes, then the one that finds the end.
    expect(pauses).toBe(4);
  });
});
