import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const SAMPLE_BYTES = 64 * 1024;
const FULL_READ_BYTES = 4 * 1024 * 1024;

/**
 * SHA-256 over the size and three 64 KB samples (start, middle, end), as hex.
 * About 190 KB read whatever the file's size, so it is cheap enough to take for
 * every file over the NAS. Two files can share it, so it only ever names
 * candidates: {@link fullFileHash} confirms. A file no bigger than the three
 * samples is hashed whole.
 */
export const quickFileHash = async (fullPath: string, sizeInBytes: number): Promise<string> => {
  const whole = sizeInBytes <= 3 * SAMPLE_BYTES;
  const length = whole ? sizeInBytes : SAMPLE_BYTES;
  const offsets = whole
    ? [0]
    : [0, Math.floor((sizeInBytes - SAMPLE_BYTES) / 2), sizeInBytes - SAMPLE_BYTES];
  const hash = createHash("sha256").update(`${sizeInBytes}:`);
  const buffer = Buffer.alloc(length);
  const handle = await open(fullPath, "r");
  try {
    for (const offset of offsets) {
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) {
        throw new Error(`Read ${bytesRead} of ${length} bytes at ${offset}: the file is shorter than its size`);
      }
      hash.update(buffer);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
};

/**
 * SHA-256 of every byte, as hex. `beforeRead` runs before each 4 MB read, so a
 * long hash (a large video over the NAS) can pause for a user request. Throws
 * when the bytes read don't add up to `sizeInBytes`: the file changed mid-read.
 */
export const fullFileHash = async (
  fullPath: string,
  sizeInBytes: number,
  beforeRead: () => Promise<void>,
): Promise<string> => {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(FULL_READ_BYTES);
  const handle = await open(fullPath, "r");
  let total = 0;
  try {
    while (true) {
      await beforeRead();
      const { bytesRead } = await handle.read(buffer, 0, FULL_READ_BYTES, total);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (total !== sizeInBytes) {
    throw new Error(`Read ${total} bytes, expected ${sizeInBytes}: the file changed while it was hashed`);
  }
  return hash.digest("hex");
};
