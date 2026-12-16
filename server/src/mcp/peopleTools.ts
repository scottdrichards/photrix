import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PhotrixApi } from "./photrixApi.ts";
import {
  dayOf,
  errorMessage,
  errorResult,
  faceCropParams,
  frameLabel,
  IMAGE_HEIGHTS,
  parseDateRange,
  resolvePersonArg,
  textResult,
} from "./toolHelpers.ts";

// The People tools: reading one person's faces closely enough to spot the ones
// that aren't them, and the corrections the web app's People pages make.
// Every write goes through the same owner-only /api/people routes the web app
// calls, so the server's own checks and limits apply.

/** Far below the server's own caps: an agent fixes faces a page at a time. */
const MAX_FACES_PER_CALL = 200;
const MAX_MERGE_SOURCES = 20;

const personArg = z
  .string()
  .min(1)
  .describe("Person id like 'person-42' (from list_people), or an unambiguous name.");
const faceIdsArg = z
  .array(z.number().int().positive())
  .min(1)
  .max(MAX_FACES_PER_CALL)
  .describe(
    `Face ids (from list_person_faces, review_person or get_photo_details), at most ${MAX_FACES_PER_CALL}.`,
  );

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const EDIT = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const similarityLabel = (similarity: number | null | undefined) =>
  typeof similarity === "number" ? ` · match ${similarity.toFixed(2)}` : "";

