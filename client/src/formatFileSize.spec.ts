import { describe, expect, it } from "vitest";
import { formatFileSize } from "./formatFileSize";

describe("formatFileSize", () => {
  it("scales across B, KB, MB and GB", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatFileSize(1.5 * 1024 ** 3)).toBe("1.50 GB");
  });
  it("returns null for negative or non-numeric input", () => {
    expect(formatFileSize(-1)).toBeNull();
    expect(formatFileSize("nope")).toBeNull();
  });
});
