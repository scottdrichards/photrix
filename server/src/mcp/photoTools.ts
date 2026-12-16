import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  viewUrl,
  type FileItem,
  type FileMetadataPatch,
  type PhotrixApi,
} from "./photrixApi.ts";
import {
  dayOf,
  errorMessage,
  errorResult,
  frameLabel,
  textResult,
} from "./toolHelpers.ts";

// One photo up close: everything the web app's info panel shows, the faces in
// it, and the panel's edits (stars, tags, caption).

const DETAIL_METADATA = [
  "mimeType",
  "dateTaken",
  "rating",
  "tags",
  "description",
  "aiDescription",
  "cameraMake",
  "cameraModel",
  "locationLatitude",
  "locationLongitude",
  "dimensionWidth",
  "dimensionHeight",
];

const tagsOf = (item: FileItem): string[] =>
  Array.isArray(item.tags)
    ? item.tags.filter((t): t is string => typeof t === "string")
    : [];

const describe = (item: FileItem): string[] => {
  const lines = [`Date taken: ${dayOf(item.dateTaken)}`];
  lines.push(
    `Rating: ${typeof item.rating === "number" && item.rating > 0 ? `${item.rating}/5` : "unrated"}`,
  );
  lines.push(`Tags: ${tagsOf(item).join(", ") || "(none)"}`);
  if (typeof item.description === "string" && item.description) {
    lines.push(`Description: ${item.description}`);
  }
  if (typeof item.aiDescription === "string" && item.aiDescription) {
    lines.push(`Automatic caption: ${item.aiDescription}`);
  }
  const camera = [item.cameraMake, item.cameraModel].filter(Boolean).join(" ");
  if (camera) lines.push(`Camera: ${camera}`);
  if (
    typeof item.locationLatitude === "number" &&
    typeof item.locationLongitude === "number"
  ) {
    lines.push(
      `Location: ${item.locationLatitude.toFixed(5)}, ${item.locationLongitude.toFixed(5)}`,
    );
  }
  if (item.dimensionWidth && item.dimensionHeight) {
    lines.push(`Size: ${item.dimensionWidth}×${item.dimensionHeight}`);
  }
  return lines;
};

export const registerPhotoTools = (server: McpServer, api: PhotrixApi): void => {
  server.registerTool(
    "get_photo_details",
    {
      title: "Photo details and faces",
      description:
        "Everything about one photo or video: date taken, rating, tags, description, camera, location, and every detected face with its faceId and who it is assigned to. Use the faceIds with view_face, assign_face or set_face_verdicts.",
      inputSchema: {
        path: z.string().describe("The photo's relativePath, e.g. '/2023/trip/img.jpg'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      try {
        const [item, faces] = await Promise.all([
          api.getFile(path, DETAIL_METADATA),
          api.getFacesForFile(path),
        ]);
        if (!item) return errorResult(`No file at ${path}.`);
        const faceLines = faces.map(
          (f) =>
            `- face ${f.faceId}: ${f.unclustered ? "not assigned to anyone" : `${f.personId}${f.name ? ` (${f.name})` : " (unnamed)"}`}${frameLabel(f.frameTimeMs)}`,
        );
        return textResult(
          [
            path,
            ...describe(item),
            `Faces: ${faces.length}`,
            ...faceLines,
            `view: ${viewUrl(path)}`,
          ].join("\n"),
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "update_photo",
    {
      title: "Edit a photo's rating, tags or description",
      description:
        "Change a photo's star rating (0 clears it), its tags, or its description, as the web app's info panel does. Fields left out stay as they are. addTags/removeTags edit the tag list; tags replaces it. The result gives the previous values, which is the undo.",
      inputSchema: {
        path: z.string().describe("The photo's relativePath."),
        rating: z.number().int().min(0).max(5).optional(),
        tags: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
        addTags: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        removeTags: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        description: z
          .string()
          .max(10_000)
          .nullable()
          .optional()
          .describe("New description; null or '' clears it."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path, rating, tags, addTags, removeTags, description }) => {
      try {
        if (tags && (addTags || removeTags)) {
          return errorResult(
            "Use tags to replace the list, or addTags/removeTags, not both.",
          );
        }
        const before = await api.getFile(path, DETAIL_METADATA);
        if (!before) return errorResult(`No file at ${path}.`);
        const oldTags = tagsOf(before);
        const patch: FileMetadataPatch = {};
        if (rating !== undefined) patch.rating = rating === 0 ? null : rating;
        if (tags) patch.tags = [...new Set(tags)];
        if (addTags || removeTags) {
          const drop = new Set(removeTags ?? []);
          patch.tags = [...new Set([...oldTags, ...(addTags ?? [])])].filter(
            (t) => !drop.has(t),
          );
        }
        if (description !== undefined) patch.description = description || null;
        if (Object.keys(patch).length === 0) return errorResult("Nothing to change.");
        await api.updateFile(path, patch);

        const changes: string[] = [];
        if ("rating" in patch) {
          changes.push(
            `rating ${patch.rating ?? "cleared"} (was ${before.rating || "unrated"})`,
          );
        }
        if (patch.tags) {
          changes.push(
            `tags ${patch.tags.join(", ") || "(none)"} (were ${oldTags.join(", ") || "none"})`,
          );
        }
        if ("description" in patch) {
          const old =
            typeof before.description === "string" && before.description
              ? before.description
              : "none";
          changes.push(
            `description ${patch.description ? `"${patch.description}"` : "cleared"} (was ${old === "none" ? old : `"${old}"`})`,
          );
        }
        return textResult(`Updated ${path}: ${changes.join("; ")}.`);
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );
};