export const registerPeopleTools = (server: McpServer, api: PhotrixApi): void => {
  const people = () => api.listPeople(true);

  server.registerTool(
    "list_person_faces",
    {
      title: "List a person's faces",
      description:
        "List the individual faces assigned to one person, each with its faceId, the photo it is in and the date taken. Use a date range to find faces dated before someone was born, or any other period where they can't appear. Returns the person's best matches first (at most 2000 are considered), or sorted by date. The header also lists the face clusters the person is made of, for split_person_cluster.",
      inputSchema: {
        person: personArg,
        dateFrom: z
          .string()
          .optional()
          .describe("Earliest date taken (ISO, e.g. '2015-01-01')."),
        dateTo: z
          .string()
          .optional()
          .describe("Latest date taken (ISO, e.g. '2015-06-30')."),
        sort: z
          .enum(["bestMatch", "oldest", "newest"])
          .default("oldest")
          .describe("Order of the list."),
        limit: z.number().int().min(1).max(MAX_FACES_PER_CALL).default(50),
      },
      annotations: READ,
    },
    async ({ person, dateFrom, dateTo, sort, limit }) => {
      try {
        const resolved = await resolvePersonArg(people, person);
        if ("error" in resolved) return errorResult(resolved.error);
        const { range, error } = parseDateRange(dateFrom, dateTo);
        if (error) return errorResult(error);
        const { cluster } = await api.getPersonPhotos(
          resolved.id,
          range ? { dateTaken: range } : undefined,
        );
        if (!cluster) return errorResult(`No person ${resolved.id} found.`);
        const faces = [...cluster.faces];
        if (sort !== "bestMatch") {
          const at = (date: string | null | undefined) =>
            date ? Date.parse(date) : Number.POSITIVE_INFINITY;
          faces.sort((a, b) => at(a.dateTaken) - at(b.dateTaken));
          if (sort === "newest") faces.reverse();
        }
        const name = cluster.name ? ` (${cluster.name})` : " (unnamed)";
        const clusters =
          cluster.centroids.length > 1
            ? `\nMade of ${cluster.centroids.length} face clusters: ${cluster.centroids
                .map((c) => `${c.id} (${c.count})`)
                .join(", ")}.`
            : "";
        if (faces.length === 0) {
          return textResult(
            `${resolved.id}${name} has no faces${range ? " in that date range" : ""}.${clusters}`,
          );
        }
        const lines = faces
          .slice(0, limit)
          .map(
            (f) =>
              `- face ${f.faceId} · ${dayOf(f.dateTaken)} · ${f.path}${frameLabel(f.frameTimeMs)}`,
          )
          .join("\n");
        return textResult(
          `${resolved.id}${name}: ${faces.length} face(s)${range ? " in that date range" : ""}, showing ${Math.min(limit, faces.length)}.${clusters}\n${lines}\n\nview_face shows one face; set_face_verdicts or assign_face corrects it.`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "review_person",
    {
      title: "Review a person for wrong faces",
      description:
        "The web app's person review: a person's faces ordered from the best match down, each with its faceId, similarity to the person and any warning (low similarity, unusual date, location or folder). Also gives the suggested cut line, where the matches drop off. Good for finding faces that are not this person.",
      inputSchema: {
        person: personArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_FACES_PER_CALL)
          .default(40)
          .describe("How many of the weakest matches to show."),
        onlyFlagged: z
          .boolean()
          .default(false)
          .describe("Only faces with at least one warning."),
      },
      annotations: READ,
    },
    async ({ person, limit, onlyFlagged }) => {
      try {
        const resolved = await resolvePersonArg(people, person);
        if ("error" in resolved) return errorResult(resolved.error);
        const review = await api.getPersonReview(resolved.id);
        const pool = onlyFlagged
          ? review.faces.filter((f) => f.flags.length > 0)
          : review.faces;
        // Weakest last in the review; the agent wants those first.
        const weakest = [...pool].reverse().slice(0, limit);
        const lines = weakest
          .map(
            (f) =>
              `- face ${f.faceId} · ${dayOf(f.dateTaken)} · ${f.path}${frameLabel(f.frameTimeMs)}${similarityLabel(f.similarity)}${f.verdict ? ` · ${f.verdict}` : ""}${f.reasons.length ? `\n  ${f.reasons.join(" ")}` : ""}`,
          )
          .join("\n");
        const cut = review.suggestedCutoff
          ? `Suggested cut: keep the top ${review.suggestedCutoff.keepCount}, threshold ${review.suggestedCutoff.threshold.toFixed(3)} (apply_person_cutoff).`
          : "No clear cut line.";
        return textResult(
          `${review.personId}${review.name ? ` (${review.name})` : ""}: ${review.faces.length} face(s), ${review.rejected.length} already rejected. ${cut}${review.radius !== null ? ` Current threshold ${review.radius.toFixed(3)}.` : ""}\nWeakest ${weakest.length}${onlyFlagged ? " flagged" : ""}, worst first:\n${lines || "(none)"}`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "view_face",
    {
      title: "View one face",
      description:
        "Show a close crop of one detected face, to check who it is. Needs the photo's path and the faceId, both given by list_person_faces, review_person and get_photo_details.",
      inputSchema: {
        path: z.string().describe("The photo's relativePath."),
        faceId: z.number().int().positive(),
        size: z.enum(["small", "medium"]).default("small"),
      },
      annotations: READ,
    },
    async ({ path, faceId, size }) => {
      try {
        const face = (await api.getFacesForFile(path)).find((f) => f.faceId === faceId);
        if (!face) return errorResult(`Face ${faceId} is not in ${path}.`);
        const image = await api.fetchImage(
          path,
          IMAGE_HEIGHTS[size],
          faceCropParams(face),
        );
        const who = face.unclustered
          ? "not assigned to anyone"
          : `${face.personId}${face.name ? ` (${face.name})` : ""}`;
        return {
          content: [
            { type: "text" as const, text: `Face ${faceId} in ${path}: ${who}.` },
            { type: "image" as const, data: image.base64, mimeType: image.mimeType },
          ],
        };
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "suggest_people_fixes",
    {
      title: "Suggest people fixes",
      description:
        "The web app's library-wide repair plan: pairs of people who look like the same person (merge candidates) and people whose weakest faces look like they belong to someone else (tighten candidates). Changes nothing. A pair that already has two different names is usually relatives, not a duplicate.",
      inputSchema: {
        minFaces: z
          .number()
          .int()
          .min(2)
          .max(1000)
          .optional()
          .describe("Only consider people with at least this many faces."),
        limit: z.number().int().min(1).max(100).default(30),
      },
      annotations: READ,
    },
    async ({ minFaces, limit }) => {
      try {
        const { proposals } = await api.getPeopleProposals(minFaces);
        if (proposals.length === 0) return textResult("No fixes to suggest.");
        const label = (id: string, name: string | null) =>
          `${id}${name ? ` (${name})` : ""}`;
        const lines = proposals
          .slice(0, limit)
          .map((p) =>
            p.kind === "merge"
              ? `- merge ${label(p.sourceId, p.sourceName)} into ${label(p.targetId, p.targetName)} · similarity ${p.similarity.toFixed(2)}${p.nameConflict ? " · different names, check first" : ""}`
              : `- tighten ${label(p.clusterId, p.name)}: threshold ${p.threshold.toFixed(3)} drops ${p.affected} face(s)`,
          );
        return textResult(
          `${proposals.length} suggestion(s), showing ${lines.length}:\n${lines.join("\n")}\n\nNothing has changed. merge_people and apply_person_cutoff act on these.`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  // ---- Writes ----

  server.registerTool(
    "rename_person",
    {
      title: "Name or rename a person",
      description:
        "Set the name of a person (every face cluster they are made of). Pass name null to clear it. Undo by renaming back; the result gives the previous name.",
      inputSchema: {
        person: personArg,
        name: z.string().trim().min(1).max(200).nullable(),
      },
      annotations: EDIT,
    },
    async ({ person, name }) => {
      try {
        const resolved = await resolvePersonArg(people, person);
        if ("error" in resolved) return errorResult(resolved.error);
        const before = (await people()).clusters.find((c) => c.id === resolved.id)?.name;
        await api.peopleAction("rename", { clusterId: resolved.id, name });
        return textResult(
          `${resolved.id} is now ${name === null ? "unnamed" : `"${name}"`} (was ${before ? `"${before}"` : "unnamed"}).`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "merge_people",
    {
      title: "Merge people",
      description:
        "Combine people into one: every face of each `from` person becomes `into`'s. Use when two entries are the same person. The merged person keeps `into`'s name (or a source's name when `into` has none); the sources' names are dropped. Not a simple undo: split_person_cluster can detach a merged-in cluster again, but names must be set again by hand. Check with view_face first.",
      inputSchema: {
        into: personArg.describe("The person to keep."),
        from: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_MERGE_SOURCES)
          .describe(`People to merge in (ids or names), at most ${MAX_MERGE_SOURCES}.`),
      },
      annotations: { ...EDIT, destructiveHint: true, idempotentHint: false },
    },
    async ({ into, from }) => {
      try {
        const target = await resolvePersonArg(people, into);
        if ("error" in target) return errorResult(target.error);
        const sources: { id: string; label: string }[] = [];
        for (const source of from) {
          const resolved = await resolvePersonArg(people, source);
          if ("error" in resolved) return errorResult(resolved.error);
          if (resolved.id === target.id) {
            return errorResult(`${source} is the same person as ${into}.`);
          }
          sources.push(resolved);
        }
        await api.peopleAction("merge", {
          targetClusterId: target.id,
          sourceClusterIds: sources.map((s) => s.id),
        });
        return textResult(
          `Merged ${sources.map((s) => `${s.id}${s.label}`).join(", ")} into ${target.id}${target.label}.`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "split_person_cluster",
    {
      title: "Split a merged-in cluster off a person",
      description:
        "Detach one face cluster from the person it was merged into, so it becomes its own unnamed person again. The person's clusters are listed by list_person_faces. Undo with merge_people.",
      inputSchema: {
        clusterId: z
          .string()
          .regex(/^person-\d+$/)
          .describe(
            "A cluster id from list_person_faces' 'Made of' line, not the person's own id.",
          ),
      },
      annotations: EDIT,
    },
    async ({ clusterId }) => {
      try {
        await api.peopleAction("separate", { clusterId });
        return textResult(`${clusterId} is its own unnamed person again.`);
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "set_person_tags",
    {
      title: "Set a person's tags",
      description:
        "Replace the tags on a person, such as a family or group name. The result gives the previous tags.",
      inputSchema: {
        person: personArg,
        tags: z.array(z.string().trim().min(1).max(200)).max(50),
      },
      annotations: EDIT,
    },
    async ({ person, tags }) => {
      try {
        const resolved = await resolvePersonArg(people, person);
        if ("error" in resolved) return errorResult(resolved.error);
        const before =
          (await people()).clusters.find((c) => c.id === resolved.id)?.tags ?? [];
        await api.peopleAction("tags", { clusterId: resolved.id, tags });
        return textResult(
          `${resolved.id}${resolved.label} tags: ${tags.join(", ") || "(none)"} (were: ${before.join(", ") || "none"}).`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "assign_face",
    {
      title: "Say who a face is",
      description:
        "Move one face to the right person: an existing person (toPerson) or a new person with a name (newPersonName). Only that face changes. If the face already belongs to toPerson, it is confirmed as them. Undo by assigning it back.",
      inputSchema: {
        faceId: z.number().int().positive(),
        toPerson: personArg.optional(),
        newPersonName: z.string().trim().min(1).max(200).optional(),
      },
      annotations: EDIT,
    },
    async ({ faceId, toPerson, newPersonName }) => {
      try {
        if (Boolean(toPerson) === Boolean(newPersonName)) {
          return errorResult("Give exactly one of toPerson or newPersonName.");
        }
        let target: { personId: string } | { name: string };
        if (toPerson) {
          const resolved = await resolvePersonArg(people, toPerson);
          if ("error" in resolved) return errorResult(resolved.error);
          target = { personId: resolved.id };
        } else {
          target = { name: newPersonName! };
        }
        const result = await api.peopleAction<{ personId: string; name: string | null }>(
          "assign-face",
          { faceId, ...target },
        );
        return textResult(
          `Face ${faceId} is now ${result.personId}${result.name ? ` (${result.name})` : ""}.`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "set_face_verdicts",
    {
      title: "Confirm or reject faces",
      description:
        "Record a judgement on faces in their current person. 'rejected' says the face is not that person: it leaves them and stays out. 'confirmed' says it is them, which also steers future clustering. 'clear' withdraws an earlier verdict (the undo). Use assign_face instead when you know who the face really is.",
      inputSchema: {
        faceIds: faceIdsArg,
        verdict: z.enum(["confirmed", "rejected", "clear"]),
      },
      annotations: EDIT,
    },
    async ({ faceIds, verdict }) => {
      try {
        const { applied } = await api.peopleAction<{ applied: number }>("verdict", {
          faceIds,
          verdict: verdict === "clear" ? null : verdict,
        });
        const skipped = faceIds.length - applied;
        return textResult(
          `${verdict === "clear" ? "Cleared the verdict on" : `Marked ${verdict}:`} ${applied} face(s).${skipped > 0 ? ` ${skipped} were skipped (not in any person).` : ""}`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "apply_person_cutoff",
    {
      title: "Cut a person's weakest faces",
      description:
        "Remove every face of a person whose similarity is below a threshold (from review_person's suggested cut), and keep such faces out from now on. Runs as a dry run that only counts the faces unless apply is true. threshold null removes the person's threshold, which is the undo.",
      inputSchema: {
        person: personArg,
        threshold: z.number().min(-1).max(1).nullable(),
        apply: z
          .boolean()
          .default(false)
          .describe("false (default) only reports how many faces would go."),
      },
      annotations: { ...EDIT, destructiveHint: true },
    },
    async ({ person, threshold, apply }) => {
      try {
        const resolved = await resolvePersonArg(people, person);
        if ("error" in resolved) return errorResult(resolved.error);
        if (threshold === null) {
          await api.peopleAction("cutoff", { clusterId: resolved.id, threshold: null });
          return textResult(`Cleared the threshold on ${resolved.id}${resolved.label}.`);
        }
        const result = await api.peopleAction<{ affected?: number }>("cutoff", {
          clusterId: resolved.id,
          threshold,
          dryRun: !apply,
        });
        const count = result.affected ?? 0;
        return textResult(
          apply
            ? `Removed ${count} face(s) below ${threshold} from ${resolved.id}${resolved.label}.`
            : `Dry run: ${count} face(s) of ${resolved.id}${resolved.label} are below ${threshold}. Nothing changed; call again with apply: true to remove them.`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );
};
