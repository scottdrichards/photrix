import { describe, expect, it } from "vitest";
import { plural } from "./plural";

describe("plural", () => {
  it("uses the singular for exactly one", () => {
    expect(plural(1, "face")).toBe("1 face");
  });
  it("uses the plural for zero and many, with thousands separators", () => {
    expect(plural(0, "face")).toBe("0 faces");
    expect(plural(1204, "face")).toBe("1,204 faces");
  });
  it("takes an irregular plural", () => {
    expect(plural(2, "person", "people")).toBe("2 people");
  });
});
