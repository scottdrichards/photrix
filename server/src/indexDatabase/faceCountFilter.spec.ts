import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import Database from "better-sqlite3";
import { FilterCompileError, filterToSQL } from "./filterToSQL.ts";
import { tables } from "./tables.ts";

describe("faceCount filter", () => {
  let db: Database.Database;

  const columnDefs = (name: keyof typeof tables) =>
    tables[name].columns
      .map((c) => `${c.name} ${c.type}${c.isPrimaryKey ? " PRIMARY KEY" : ""}`)
      .join(", ");

  const addFile = (fileName: string, faces: number) => {
    db.prepare("INSERT INTO files (folder, fileName) VALUES (?, ?)").run("/a/", fileName);
    for (let i = 0; i < faces; i++) {
      db.prepare("INSERT INTO faces (folder, fileName, clusterId) VALUES (?, ?, ?)").run(
        "/a/",
        fileName,
        i + 1,
      );
    }
  };

  const matching = (faceCount: { min?: number; max?: number }): string[] => {
    const { where, params } = filterToSQL({ faceCount }, { strict: true });
    return db
      .prepare(`SELECT fileName FROM files WHERE ${where} ORDER BY fileName`)
      .all(...(params as never[]))
      .map((row) => (row as { fileName: string }).fileName);
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`CREATE TABLE files (${columnDefs("files")})`);
    db.exec(`CREATE TABLE faces (${columnDefs("faces")})`);
    addFile("none.jpg", 0);
    addFile("one.jpg", 1);
    addFile("three.jpg", 3);
    addFile("five.jpg", 5);
  });

  afterEach(() => {
    db.close();
  });

  it("matches an exact count", () => {
    expect(matching({ min: 3, max: 3 })).toEqual(["three.jpg"]);
  });

  it("matches open-ended ranges", () => {
    expect(matching({ min: 3 })).toEqual(["five.jpg", "three.jpg"]);
    expect(matching({ max: 1 })).toEqual(["none.jpg", "one.jpg"]);
  });

  it("matches files with no faces at max 0", () => {
    expect(matching({ max: 0 })).toEqual(["none.jpg"]);
  });

  it("reads only the by_file index's leading columns", () => {
    const { where } = filterToSQL({ faceCount: { min: 2 } });
    const referenced = [...where.matchAll(/faces\.(\w+)/g)].map((m) => m[1]);
    expect(new Set(referenced)).toEqual(new Set(["folder", "fileName"]));
  });

  it.each([[{}], [{ min: -1 }], [{ max: 1.5 }], [{ min: 4, max: 2 }], [{ min: "2" }]])(
    "refuses %j in strict mode",
    (faceCount) => {
      expect(() => filterToSQL({ faceCount }, { strict: true })).toThrow(
        FilterCompileError,
      );
    },
  );
});
