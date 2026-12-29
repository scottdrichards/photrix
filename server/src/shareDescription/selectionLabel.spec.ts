import { describe, expect, it } from "@jest/globals";
import { selectionDateRange, selectionLabel, selectionPlace } from "./selectionLabel.ts";

const LA = { locationLatitude: 34.05, locationLongitude: -118.24 };
const NYC = { locationLatitude: 40.71, locationLongitude: -74.0 };

describe("selectionLabel", () => {
  it("names the count, the date range and the place, without a model", () => {
    const label = selectionLabel([
      { mimeType: "image/jpeg", dateTaken: Date.UTC(2024, 5, 12, 23), ...LA },
      { mimeType: "image/jpeg", dateTaken: Date.UTC(2024, 5, 14, 9), ...LA },
    ]);
    expect(label).toBe("2 photos · Jun 12 – 14, 2024 · Los Angeles");
  });

  it("says one photo, one video, or items for a mix", () => {
    expect(selectionLabel([{ mimeType: "image/heic" }])).toBe("1 photo");
    expect(selectionLabel([{ mimeType: "video/mp4" }, { mimeType: "video/quicktime" }])).toBe(
      "2 videos",
    );
    expect(selectionLabel([{ mimeType: "video/mp4" }, { mimeType: "image/jpeg" }])).toBe(
      "2 items",
    );
  });

  it("names the search the files were picked from, cut to a headline's length", () => {
    const photo = { mimeType: "image/jpeg", dateTaken: Date.UTC(2024, 0, 2) };
    expect(selectionLabel([photo], " beach  day ")).toBe("1 photo · “beach day” · Jan 2, 2024");
    expect(selectionLabel([photo], "  ")).toBe("1 photo · Jan 2, 2024");
    const long = selectionLabel([{ mimeType: "image/jpeg" }], "x".repeat(200));
    expect(long).toBe(`1 photo · “${"x".repeat(59)}…”`);
  });

  it("formats a single day and a range across years", () => {
    expect(selectionDateRange([{ dateTaken: Date.UTC(2024, 0, 2) }])).toBe("Jan 2, 2024");
    expect(
      selectionDateRange([
        { dateTaken: new Date(Date.UTC(2023, 11, 30)) },
        { dateTaken: Date.UTC(2024, 0, 2) },
      ]),
    ).toBe("Dec 30, 2023 – Jan 2, 2024");
  });

  it("falls back to the file's created date, and to nothing when undated", () => {
    expect(selectionDateRange([{ created: Date.UTC(2020, 6, 4) }])).toBe("Jul 4, 2020");
    expect(selectionDateRange([{ dateTaken: null }])).toBeNull();
  });

  it("names a place only when it covers at least half the geotagged files", () => {
    expect(selectionPlace([LA, LA, NYC])).toBe("Los Angeles");
    expect(selectionPlace([LA, NYC, { locationLatitude: 0, locationLongitude: -150 }])).toBeNull();
    expect(selectionPlace([{}])).toBeNull();
  });
});
