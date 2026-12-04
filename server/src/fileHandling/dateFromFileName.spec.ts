import { describe, expect, it } from "@jest/globals";
import { dateFromFileName } from "./dateFromFileName.ts";

describe("dateFromFileName", () => {
  it.each([
    ["2019-07-04 12.34.56.mp4", "2019-07-04T12:34:56.000Z"],
    ["20190704_123456.mp4", "2019-07-04T12:34:56.000Z"],
    ["VID_20190704_123456.mp4", "2019-07-04T12:34:56.000Z"],
    ["PXL_20230101_235959123.mp4", "2023-01-01T23:59:59.000Z"],
    ["20190704_123456000_iOS.MOV", "2019-07-04T12:34:56.000Z"],
    ["Screenshot_20190704-123456.png", "2019-07-04T12:34:56.000Z"],
  ])("reads %s as local wall-clock time", (name, iso) => {
    expect(dateFromFileName(name)?.toISOString()).toBe(iso);
  });

  it.each([
    "MVI_1234.MP4",
    "GX010123.MP4",
    "2019-07-04.mp4",
    "20191332_123456.mp4",
    "20190704_256000.mp4",
    "120190704_123456.mp4",
    "20990704_123456.mp4",
  ])("finds no date in %s", (name) => {
    expect(dateFromFileName(name)).toBeUndefined();
  });
});
