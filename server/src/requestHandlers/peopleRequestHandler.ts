import type * as http from "http";
import { z } from "zod";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { writeJson } from "../common/writeJson.ts";
import { invalidateNamedCentroidCache } from "../people/identify/centroidCache.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";

type Request = http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;

type RouteContext = {
  req: Request;
  res: http.ServerResponse;
  url: URL;
  database: IndexDatabase;
};

// Each field carries the message its route answers with, so a client sees
// "Missing clusterId" whatever exactly was wrong with it. (A message given to a
// schema covers its checks too, but not the schemas nested inside it.) The size
// caps are far above what the UI sends; they only stop one request from asking
// the database to loop over something unbounded.
const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 200;
const MAX_TAGS = 200;
const MAX_MERGE_SOURCES = 1000;
const MAX_VERDICT_FACES = 20_000;

const clusterId = (error: string) => z.string({ error }).min(1).max(MAX_ID_LENGTH);
const faceId = (error: string) => z.number({ error }).int();

const CLUSTER_ID = "Missing clusterId";
const clusterIdBody = z.object(
  { clusterId: clusterId(CLUSTER_ID) },
  { error: CLUSTER_ID },
);

const CLUSTER_AND_FACE = "Missing clusterId or faceId";
const clusterAndFaceBody = z.object(
  {
    clusterId: clusterId(CLUSTER_AND_FACE),
    faceId: faceId(CLUSTER_AND_FACE),
    dryRun: z.unknown().optional(),
    includeCollateral: z.unknown().optional(),
  },
  { error: CLUSTER_AND_FACE },
);

const renameBody = z.object(
  {
    clusterId: clusterId(CLUSTER_ID),
    name: z
      .string({ error: "name must be a string or null" })
      .max(MAX_NAME_LENGTH)
      .nullish(),
  },
  { error: CLUSTER_ID },
);

const MERGE = "Missing targetClusterId or sourceClusterIds";
const mergeBody = z.object(
  {
    targetClusterId: clusterId(MERGE),
    sourceClusterIds: z
      .array(clusterId(MERGE), { error: MERGE })
      .max(
        MAX_MERGE_SOURCES,
        `At most ${MAX_MERGE_SOURCES} clusters can be merged at once`,
      ),
  },
  { error: MERGE },
);

/** Entries that aren't strings are dropped rather than refused, as the UI has always relied on. */
const TAGS = "Missing clusterId or tags";
const tagsBody = z.object(
  {
    clusterId: clusterId(TAGS),
    tags: z
      .array(z.unknown(), { error: TAGS })
      .max(MAX_TAGS, `At most ${MAX_TAGS} tags`)
      .transform((tags) => tags.filter((tag): tag is string => typeof tag === "string"))
      .pipe(
        z.array(
          z
            .string()
            .max(MAX_NAME_LENGTH, `A tag is longer than ${MAX_NAME_LENGTH} characters`),
        ),
      ),
  },
  { error: TAGS },
);

const FACE_ID = "Missing faceId";
const excludeFaceBody = z.object({ faceId: faceId(FACE_ID) }, { error: FACE_ID });

const cutoffBody = z.object(
  {
    clusterId: clusterId(CLUSTER_ID),
    threshold: z.number({ error: "threshold must be a number or null" }).nullable(),
    dryRun: z.unknown().optional(),
  },
  { error: CLUSTER_ID },
);

/** Ids that aren't numbers are dropped; a list with none left is refused. */
const FACE_IDS = "Missing faceIds";
const verdictBody = z.object(
  {
    faceIds: z
      .array(z.unknown(), { error: FACE_IDS })
      .max(MAX_VERDICT_FACES, `At most ${MAX_VERDICT_FACES} faces at once`)
      .transform((ids) =>
        ids.filter((id): id is number => typeof id === "number" && Number.isFinite(id)),
      )
      .pipe(z.array(z.number()).min(1, FACE_IDS)),
    verdict: z
      .enum(["confirmed", "rejected"], {
        error: "verdict must be confirmed, rejected or null",
      })
      .nullable(),
  },
  { error: FACE_IDS },
);

/** `personId` wins when it's usable, else a non-empty `name`; see the route. */
const assignFaceBody = z.object(
  {
    faceId: faceId(FACE_ID),
    personId: z.unknown().optional(),
    name: z.unknown().optional(),
  },
  { error: FACE_ID },
);

const assignTarget = ({ personId, name }: z.infer<typeof assignFaceBody>) => {
  if (typeof personId === "string" && personId && personId.length <= MAX_ID_LENGTH) {
    return { personId };
  }
  if (typeof name === "string" && name.trim() && name.length <= MAX_NAME_LENGTH)
    return { name };
  return null;
};

