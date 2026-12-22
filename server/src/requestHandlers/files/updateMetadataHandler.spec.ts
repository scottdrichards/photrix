import { describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import type http from "node:http";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import { updateFileMetadataHandler } from "./updateMetadataHandler.ts";

const patchFile = async (body: unknown, found = true) => {
  const updateUserMetadata = jest.fn(async () => found);
  const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
  req.headers = {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  let status = 0;
  let text = "";
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string) => {
      text += chunk ?? "";
      return res;
    },
  } as unknown as http.ServerResponse;

  await updateFileMetadataHandler(req, "2024/a.jpg", res, {
    files: { updateUserMetadata },
  } as unknown as IndexDatabase);
  return { status, body: JSON.parse(text || "{}"), updateUserMetadata };
};

describe("updateFileMetadataHandler", () => {
  it("saves only the fields sent, so the store leaves the rest alone", async () => {
    const { status, updateUserMetadata } = await patchFile({
      rating: 4,
      unknownField: "x",
    });
    expect(status).toBe(200);
    expect(updateUserMetadata).toHaveBeenCalledWith("2024/a.jpg", { rating: 4 });
  });

  it("passes null through, which clears a field", async () => {
    const { updateUserMetadata } = await patchFile({ rating: null, description: null });
    expect(updateUserMetadata).toHaveBeenCalledWith("2024/a.jpg", {
      rating: null,
      description: null,
    });
  });

  it.each([
    ["a rating over 5", { rating: 6 }, "rating"],
    ["a rating sent as text", { rating: "5" }, "rating"],
    ["tags that aren't a list", { tags: "beach" }, "tags"],
    [
      "more than 200 tags",
      { tags: Array.from({ length: 201 }, (_, i) => `t${i}`) },
      "tags",
    ],
    ["a tag over 200 characters", { tags: ["x".repeat(201)] }, "tags.0"],
    ["edit adjustments that aren't JSON", { editAdj: "{not json" }, "editAdj"],
    ["a description that isn't text", { description: 5 }, "description"],
  ])("refuses %s, naming the field", async (_label, body, field) => {
    const { status, body: answer, updateUserMetadata } = await patchFile(body);
    expect(status).toBe(400);
    expect(answer.error.startsWith(`${field}: `)).toBe(true);
    expect(updateUserMetadata).not.toHaveBeenCalled();
  });

  it("refuses a body with nothing to change", async () => {
    const { status, body } = await patchFile({});
    expect(status).toBe(400);
    expect(body.error).toBe(
      "Provide at least one of: rating, tags, editAdj, description",
    );
  });

  it("refuses a body that isn't an object", async () => {
    expect((await patchFile([1, 2])).status).toBe(400);
  });

  it("answers 404 for a file the index doesn't have", async () => {
    expect((await patchFile({ tags: ["a"] }, false)).status).toBe(404);
  });
});
