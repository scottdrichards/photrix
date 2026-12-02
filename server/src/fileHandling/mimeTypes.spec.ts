import { describe, expect, it } from "@jest/globals";
import {
  isSidecarOrJunkFile,
  mimeTypeForFilename,
  NON_WEB_SAFE_IMAGE_MIME_TYPES,
} from "./mimeTypes.ts";

describe("mimeTypeForFilename", () => {
  it("returns mime type for common image extension", () => {
    expect(mimeTypeForFilename("photo.JPG")).toBe("image/jpeg");
  });

  it("returns mime type for video extension", () => {
    expect(mimeTypeForFilename("movie.mkv")).toBe("video/x-matroska");
  });

  it("supports compound extensions", () => {
    expect(mimeTypeForFilename("archive.tar.gz")).toBe("application/gzip");
  });

  it("returns null for unknown extension", () => {
    expect(mimeTypeForFilename("README.unknownext")).toBeNull();
  });
});

describe("Canon raw types", () => {
  it("recognizes .CR2 as well as .CR3", () => {
    expect(mimeTypeForFilename("/trip/IMG_0001.CR2")).toBe("image/x-canon-cr2");
    expect(mimeTypeForFilename("IMG_0001.cr3")).toBe("image/x-canon-cr3");
  });
});

describe("camera HEIF and modern raws", () => {
  it("types Canon .HIF as HEIF", () => {
    expect(mimeTypeForFilename("/trip/IMG_0001.HIF")).toBe("image/heif");
  });

  it.each(["a.HIF", "a.heic", "a.CR2", "a.CR3", "a.NEF", "a.ARW", "a.DNG", "a.RAF", "a.ORF", "a.RW2", "a.SRW"])(
    "marks %s as needing a web-safe conversion",
    (name) => {
      expect(NON_WEB_SAFE_IMAGE_MIME_TYPES.has(mimeTypeForFilename(name)!)).toBe(true);
    },
  );

  it.each(["a.jpg", "a.png", "a.webp", "a.gif"])("leaves %s as it is", (name) => {
    expect(NON_WEB_SAFE_IMAGE_MIME_TYPES.has(mimeTypeForFilename(name)!)).toBe(false);
  });
});

describe("isSidecarOrJunkFile", () => {
  it.each(["IMG_1.xmp", "IMG_1.CR2.xmp", "IMG_1.XMP", "IMG_1.pp3", "IMG_1.THM", "GH010001.LRV", ".DS_Store"])(
    "treats %s as a sidecar",
    (name) => {
      expect(isSidecarOrJunkFile(`/trip/${name}`)).toBe(true);
    },
  );

  it.each(["IMG_1.CR2", "IMG_1.jpg", "clip.mov", "xmp.jpg", "notes.txt", ".hidden"])(
    "does not treat %s as a sidecar",
    (name) => {
      expect(isSidecarOrJunkFile(`/trip/${name}`)).toBe(false);
    },
  );
});