/** Reads `name` as an integer, or undefined when it's absent or doesn't parse. */
const intParam = (url: URL, name: string): number | undefined => {
  const parsed = Number.parseInt(url.searchParams.get(name) ?? "", 10);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const readBody = <Schema extends z.ZodType>({ req, res }: RouteContext, schema: Schema) =>
  readValidatedJson(req, res, schema, { withPath: false });

/** `{ ok: true, ...result }`, or a 404 with `notFound` when the store found nothing. */
const answer = (
  res: http.ServerResponse,
  result: object | boolean | null,
  notFound: string,
) => {
  if (!result) {
    writeJson(res, 404, { error: notFound });
    return;
  }
  writeJson(res, 200, result === true ? { ok: true } : { ok: true, ...result });
};

/** Every route, keyed by `METHOD /path`. */
const routes: Record<string, (ctx: RouteContext) => Promise<void>> = {
  // Rename a cluster; a missing or null name clears it.
  "POST /api/people/rename": async (ctx) => {
    const body = await readBody(ctx, renameBody);
    if (!body) return;
    const ok = await ctx.database.faceClusters.renameCluster(
      body.clusterId,
      body.name ?? null,
    );
    answer(ctx.res, ok, "Cluster not found");
  },

  // Merge one or more source clusters into a target.
  "POST /api/people/merge": async (ctx) => {
    const body = await readBody(ctx, mergeBody);
    if (!body) return;
    for (const sourceId of body.sourceClusterIds) {
      await ctx.database.faceClusters.mergeClusters(sourceId, body.targetClusterId);
    }
    writeJson(ctx.res, 200, { ok: true });
  },

  // Distinct tags across every person, for suggestions.
  "GET /api/people/tags": async ({ res, database }) => {
    writeJson(res, 200, { tags: await database.faceClusters.getAllPersonTags() });
  },

  // Every named person (id + name), for the fullscreen face-assign panel's
  // "type an existing name" autocomplete.
  "GET /api/people/named": async ({ res, database }) => {
    writeJson(res, 200, { people: await database.faces.listNamedPeople() });
  },

  // A few other sightings of one cluster's person, so the face-assign panel can
  // show "does this look right?" before naming/merging. `excludeFaceId`
  // (optional) omits the face the panel was opened from; `limit` (optional,
  // default 6, at most 50 in the store) caps how many come back.
  "GET /api/people/cluster-preview": async ({ res, url, database }) => {
    const id = url.searchParams.get("clusterId");
    if (!id) {
      writeJson(res, 400, { error: "Missing clusterId parameter" });
      return;
    }
    const limit = intParam(url, "limit");
    const excludeFaceId = intParam(url, "excludeFaceId");
    const faces = await database.faces.getClusterFacePreview(id, {
      ...(limit !== undefined ? { limit } : {}),
      ...(excludeFaceId !== undefined ? { excludeFaceId } : {}),
    });
    writeJson(res, 200, { faces });
  },

  // Replace a person's tag list.
  "POST /api/people/tags": async (ctx) => {
    const body = await readBody(ctx, tagsBody);
    if (!body) return;
    const ok = await ctx.database.faceClusters.setClusterTags(body.clusterId, body.tags);
    answer(ctx.res, ok, "Cluster not found");
  },

  // Remove one outlier detection from its cluster (feedback #90).
  "POST /api/people/exclude-face": async (ctx) => {
    const body = await readBody(ctx, excludeFaceBody);
    if (!body) return;
    const ok = await ctx.database.faceClusters.excludeFaceFromCluster(body.faceId);
    answer(ctx.res, ok, "Face not found or not currently clustered");
  },

  // One person's faces ordered by distance from their reference point, each
  // with its anomaly signals, plus a suggested cut line. The backing view for
  // the review UI; see indexDatabase.faceClusters.getFaceClusterReview.
  "GET /api/people/review": async ({ res, url, database }) => {
    const id = url.searchParams.get("clusterId");
    if (!id) {
      writeJson(res, 400, { error: "Missing clusterId parameter" });
      return;
    }
    const review = await database.faceClusters.getFaceClusterReview(id);
    if (!review) {
      writeJson(res, 404, { error: "Cluster not found" });
      return;
    }
    writeJson(res, 200, review);
  },

  // "This face and everything below it is not them".
  //
  // `threshold: null` clears the person's radius instead of applying one.
  // `dryRun: true` reports the count without changing anything, which is what
  // lets the UI label the button with a real number while the line is dragged.
  "POST /api/people/cutoff": async (ctx) => {
    const body = await readBody(ctx, cutoffBody);
    if (!body) return;
    const { faceClusters } = ctx.database;
    if (body.threshold === null) {
      const cleared = await faceClusters.clearFaceClusterRadius(body.clusterId);
      answer(ctx.res, cleared && { affected: 0 }, "Cluster not found");
      return;
    }
    const result = await faceClusters.applyFaceClusterCutoff(
      body.clusterId,
      body.threshold,
      {
        dryRun: body.dryRun === true,
      },
    );
    answer(ctx.res, result, "Cluster not found");
  },

  // Record (or with verdict null, withdraw) the user's judgement on specific
  // faces. Takes a list: the review UI's whole point is acting on many faces at once.
  "POST /api/people/verdict": async (ctx) => {
    const body = await readBody(ctx, verdictBody);
    if (!body) return;
    const applied = await ctx.database.faceClusters.setFaceVerdicts(
      body.faceIds,
      body.verdict,
    );
    writeJson(ctx.res, 200, { ok: true, applied });
  },

  // A dry-run library-wide repair plan. Applying a proposal is a normal /merge
  // or /cutoff call; nothing here changes state. `minWeight` is at least 2:
  // below that the scan takes in every one-face cluster and goes quadratic.
  "GET /api/people/optimize": async ({ res, url, database }) => {
    const minWeight = intParam(url, "minWeight");
    const proposals = await database.faceClusters.planFaceClusterOptimization(
      minWeight !== undefined ? { minWeight: Math.max(2, minWeight) } : {},
    );
    writeJson(res, 200, { proposals });
  },

  // --- Cluster geometry: a cluster is a centre and a distance, and these are
  // the three ways a correction changes that shape. See faceGeometry.ts.

  // Re-derive centre and radius from current members, splitting when one cap
  // cannot hold them without a rejected face.
  "POST /api/people/refit": async (ctx) => {
    const body = await readBody(ctx, clusterIdBody);
    if (!body) return;
    const result = await ctx.database.faceClusters.refitFaceCluster(body.clusterId);
    answer(ctx.res, result, "Cluster not found or has no members");
  },

  // Tighten the radius until a face falls out. `dryRun` reports the collateral
  // without acting, which is what lets the UI say "this also removes 14 others"
  // before the user commits.
  //
  // `excludable: false` means the face sits closer to the centre than members
  // being kept, so no radius removes it — the caller should fall back to
  // POST /api/people/verdict with "rejected".
  "POST /api/people/shrink-exclude": async (ctx) => {
    const body = await readBody(ctx, clusterAndFaceBody);
    if (!body) return;
    const result = await ctx.database.faceClusters.shrinkToExcludeFace(
      body.clusterId,
      body.faceId,
      {
        dryRun: body.dryRun === true,
      },
    );
    answer(ctx.res, result, "Cluster or face not found");
  },

  // Widen a cluster towards a face so it belongs, moving the centre rather than
  // inflating in place. `dryRun` lists the faces that are not this person's
  // which the widened cap would cover; `includeCollateral` takes them in as well.
  "POST /api/people/grow-include": async (ctx) => {
    const body = await readBody(ctx, clusterAndFaceBody);
    if (!body) return;
    const result = await ctx.database.faceClusters.growToIncludeFace(
      body.clusterId,
      body.faceId,
      {
        dryRun: body.dryRun === true,
        includeCollateral: body.includeCollateral === true,
      },
    );
    answer(ctx.res, result, "Cluster or face not found");
  },

  // Move one face to another person, existing (`personId`) or new (`name`).
  // The viewer's "change who this is" (feedback #160).
  "POST /api/people/assign-face": async (ctx) => {
    const body = await readBody(ctx, assignFaceBody);
    if (!body) return;
    const target = assignTarget(body);
    if (!target) {
      writeJson(ctx.res, 400, { error: "Give personId or a non-empty name" });
      return;
    }
    const result = await ctx.database.faceClusters.assignFaceToPerson(
      body.faceId,
      target,
    );
    answer(ctx.res, result, "Face or person not found");
  },

  // Give a face its own cluster under the same person. The decline path when
  // growing would have cost too much.
  "POST /api/people/new-cluster": async (ctx) => {
    const body = await readBody(ctx, clusterAndFaceBody);
    if (!body) return;
    const result = await ctx.database.faceClusters.startClusterForFace(
      body.clusterId,
      body.faceId,
    );
    answer(ctx.res, result, "Cluster or face not found");
  },

  // Detach one centroid from a named person.
  "POST /api/people/separate": async (ctx) => {
    const body = await readBody(ctx, clusterIdBody);
    if (!body) return;
    const ok = await ctx.database.faceClusters.separateCluster(body.clusterId);
    answer(ctx.res, ok, "Cluster not found or cannot be separated");
  },
};

export const peopleRequestHandler = async (
  req: Request,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Every route below renames, merges or separates a cluster, all of which
  // change which centroids belong to which name. Drop the identify endpoint's
  // TTL cache up front so a person named here is recognizable at the door on
  // the next event rather than up to a minute later.
  invalidateNamedCentroidCache();

  const key = `${req.method} ${url.pathname}`;
  const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
  if (!route) {
    writeJson(res, 404, { error: "Not found" });
    return;
  }
  await route({ req, res, url, database });
};
