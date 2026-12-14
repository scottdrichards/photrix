import { describe, expect, it } from "vitest";
import type { InterpretedFilterChip } from "@photrix/filter-contract";
import { appendWords, textForChip, withoutTextChips } from "./interpretedChips";

const chip = (overrides: Partial<InterpretedFilterChip>): InterpretedFilterChip => ({
  field: "dateRange",
  label: "December",
  ...overrides,
});

describe("textForChip", () => {
  it("hands back the words the server says produced the chip", () => {
    expect(textForChip("christmas dinner", chip({ sourceText: "christmas" }))).toBe(
      "christmas",
    );
  });

  it("finds a person's typed name inside a longer label", () => {
    const person = chip({
      field: "faceClusterFilter",
      label: "Rachel Johnson",
      value: "c1",
    });
    expect(textForChip("rachel's birthday", person)).toBe("rachel");
  });

  it("gives nothing back for the free-text chip", () => {
    expect(
      textForChip("dogs", chip({ field: "semanticQuery", label: "dogs" })),
    ).toBeUndefined();
  });
});

describe("appendWords", () => {
  it("adds only the words the text lacks", () => {
    expect(appendWords("beach sunset", "Sunset dog")).toBe("beach sunset dog");
  });

  it("returns undefined when there is nothing at all", () => {
    expect(appendWords(undefined, "")).toBeUndefined();
  });
});

describe("withoutTextChips", () => {
  it("drops the free-text chip and keeps the rest", () => {
    const kept = chip({});
    expect(
      withoutTextChips([chip({ field: "semanticQuery", label: "x" }), kept]),
    ).toEqual([kept]);
  });
});
