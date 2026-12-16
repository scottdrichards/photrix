import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { FaceClusterFace, FaceReviewResult } from "@photrix/api-contract";
import type { FilterElement, PeopleAction } from "./photrixApi.ts";
import { connect, fakeApi, PEOPLE } from "./buildServer.fixture.ts";

beforeEach(() => {
  jest.resetModules();
});

const face = (
  faceId: number,
  dateTaken: string | null,
  path = `/p/${faceId}.jpg`,
): FaceClusterFace => ({
  faceId,
  path,
  fileName: path.slice(path.lastIndexOf("/") + 1),
  box: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
  mimeType: "image/jpeg",
  dimensionWidth: 100,
  dimensionHeight: 100,
  regions: null,
  dateTaken,
});

describe("people MCP tools", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const recordActions = () => {
    const actions: { action: PeopleAction; body: object }[] = [];
    const peopleAction = <T>(action: PeopleAction, body: object) => {
      actions.push({ action, body });
      const reply =
        action === "verdict"
          ? { ok: true, applied: (body as { faceIds: number[] }).faceIds.length }
          : action === "assign-face"
            ? { ok: true, personId: "person-2", name: "Bob Example" }
            : action === "cutoff"
              ? { ok: true, affected: 7 }
              : { ok: true };
      return Promise.resolve(reply as T);
    };
    return { actions, peopleAction };
  };

  it("lists a person's faces in a date range, oldest first, with their face ids", async () => {
    const filters: (FilterElement | undefined)[] = [];
    const { api } = fakeApi({
      getPersonPhotos: async (_id, filter) => {
        filters.push(filter);
        return {
          cluster: {
            ...PEOPLE[0],
            faces: [face(12, "2016-05-01T00:00:00Z"), face(11, "2015-02-01T00:00:00Z")],
            centroids: [
              { id: "person-1", count: 40, representative: face(11, null) },
              { id: "person-9", count: 10, representative: face(12, null) },
            ],
            mergeSuggestions: [],
          },
        };
      },
    });
    const client = await connect(api);
    close = client.close;

    const { text, isError } = await client.call("list_person_faces", {
      person: "Alice",
      dateTo: "2016-12-31",
    });

    expect(isError).toBeFalsy();
    const range = (filters[0] as { dateTaken: { max: number } }).dateTaken;
    expect(range.max).toBe(Date.parse("2016-12-31") + 24 * 60 * 60 * 1000 - 1);
    expect(text.indexOf("face 11")).toBeLessThan(text.indexOf("face 12"));
    expect(text).toContain("face 11 · 2015-02-01 · /p/11.jpg");
    expect(text).toContain("person-9 (10)");
  });

  it("shows a review's weakest faces first, with their reasons", async () => {
    const review: FaceReviewResult = {
      personId: "person-1",
      name: "Alice Diane Example",
      anchored: true,
      anchorCount: 3,
      radius: null,
      faces: [
        {
          ...face(1, null),
          similarity: 0.9,
          verdict: null,
          anomalyScore: 0,
          flags: [],
          reasons: [],
        },
        {
          ...face(2, "2001-01-01T00:00:00Z"),
          similarity: 0.3,
          verdict: null,
          anomalyScore: 0.8,
          flags: ["date"],
          reasons: ["Taken years before any other photo of them."],
        },
      ],
      rejected: [],
      suggestedCutoff: { keepCount: 1, threshold: 0.6, gap: 0.6 },
    };
    const { api } = fakeApi({ getPersonReview: async () => review });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("review_person", {
      person: "person-1",
      onlyFlagged: true,
    });

    expect(text).toContain("face 2 · 2001-01-01");
    expect(text).toContain("Taken years before");
    expect(text).not.toContain("face 1 ·");
    expect(text).toContain("threshold 0.600");
  });

  it("crops view_face to the face, and names the frame of a video face", async () => {
    const extras: (Record<string, string> | undefined)[] = [];
    const { api } = fakeApi({
      getFacesForFile: async () => [
        {
          faceId: 5,
          box: { x: 0.5, y: 0.5, width: 0.1, height: 0.2 },
          personId: "person-1",
          name: "Alice",
          frameTimeMs: 1500,
        },
      ],
      fetchImage: async (_path, _height, extra) => {
        extras.push(extra);
        return { base64: "AAAA", mimeType: "image/jpeg" };
      },
    });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("view_face", { path: "/v.mp4", faceId: 5 });

    expect(text).toContain("person-1 (Alice)");
    expect(extras[0]?.t).toBe("1500");
    const [x, y, w, h] = (extras[0]?.crop ?? "").split(",").map(Number);
    expect(w).toBeCloseTo(0.22);
    expect(h).toBeCloseTo(0.44);
    expect(x).toBeCloseTo(0.39);
    expect(y).toBeCloseTo(0.28);
  });

  it("rejects faces and clears the verdict again", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const rejected = await client.call("set_face_verdicts", {
      faceIds: [3, 4],
      verdict: "rejected",
    });
    await client.call("set_face_verdicts", { faceIds: [3], verdict: "clear" });

    expect(rejected.text).toContain("Marked rejected: 2 face(s)");
    expect(actions).toEqual([
      { action: "verdict", body: { faceIds: [3, 4], verdict: "rejected" } },
      { action: "verdict", body: { faceIds: [3], verdict: null } },
    ]);
  });

  it("assigns a face to a person named by the agent", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("assign_face", { faceId: 9, toPerson: "Bob" });

    expect(actions).toEqual([
      { action: "assign-face", body: { faceId: 9, personId: "person-2" } },
    ]);
    expect(text).toBe("Face 9 is now person-2 (Bob Example).");
  });

  it("refuses an assignment with no target, or two", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const none = await client.call("assign_face", { faceId: 9 });
    const both = await client.call("assign_face", {
      faceId: 9,
      toPerson: "Bob",
      newPersonName: "Cy",
    });

    expect(none.isError).toBe(true);
    expect(both.isError).toBe(true);
    expect(actions).toEqual([]);
  });

  it("does not merge on an ambiguous name", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const { text, isError } = await client.call("merge_people", {
      into: "Bob",
      from: ["Ali"],
    });

    expect(isError).toBe(true);
    expect(text).toContain("matches more than one person");
    expect(actions).toEqual([]);
  });

  it("merges people resolved by name into the target", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    await client.call("merge_people", { into: "Bob", from: ["person-4"] });

    expect(actions).toEqual([
      {
        action: "merge",
        body: { targetClusterId: "person-2", sourceClusterIds: ["person-4"] },
      },
    ]);
  });

  it("only counts a cutoff unless told to apply it", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const dry = await client.call("apply_person_cutoff", {
      person: "Bob",
      threshold: 0.5,
    });
    await client.call("apply_person_cutoff", {
      person: "Bob",
      threshold: 0.5,
      apply: true,
    });

    expect(dry.text).toContain("Dry run: 7 face(s)");
    expect(actions.map((a) => a.body)).toEqual([
      { clusterId: "person-2", threshold: 0.5, dryRun: true },
      { clusterId: "person-2", threshold: 0.5, dryRun: false },
    ]);
  });

  it("reports the previous name when renaming", async () => {
    const { actions, peopleAction } = recordActions();
    const { api } = fakeApi({ peopleAction });
    const client = await connect(api);
    close = client.close;

    const { text } = await client.call("rename_person", {
      person: "person-2",
      name: "Robert",
    });

    expect(actions).toEqual([
      { action: "rename", body: { clusterId: "person-2", name: "Robert" } },
    ]);
    expect(text).toBe('person-2 is now "Robert" (was "Bob Example").');
  });
});
