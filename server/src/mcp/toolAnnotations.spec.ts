import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { connect, fakeApi } from "./buildServer.fixture.ts";

// Claude and other MCP clients use these hints to decide which tools may run
// without asking the user, so every tool must say whether it changes anything.
const READ_ONLY_TOOLS = [
  "get_person_photos",
  "get_photo_details",
  "get_photo_image",
  "list_people",
  "list_person_faces",
  "list_values",
  "on_this_day",
  "photo_timeline",
  "photos_near",
  "query_photos",
  "review_person",
  "search_photos",
  "suggest_people_fixes",
  "view_face",
];

const DESTRUCTIVE_TOOLS = ["apply_person_cutoff", "merge_people"];

beforeEach(() => {
  jest.resetModules();
});

describe("MCP tool annotations", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("gives every tool a title and an explicit read-only hint", async () => {
    const session = await connect(fakeApi().api);
    close = session.close;
    const tools = await session.listTools();

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect({ tool: tool.name, title: typeof tool.title }).toEqual({
        tool: tool.name,
        title: "string",
      });
      expect({
        tool: tool.name,
        readOnlyHint: typeof tool.annotations?.readOnlyHint,
      }).toEqual({
        tool: tool.name,
        readOnlyHint: "boolean",
      });
      expect({ tool: tool.name, openWorldHint: tool.annotations?.openWorldHint }).toEqual(
        {
          tool: tool.name,
          openWorldHint: false,
        },
      );
    }
  });

  it("marks exactly the tools that change nothing as read-only", async () => {
    const session = await connect(fakeApi().api);
    close = session.close;
    const tools = await session.listTools();

    const readOnly = tools
      .filter((t) => t.annotations?.readOnlyHint === true)
      .map((t) => t.name)
      .sort();
    expect(readOnly).toEqual([...READ_ONLY_TOOLS].sort());
  });

  it("says whether each editing tool is destructive and idempotent", async () => {
    const session = await connect(fakeApi().api);
    close = session.close;
    const tools = await session.listTools();

    const editing = tools.filter((t) => t.annotations?.readOnlyHint === false);
    expect(editing.length).toBeGreaterThan(0);
    for (const tool of editing) {
      expect({
        tool: tool.name,
        destructive: typeof tool.annotations?.destructiveHint,
      }).toEqual({
        tool: tool.name,
        destructive: "boolean",
      });
      expect({
        tool: tool.name,
        idempotent: typeof tool.annotations?.idempotentHint,
      }).toEqual({
        tool: tool.name,
        idempotent: "boolean",
      });
    }
    const destructive = editing
      .filter((t) => t.annotations?.destructiveHint === true)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual([...DESTRUCTIVE_TOOLS].sort());
  });
});
