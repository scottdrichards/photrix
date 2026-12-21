import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveLibraryPath } from "./resolveLibraryPath.ts";

describe("resolveLibraryPath", () => {
  let base: string;
  let library: string;
  let outside: string;

  beforeEach(() => {
    base = mkdtempSync(path.join(os.tmpdir(), "resolve-library-path-"));
    library = path.join(base, "library");
    outside = path.join(base, "outside");
    mkdirSync(path.join(library, "album"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(library, "album", "a.jpg"), "a");
    writeFileSync(path.join(library, "..notes.jpg"), "n");
    writeFileSync(path.join(outside, "secret.txt"), "s");
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("returns the file and its library-relative path, with dot segments folded", async () => {
    expect(await resolveLibraryPath(library, "album/./x/../a.jpg")).toEqual({
      absolutePath: path.join(library, "album", "a.jpg"),
      relativePath: "album/a.jpg",
      realRelativePath: "album/a.jpg",
    });
    expect((await resolveLibraryPath(library, "/album/a.jpg"))?.relativePath).toBe("album/a.jpg");
  });

  it("refuses a path that climbs out, or names the library itself", async () => {
    expect(await resolveLibraryPath(library, "../outside/secret.txt")).toBeNull();
    expect(await resolveLibraryPath(library, "album/../../outside/secret.txt")).toBeNull();
    expect(await resolveLibraryPath(library, "")).toBeNull();
  });

  it("serves a name that only starts with two dots", async () => {
    expect((await resolveLibraryPath(library, "..notes.jpg"))?.relativePath).toBe("..notes.jpg");
  });

  it("refuses a symlink that leads out of the library, and follows one that stays in", async () => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(library, "leak.txt"));
    symlinkSync(outside, path.join(library, "leakDir"));
    symlinkSync(path.join(library, "album", "a.jpg"), path.join(library, "alias.jpg"));

    expect(await resolveLibraryPath(library, "leak.txt")).toBeNull();
    expect(await resolveLibraryPath(library, "leakDir/secret.txt")).toBeNull();
    expect(await resolveLibraryPath(library, "alias.jpg")).toMatchObject({
      relativePath: "alias.jpg",
      realRelativePath: "album/a.jpg",
    });
  });

  it("works when the library root is itself a symlink", async () => {
    const linkedRoot = path.join(base, "linkedLibrary");
    symlinkSync(library, linkedRoot);
    expect(await resolveLibraryPath(linkedRoot, "album/a.jpg")).toEqual({
      absolutePath: path.join(linkedRoot, "album", "a.jpg"),
      relativePath: "album/a.jpg",
      realRelativePath: "album/a.jpg",
    });
  });

  it("lets a missing file through, so the caller can answer 404", async () => {
    expect((await resolveLibraryPath(library, "album/missing.jpg"))?.relativePath).toBe(
      "album/missing.jpg",
    );
  });
});
