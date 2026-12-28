import { describe, expect, it } from "@jest/globals";
import { normalizeShareView, sharedViewHref } from "./shareView.ts";

describe("normalizeShareView", () => {
  it("keeps an app path with its query", () => {
    expect(normalizeShareView("/2024/trip?q=beach+day&faces=person-3")).toBe(
      "/2024/trip?q=beach+day&faces=person-3",
    );
    expect(normalizeShareView("/")).toBe("/");
  });

  it("drops another link's token and the fragment", () => {
    expect(normalizeShareView("/?token=x&view=people&cluster=person-1#top")).toBe(
      "/?view=people&cluster=person-1",
    );
  });

  it.each([
    "https://elsewhere.example/",
    "//elsewhere.example/",
    "/\\elsewhere.example/",
    "javascript:alert(1)",
    "trip?q=beach",
    "",
  ])("refuses %j, which isn't a path in the app", (raw) => {
    expect(normalizeShareView(raw)).toBeNull();
  });
});

describe("sharedViewHref", () => {
  it("opens the plain grid for a link without a view", () => {
    expect(sharedViewHref("photrix-share-v1.a.b.c")).toBe("./?token=photrix-share-v1.a.b.c");
  });

  it("puts the token in front of the view, and stays on this site", () => {
    expect(sharedViewHref("t", "/2024/a trip?q=beach")).toBe("./2024/a%20trip?token=t&q=beach");
    expect(
      new URL(sharedViewHref("t", "/.//elsewhere.example/"), "https://photos.example/share").host,
    ).toBe("photos.example");
  });
});
