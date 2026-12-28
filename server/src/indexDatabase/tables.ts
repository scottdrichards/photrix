export type TableColumn = {
  name: string;
  type: string;
  mustHaveValue?: boolean;
  default?: string | number | boolean | null;
  isPrimaryKey?: boolean;
  indexExpression?: true | string;
};

export type TableDefinition = {
  columns: TableColumn[];
  compositeIndexes: Array<{
    name: string;
    expression: string;
    unique?: boolean;
    where?: string;
  }>;
};

export const tables = {
  files: {
    columns: [
      { name: "folder", type: "TEXT", mustHaveValue: false, indexExpression: true },
      { name: "fileName", type: "TEXT", mustHaveValue: false },
      { name: "mimeType", type: "TEXT", indexExpression: true },
      { name: "sizeInBytes", type: "INTEGER" },
      { name: "created", type: "INTEGER" },
      // Indexed, like hashErrorAt, for the periodic rescan's look at files that
      // may have been read mid-copy (fileStore.getFilesPossiblyReadMidWrite).
      { name: "modified", type: "INTEGER", indexExpression: true },
      { name: "dateTaken", type: "INTEGER" },
      // Minutes east of UTC at capture, when the file records it. dateTaken is
      // local wall-clock time stored as if UTC; minus this it is the true instant.
      { name: "dateTakenOffset", type: "INTEGER" },
      { name: "dimensionsWidth", type: "INTEGER" },
      { name: "dimensionsHeight", type: "INTEGER" },
      { name: "locationLatitude", type: "REAL" },
      { name: "locationLongitude", type: "REAL" },
      { name: "locationAltitude", type: "REAL" },
      // indexExpression on cameraMake/cameraModel/lens: the filter panel's
      // suggestions dropdown runs SELECT DISTINCT .../GROUP BY over these
      // columns, and without an index that's a full `files` scan — every row
      // fetched drags its ~4-32 KB imageEmbedding/audioEmbedding BLOB pages
      // along (same drag pattern as dateTaken_range/by_file_v5). Measured
      // ~29s -> a few ms over 191k rows. A single-column index still lets
      // SQLite answer the DISTINCT/GROUP BY as an index-only scan even though
      // the `LIKE '%term%'` predicate itself can't seek the index (leading
      // wildcard) — it just avoids ever touching the main table row.
      { name: "cameraMake", type: "TEXT", indexExpression: true },
      { name: "cameraModel", type: "TEXT", indexExpression: true },
      // Camera firmware, OS version, editor or encoder that wrote the file.
      { name: "software", type: "TEXT" },
      { name: "exposureTime", type: "REAL" },
      { name: "aperture", type: "REAL" },
      { name: "iso", type: "INTEGER" },
      { name: "focalLength", type: "TEXT" },
      { name: "lens", type: "TEXT", indexExpression: true },
      // Decoded from the EXIF Flash bitmask's low bit: 1 = flash fired, 0 = did not.
      { name: "flash", type: "INTEGER" },
      // Decoded EXIF WhiteBalance enum, e.g. "Auto" / "Manual".
      { name: "whiteBalance", type: "TEXT" },
      // EXIF SubjectDistance in meters.
      { name: "subjectDistance", type: "REAL" },
      { name: "duration", type: "REAL" },
      { name: "framerate", type: "REAL" },
      { name: "videoCodec", type: "TEXT" },
      { name: "audioCodec", type: "TEXT" },
      { name: "rating", type: "INTEGER", indexExpression: true },
      { name: "tags", type: "TEXT" },
      { name: "editAdj", type: "TEXT" },
      // Set to a timestamp when the user edits rating/tags in-app (DB-only; the
      // original files stay read-only). A future writeback task can find these
      // rows (userMetadataDirtyAt IS NOT NULL) and, if ever desired, persist the
      // edits into the file's own metadata, then clear this back to NULL.
      { name: "userMetadataDirtyAt", type: "INTEGER", indexExpression: true },
      { name: "personInImage", type: "TEXT" },
      { name: "regions", type: "TEXT" },
      { name: "orientation", type: "INTEGER" },
      { name: "livePhotoVideoFileName", type: "TEXT" },
      { name: "embeddedVideoLength", type: "INTEGER" },
      // 1 = a screenshot or screen recording, 0 = not; NULL = never classified
      // (treat as 0). Set by the EXIF pass from the file name and iOS's
      // "Screenshot" marker (fileHandling/screenCapture.ts). Indexed because
      // the screensaver and day-photo pickers filter on it.
      { name: "isScreenCapture", type: "INTEGER", indexExpression: true },
      // Human-authored caption. Seeded from the file's embedded caption (EXIF
      // ImageDescription / IPTC Caption-Abstract / XMP dc:description) on first
      // EXIF scan; editable in-app thereafter via PATCH /api/files (same
      // DB-only-overlay pattern as `rating`/`tags` — the file itself is never
      // written). Distinct from the AI-generated `aiDescription`.
      { name: "description", type: "TEXT" },
      { name: "aiDescription", type: "TEXT" },
      { name: "aiTags", type: "TEXT" },
      // Nearest city, state and country of a geotagged file, as words the
      // names-and-tags search matches (feedback #203). NULL = not looked up
      // yet, "" = looked up, no city nearby. See places/placeNames.ts.
      { name: "placeText", type: "TEXT" },
      // Whole-photo quality aggregate, 0..1, derived from this file's *scored*
      // faces' smileScore/eyesOpenScore/focusScore/exposureScore (see
      // faceDetection/photoQuality.ts — worst-face-wins, not an average, so a
      // group photo with one bad face reads as a bad photo). Recomputed
      // in-place whenever face attributes for this file are written (initial
      // detection or the attribute backfill), so it never needs its own
      // pipeline pass. NULL means "no signal yet" (no faces detected, or none
      // scored) — never treat NULL as "bad quality". Photos with no faces at
      // all are intentionally left NULL rather than scored from whole-frame
      // sharpness/exposure, which no part of this codebase currently derives
      // (see photoQuality.ts's doc comment for why that was scoped out).
      { name: "photoQualityScore", type: "REAL", indexExpression: true },
      // Content fingerprints (pipeline/processFileHashes.ts), how a file is
      // recognised after its path changes. quickHash is SHA-256 over the size and
      // three 64 KB samples: cheap, and only ever a candidate. fullHash is
      // SHA-256 of every byte and is what confirms a match. hashedSize and
      // hashedModified are the file's size and mtime (ms) when hashed, so a hash
      // is never trusted for bytes that have changed since. hashErrorAt marks a
      // file that could not be hashed (gone, unreadable, changed mid-read) so the
      // queue moves past it; a re-sync clears all six.
      { name: "quickHash", type: "TEXT" },
      { name: "fullHash", type: "TEXT" },
      { name: "hashedSize", type: "INTEGER" },
      { name: "hashedModified", type: "INTEGER" },
      { name: "hashErrorAt", type: "INTEGER", indexExpression: true },
      { name: "infoProcessedAt", type: "INTEGER", indexExpression: true },
      { name: "exifProcessedAt", type: "INTEGER", indexExpression: true },
      { name: "imageVariantsGeneratedAt", type: "INTEGER", indexExpression: true },
      { name: "hlsGeneratedAt", type: "INTEGER", indexExpression: true },
      { name: "facesProcessedAt", type: "INTEGER", indexExpression: true },
      { name: "facesLastErrorAt", type: "INTEGER", indexExpression: true },
      // NOTE: the imageEmbedding/audioEmbedding BLOBs themselves live in
      // `fileEmbeddings`, not here — see that table for why. The *ProcessedAt /
      // *ErrorAt pipeline markers stay on `files` because every task-queue query
      // filters on them and none of them need the vector.
      { name: "embeddingProcessedAt", type: "INTEGER", indexExpression: true },
      { name: "embeddingErrorAt", type: "INTEGER", indexExpression: true },
      { name: "analysisDecodeErrorAt", type: "INTEGER", indexExpression: true },
      { name: "audioTranscript", type: "TEXT" },
      { name: "audioTranscribedAt", type: "INTEGER", indexExpression: true },
      { name: "audioTranscribeErrorAt", type: "INTEGER", indexExpression: true },
      { name: "audioEmbeddingProcessedAt", type: "INTEGER", indexExpression: true },
      { name: "audioEmbeddingErrorAt", type: "INTEGER", indexExpression: true },
      // Persistent "same moment" burst/near-duplicate cluster assignment (see
      // momentClusterEngine.ts / processMomentClustering.ts). NULL means "not in
      // a cluster" — either never evaluated, or evaluated and found to stand
      // alone. Unlike faces.clusterId, a photo with no visually-similar temporal
      // neighbor simply never gets one; there is no "unclusterable" sentinel.
      { name: "momentClusterId", type: "INTEGER", indexExpression: true },
      // 1 when this file is the chosen representative of its momentClusterId
      // (the one the collapsed gallery view shows). Exactly one member per
      // cluster should carry this; see indexDatabase.moments.setMomentClusterRepresentative.
      { name: "momentClusterRepresentative", type: "INTEGER", default: 0 },
      // Laplacian-variance blur/sharpness score (see imageProcessing/sharpness.ts),
      // computed once by the moment-clustering task and stored so representative
      // re-selection (e.g. after a manual override is cleared) never re-decodes
      // the image. NULL means "not computed" (never treat as blurry). Not scaled
      // 0..1 — see sharpness.ts for why — so cross-cluster comparison is invalid,
      // only within-cluster min-max normalization (done at read time) is.
      { name: "sharpnessScore", type: "REAL" },
      // Pipeline marker / backlog queue column for the moment-clustering task,
      // same role as facesProcessedAt. Set once a file's clustering decision
      // (join an existing chain, start one, or stand alone) has been made and
      // persisted, regardless of outcome.
      { name: "momentClusterProcessedAt", type: "INTEGER", indexExpression: true },
    ],
    compositeIndexes: [
      {
        name: "idx_files_path",
        expression: "folder, fileName",
        unique: true,
      },
      {
        name: "needing_quick_hash",
        expression: "folder, fileName",
        where: "quickHash IS NULL AND hashErrorAt IS NULL",
      },
      {
        name: "needing_full_hash",
        expression: "folder, fileName",
        where: "fullHash IS NULL AND quickHash IS NOT NULL AND hashErrorAt IS NULL",
      },
      {
        // Candidate lookup when a new path might be a moved file.
        name: "by_quick_hash",
        expression: "sizeInBytes, quickHash",
        where: "quickHash IS NOT NULL",
      },
      {
        name: "by_full_hash",
        expression: "fullHash",
        where: "fullHash IS NOT NULL",
      },
      {
        // Drives the moment-clustering backfill's "next unprocessed images in
        // capture-time order" query — the scan has to walk dateTaken order to
        // chain temporally-adjacent photos, so dateTaken is in the index rather
        // than just the boolean marker.
        name: "needing_moment_clustering",
        expression: "dateTaken, folder, fileName",
        where:
          "mimeType LIKE 'image/%' AND momentClusterProcessedAt IS NULL AND dateTaken IS NOT NULL",
      },
      {
        // Serves both the collapse-to-representative default gallery filter
        // (momentClusterId IS NULL OR momentClusterRepresentative = 1) and the
        // "members of this cluster" expansion query.
        name: "by_moment_cluster",
        expression: "momentClusterId, momentClusterRepresentative",
        where: "momentClusterId IS NOT NULL",
      },
      {
        name: "idx_images_needing_conversion",
        expression: "mimeType, imageVariantsGeneratedAt, infoProcessedAt",
        where:
          "mimeType LIKE 'image/%' AND imageVariantsGeneratedAt IS NULL AND infoProcessedAt IS NOT NULL",
      },
      {
        name: "idx_videos_needing_hls",
        expression: "mimeType, hlsGeneratedAt, exifProcessedAt",
        where:
          "mimeType LIKE 'video/%' AND hlsGeneratedAt IS NULL AND exifProcessedAt IS NOT NULL",
      },
      {
        // Renamed from idx_images_needing_faces to add the analysisDecodeErrorAt
        // exclusion — prepareTables drops the old index and creates this one.
        name: "idx_images_needing_faces_v2",
        expression: "mimeType, facesProcessedAt",
        where:
          "mimeType LIKE 'image/%' AND facesProcessedAt IS NULL AND analysisDecodeErrorAt IS NULL",
      },
      {
        // Lets the video queue skip a Live Photo's movie half with one probe
        // ("is any still in this folder paired with this file?") instead of a
        // scan of every file per video. Only paired stills are in it.
        name: "live_photo_pairs",
        expression: "folder, livePhotoVideoFileName",
        where: "livePhotoVideoFileName IS NOT NULL",
      },
      {
        // The video face-detection queue (see processVideoFaceAnalysis.ts).
        // Partial, so it shrinks to nothing as the backlog drains.
        name: "idx_videos_needing_faces",
        expression: "dateTaken, folder, fileName",
        where:
          "mimeType LIKE 'video/%' AND facesProcessedAt IS NULL AND analysisDecodeErrorAt IS NULL",
      },
      {
        // Covering index for getDateRange/getDateHistogram: MIN/MAX and the
        // per-bucket GROUP BY run over dateTaken while the trailing
        // folder/fileName let filter EXISTS probes (which correlate on those
        // columns) stay inside the index. Without them each of the ~190k rows
        // is fetched to read folder/fileName, dragging the image/audio
        // embedding BLOB pages along (measured 6.8s vs 0.1s for the date-range
        // query under a face filter). Replaces the old single-column
        // idx_files_dateTaken, which prepareTables drops automatically.
        name: "dateTaken_range",
        expression: "dateTaken, folder, fileName",
      },
      {
        // Covering index for queryGeoClusters (the map view). Every column the
        // clustering query touches lives here, so the bucket GROUP BY is an
        // index-only walk instead of a full `files` scan that drags each row's
        // image/audio embedding BLOB pages along — the same hazard dateTaken_range
        // exists to avoid. Measured cold on the 191k-row library: 15.1s -> 0.2s
        // for an unbounded (root) load, 711ms -> ~1ms for a bounded viewport,
        // which is what every pan and zoom pays. Partial on the location columns
        // because only ~27% of rows are geotagged, keeping it at ~5 MB.
        name: "geo_clusters",
        expression:
          "locationLatitude, locationLongitude, dateTaken, created, modified, folder, fileName",
        where: "locationLatitude IS NOT NULL AND locationLongitude IS NOT NULL",
      },
      {
        // Serves the default library ordering. The folder/fileName tiebreakers are
        // part of the index so `ORDER BY COALESCE(...) DESC, folder, fileName LIMIT N`
        // is satisfied by an index walk — no full scan + temp B-tree sort.
        //
        // Renamed from `sort_date` (which was a single-expression index): the index
        // names are stable keys, so bumping the name lets prepareTables drop the old
        // index and build this wider one. Plain `CREATE INDEX IF NOT EXISTS` under
        // the same name would have left the old definition in place.
        name: "sort_date_v2",
        expression: "COALESCE(dateTaken, created, modified) DESC, folder, fileName",
      },
    ],
  },
  faces: {
    columns: [
      { name: "id", type: "INTEGER", isPrimaryKey: true },
      { name: "folder", type: "TEXT" },
      { name: "fileName", type: "TEXT" },
      { name: "boxX", type: "REAL" },
      { name: "boxY", type: "REAL" },
      { name: "boxWidth", type: "REAL" },
      { name: "boxHeight", type: "REAL" },
      { name: "confidence", type: "REAL" },
      // The embedding BLOB lives in `faceEmbeddings`. A face row without it is
      // ~100 bytes and fits inline in a page; with it, every row spilled to
      // overflow pages, which is what the wide covering indexes below exist to
      // work around.
      { name: "personId", type: "INTEGER", indexExpression: true },
      { name: "detectedAt", type: "INTEGER" },
      // Persistent cluster assignment (see faceClusterEngine.ts). NULL means
      // "not yet assigned" — the clustering backfill task picks those up.
      { name: "clusterId", type: "INTEGER" },
      // Cosine similarity to the cluster centroid at assignment time. Lets the
      // People queries pick representatives and order faces without reading
      // embedding BLOBs.
      { name: "clusterSimilarity", type: "REAL" },
      // "Photo ready" attributes, each 0..1, all derived per face during image
      // analysis (see python/face_attributes.py). NULL means *unknown* — the
      // face predates the feature, or the attribute could not be judged (a
      // profile view tells you nothing about eye openness, a 30-pixel face
      // nothing about sharpness). Filters must never silently read NULL as a
      // failing score.
      { name: "smileScore", type: "REAL" },
      { name: "eyesOpenScore", type: "REAL" },
      { name: "focusScore", type: "REAL" },
      { name: "exposureScore", type: "REAL" },
      // Version of the attribute derivation that produced the four scores
      // above, or NULL for "never scored". This column *is* the backfill queue:
      // the attribute task claims NULL rows, and improving the algorithm is a
      // constant bump plus a one-time reset of rows below it (see
      // resetStaleFaceAttributes). Stamped even when every score came back
      // unknown, so an unjudgeable face is not retried forever.
      { name: "faceAttrVersion", type: "INTEGER" },
      // Video faces only: the offset into the video (ms from the start) of the
      // frame this face was detected on. The box is normalized against that
      // upright frame. NULL for every still photo. Face crops of a video face
      // need it, because a crop of a video is a crop of one of its frames.
      { name: "frameTimeMs", type: "INTEGER" },
    ],
    compositeIndexes: [
      {
        // Trailing clusterId makes the face-cluster filter's correlated EXISTS
        // (folder = ? AND fileName = ? AND clusterId = ?) an index-only probe.
        // Without clusterId in the index SQLite fetches each matching face row
        // to read clusterId, dragging a ~4 KB embedding BLOB page per row — the
        // difference between ~28s and sub-second on the whole library. The
        // (folder, fileName) prefix still serves plain per-file lookups.
        //
        // clusterSimilarity and id make the index cover the filtered People
        // queries too: queryFaceClusters/getFaceClusterDetail join the filtered
        // file set to faces and read those two columns, so with them in the
        // index the whole join is index-only (measured ~14s -> ~0.2s under a
        // face filter; without them every joined face row is fetched, dragging
        // its embedding BLOB pages).
        //
        // The four attribute scores are appended for the same reason: the
        // "photo ready" filter adds predicates on them *inside* the correlated
        // EXISTS, and any column it reads that isn't in the index turns the
        // index-only probe back into a row fetch — which is precisely the
        // embedding-BLOB drag this index exists to avoid. They cost ~1 byte per
        // face while NULL and 8 once scored.
        //
        // boxHeight is there for the people filter's Only mode, which lets a
        // much smaller face than the picked people's pass as background.
        //
        // Renamed from `by_file_v4` (itself from `by_file_v3` and `by_file_v2`)
        // so prepareTables drops the old index and rebuilds this wider one —
        // CREATE INDEX IF NOT EXISTS won't widen an index that already exists
        // under the same name.
        name: "by_file_v5",
        expression:
          "folder, fileName, clusterId, clusterSimilarity, id, smileScore, eyesOpenScore, focusScore, exposureScore, boxHeight",
      },
      {
        // Drives the attribute backfill's "next files with unscored faces"
        // query. Partial, so it covers only outstanding work and shrinks to
        // nothing as the backfill completes; ordered by (folder, fileName) so
        // `SELECT DISTINCT folder, fileName ... LIMIT n` is an index walk that
        // stops at n rather than grouping the whole table.
        name: "needing_attributes",
        expression: "folder, fileName",
        where: "faceAttrVersion IS NULL",
      },
      {
        // Serves the clustering backfill's "next unassigned faces, best
        // detections first" query without scanning assigned rows.
        // The old predicate also required LENGTH(embedding) > 0, which is no
        // longer expressible here now that the vector lives in another table
        // (partial-index predicates can't reference one). It isn't needed: the
        // migration stamps every face with no decodable embedding as
        // UNCLUSTERABLE_CLUSTER_ID, and detectFaces does the same for new ones,
        // so "clusterId IS NULL" already excludes them.
        //
        // Renamed from `needing_cluster` (same reason as `by_file_v5` above):
        // CREATE INDEX IF NOT EXISTS won't rebuild an index that already exists
        // under the same name, so the old `LENGTH(embedding) > 0` predicate
        // would survive on disk and block the later DROP COLUMN embedding.
        name: "needing_cluster_v2",
        expression: "confidence DESC",
        where: "clusterId IS NULL",
      },
      {
        // Covering index for the People queries: the per-cluster COUNT +
        // MAX(clusterSimilarity) aggregation and the similarity-ordered detail
        // listing run entirely inside this index. Without it the aggregation
        // fetches every face row — and each row fetch drags a ~4 KB embedding
        // BLOB page off disk (measured 4.8s vs 0.1s over 316k faces).
        name: "by_cluster",
        expression: "clusterId, clusterSimilarity DESC, id",
        where: "clusterId > 0",
      },
    ],
  },
  /**
   * Face recognition vectors, one row per face that has a decodable embedding.
   *
   * Split out of `faces` because SQLite stores rows in a B-tree keyed by rowid:
   * a 4 KB embedding inline meant every `faces` row spilled onto overflow pages,
   * so *any* query that fetched a face row — even one reading only clusterId —
   * paid for the vector. That is the "BLOB drag" the wide covering indexes on
   * `faces` were built to dodge. With the vector out of the row, a face row is
   * ~100 bytes and fits in a single page.
   *
   * Absence of a row means "no usable embedding"; such faces are stamped
   * UNCLUSTERABLE_CLUSTER_ID in `faces.clusterId` rather than tracked here.
   */
  faceEmbeddings: {
    columns: [
      { name: "faceId", type: "INTEGER", isPrimaryKey: true },
      // int8-quantized unit vector — see indexDatabase/embeddingCodec.ts.
      { name: "embedding", type: "BLOB" },
    ],
    compositeIndexes: [],
  },
  /**
   * When each video face's person is on screen: one row per stretch, in ms from
   * the start of the video. Only video faces have rows; a still has no time.
   *
   * Kept beside `faces` rather than in it, like `faceEmbeddings`, so nothing
   * that reads face rows pays for it. Keyed by face, so it follows the face
   * through clustering, naming and merges with no bookkeeping: "when is this
   * person on screen" is a join from whatever face query already ran. Every
   * face delete removes these rows too (see `deleteFacesStatements`).
   */
  faceAppearances: {
    columns: [
      { name: "faceId", type: "INTEGER", isPrimaryKey: true },
      { name: "startMs", type: "INTEGER", isPrimaryKey: true },
      { name: "endMs", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  /**
   * CLIP image and audio vectors, one row per file that has at least one.
   *
   * Same reasoning as `faceEmbeddings`: the two 2 KB BLOBs inline pushed every
   * `files` row past the page size, so grid listings and the filter panel's
   * DISTINCT queries dragged vector pages they never read. Keyed by
   * (folder, fileName) to match `files`' own unique key, so writes can upsert
   * without a lookup and moveFile can carry embeddings across a rename.
   */
  fileEmbeddings: {
    columns: [
      { name: "folder", type: "TEXT", isPrimaryKey: true },
      { name: "fileName", type: "TEXT", isPrimaryKey: true },
      // Both int8-quantized unit vectors — see indexDatabase/embeddingCodec.ts.
      { name: "imageEmbedding", type: "BLOB" },
      { name: "audioEmbedding", type: "BLOB" },
      // A video's sampled frames, each with its time, so CLIP search finds the
      // moment that matches (feedback #150). See videoFrameEmbeddingCodec.ts.
      { name: "videoFrameEmbeddings", type: "BLOB" },
    ],
    compositeIndexes: [],
  },
  /**
   * Files that can't be decoded, with the size and mtime they had then. Its own
   * table because it must survive a rollback; see unreadableFileStore.ts.
   */
  unreadableFiles: {
    columns: [
      { name: "folder", type: "TEXT", isPrimaryKey: true },
      { name: "fileName", type: "TEXT", isPrimaryKey: true },
      { name: "sizeInBytes", type: "INTEGER" },
      { name: "mtimeMs", type: "INTEGER" },
      { name: "reason", type: "TEXT" },
      { name: "contains", type: "TEXT" },
      { name: "failedAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  faceClusters: {
    columns: [
      { name: "id", type: "INTEGER", isPrimaryKey: true },
      // Unnormalized running mean of the member faces' unit embedding vectors,
      // serialized as Float32 (the face model itself only produces 32-bit
      // precision). Normalizing this gives the cluster centroid.
      { name: "centroid", type: "BLOB" },
      // Number of vectors folded into `centroid` — the divisor for the running
      // mean. Deliberately not reconciled with live face counts (see
      // faceClusterEngine.ts); displayed counts always come from GROUP BY.
      { name: "weight", type: "INTEGER" },
      // The similarity threshold the assignments were computed with. If the
      // code's threshold constant changes, existing assignments are invalid and
      // the engine resets them for the backfill to redo.
      { name: "threshold", type: "REAL" },
      { name: "updatedAt", type: "INTEGER" },
      // The `weight` value at the last time member faces' stored
      // `clusterSimilarity` was recomputed against this centroid. Assignment
      // writes each similarity relative to the centroid *as it was when the
      // face joined*, so the seed (stored as 1.0) and early joiners keep
      // inflated scores as the running mean drifts. The background refresh
      // (see faceClusterEngine.refreshStaleClusterSimilarities) rescoring
      // members against the current centroid advances this so the People tab's
      // MAX(clusterSimilarity) representative tracks the real centroid. Default
      // 0 makes every pre-existing cluster eligible on first pass.
      { name: "similarityRefreshedWeight", type: "INTEGER", default: 0 },
      // User-assigned display name for this cluster.
      { name: "name", type: "TEXT" },
      // When set, this centroid belongs to the named/merged person rooted at
      // `personId`. Unadopted centroids keep this NULL.
      { name: "personId", type: "INTEGER", indexExpression: true },
      // JSON array of user-assigned tag strings (e.g. ["Richards Family"]),
      // same encoding as `files.tags`/`files.aiTags` — see filterToSQL.ts's
      // `stringArrayJsonFields`. Stored only on the person root row (the same
      // row `name` lives on, id = COALESCE(personId, id)); non-root member
      // clusters keep this NULL. NULL and "[]" both mean "no tags".
      { name: "tags", type: "TEXT" },
      // Per-person similarity floor set from the review UI's cutoff (see
      // faceReview.ts). A face below it is not allowed to join this cluster
      // even when it clears the global clustering threshold, which is what
      // makes "these and everything below them are not this person" stick
      // rather than being re-made on the next scan. NULL means no floor.
      // Written to every centroid belonging to the person, not just the root,
      // because the gate is applied by FaceClusterEngine per *cluster* — it
      // has no person-level view at assignment time.
      { name: "radius", type: "REAL" },
      // Centroid of this cluster's user-*confirmed* faces only, Float32, unit
      // length (see faceClusterEngine.recomputeAnchor). The running `centroid`
      // above is a mean over every member, intruders included, so it is the
      // wrong thing to measure "does this face belong" against — the outliers
      // have already dragged it towards themselves. The anchor is the one
      // reference point the user has personally vouched for. NULL until enough
      // faces are confirmed (FACE_ANCHOR_MIN_CONFIRMED).
      { name: "anchorCentroid", type: "BLOB" },
      // Number of confirmed faces folded into `anchorCentroid`; 0/NULL when
      // there is no anchor.
      { name: "anchorCount", type: "INTEGER", default: 0 },
    ],
    compositeIndexes: [],
  },
  faceClusterMerges: {
    columns: [
      { name: "sourceClusterId", type: "INTEGER", isPrimaryKey: true },
      { name: "targetClusterId", type: "INTEGER" },
      { name: "sourceCount", type: "INTEGER" },
      { name: "sourceName", type: "TEXT" },
      { name: "mergedAt", type: "INTEGER" },
    ],
    compositeIndexes: [
      {
        name: "by_target",
        expression: "targetClusterId, mergedAt DESC",
      },
    ],
  },
  /**
   * One row per face the user has personally ruled on — the supervision layer
   * over automatic clustering. Supersedes the old write-only `faceExclusions`
   * table (migrated in by migrateFaceVerdicts.ts).
   *
   * Two-sided on purpose. A pure exclusion list can only ever say "not this
   * one", so it stays a growing pile of corrections that the next re-cluster
   * silently undoes and that never makes the clustering itself any better. A
   * verdict table also records the *positive* judgement, and that turns the
   * same rows into something load-bearing:
   *
   * - `confirmed` faces define the person's anchor centroid
   *   (`faceClusters.anchorCentroid`), which is the reference every review
   *   distance is measured against.
   * - `confirmed` also overrides a cutoff, so raising a person's radius can
   *   never throw away a face the user has already vouched for.
   * - both verdicts are re-applied after a full re-cluster
   *   (reapplyFaceVerdicts), closing the gap where changing
   *   FACE_CLUSTER_SIMILARITY_THRESHOLD un-did every manual exclusion.
   *
   * `personId` is the cluster the verdict was made *about*, resolved to the
   * person root at write time, so a later merge doesn't strand the row against
   * a centroid id that no longer means anything on its own.
   */
  faceVerdicts: {
    columns: [
      { name: "faceId", type: "INTEGER", isPrimaryKey: true },
      { name: "personId", type: "INTEGER", indexExpression: true },
      // "confirmed" | "rejected".
      { name: "verdict", type: "TEXT" },
      { name: "decidedAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  /**
   * One row per moment cluster (burst / near-duplicate group). Mirrors
   * `faceClusters` in shape — a running centroid + weight so restarting the
   * background task can resume a chain without re-scanning every prior member
   * — but far simpler: no name/personId/merge machinery, since these clusters
   * are never user-named, only shown as a stack.
   */
  momentClusters: {
    columns: [
      { name: "id", type: "INTEGER", isPrimaryKey: true },
      // Unnormalized running mean of member photos' unit CLIP image embeddings,
      // Float32 (see momentClusterEngine.ts's centroidSimilarity/foldIntoCentroid).
      { name: "centroid", type: "BLOB" },
      { name: "weight", type: "INTEGER" },
      { name: "createdAt", type: "INTEGER" },
      { name: "updatedAt", type: "INTEGER" },
      // Set once a user manually picks a representative (see
      // setMomentClusterRepresentative's `pinned` argument) so the automatic
      // sharpness/quality re-scoring on later joins never overwrites their
      // choice.
      { name: "representativePinned", type: "INTEGER", default: 0 },
    ],
    compositeIndexes: [],
  },
  audioSegments: {
    columns: [
      { name: "id", type: "INTEGER", isPrimaryKey: true },
      { name: "folder", type: "TEXT" },
      { name: "fileName", type: "TEXT" },
      { name: "startTime", type: "REAL" },
      { name: "endTime", type: "REAL" },
      { name: "text", type: "TEXT" },
    ],
    compositeIndexes: [
      {
        name: "by_file",
        expression: "folder, fileName",
      },
    ],
  },
  auth_sessions: {
    columns: [
      { name: "token", type: "TEXT", isPrimaryKey: true },
      { name: "username", type: "TEXT" },
      { name: "createdAt", type: "INTEGER" },
      // Best-effort client address at login time (X-Forwarded-For's first hop
      // behind a reverse proxy, else the raw socket address). Used to show a
      // coarse "local network vs internet" hint per session in account settings.
      { name: "ip", type: "TEXT" },
      // Refreshed (throttled) whenever the session authenticates a request, so
      // stale-but-never-revoked sessions can be told apart from active ones.
      { name: "lastSeenAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  webauthn_credentials: {
    columns: [
      { name: "credentialId", type: "TEXT", isPrimaryKey: true },
      { name: "username", type: "TEXT", indexExpression: true },
      { name: "publicKey", type: "TEXT" },
      { name: "counter", type: "INTEGER" },
      { name: "transports", type: "TEXT" },
      { name: "name", type: "TEXT" },
      { name: "createdAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  // Personal, long-lived API tokens ("MCP keys") a user mints to authenticate
  // remote agents. Distinct from short-lived interactive auth_sessions.
  api_tokens: {
    columns: [
      { name: "token", type: "TEXT", isPrimaryKey: true },
      { name: "username", type: "TEXT", indexExpression: true },
      { name: "name", type: "TEXT" },
      { name: "createdAt", type: "INTEGER" },
      { name: "lastUsedAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  // Tracks issued stateless share tokens so the owner can list and revoke them.
  // The full token is stored so the panel can re-copy the link; revokedAt marks
  // a revoked link (its digest is also loaded into the in-memory revocation set).
  share_links: {
    columns: [
      { name: "token", type: "TEXT", isPrimaryKey: true },
      { name: "username", type: "TEXT", indexExpression: true },
      { name: "label", type: "TEXT" },
      { name: "createdAt", type: "INTEGER" },
      { name: "revokedAt", type: "INTEGER" },
    ],
    compositeIndexes: [],
  },
  // The files a selection link grants, one row per link (its share_links token).
  // A selection link is fixed: it sees exactly these paths and nothing added
  // later, unlike a filter link, whose scope is re-evaluated on every request.
  // `paths` is a JSON array of relativePaths. Revoking goes through share_links.
  share_link_selections: {
    columns: [
      { name: "token", type: "TEXT", isPrimaryKey: true },
      { name: "paths", type: "TEXT" },
    ],
    compositeIndexes: [],
  },
  /**
   * Single-user key/value app settings (feedback #95's default exclusion
   * filter and future preferences). One row per key; `value` is a JSON
   * string, decoded by whichever getter reads it — this table doesn't know
   * the shape of any individual setting.
   */
  settings: {
    columns: [
      { name: "key", type: "TEXT", isPrimaryKey: true },
      { name: "value", type: "TEXT" },
    ],
    compositeIndexes: [],
  },
  // The rating, tags and caption of an edited file that a scan or the watcher
  // dropped from the index, kept with its fingerprint for
  // REMOVED_EDITS_RETENTION_MS (fileStore.ts). When a file with the same bytes
  // turns up later (moved out of the library and back, or deleted and
  // restored), the fingerprint stage gives it those edits back. Faces are not
  // kept: they are re-detected.
  removedFiles: {
    columns: [
      { name: "folder", type: "TEXT", isPrimaryKey: true },
      { name: "fileName", type: "TEXT", isPrimaryKey: true },
      { name: "quickHash", type: "TEXT" },
      { name: "fullHash", type: "TEXT" },
      { name: "hashedSize", type: "INTEGER" },
      { name: "rating", type: "INTEGER" },
      { name: "tags", type: "TEXT" },
      { name: "description", type: "TEXT" },
      { name: "removedAt", type: "INTEGER", indexExpression: true },
    ],
    compositeIndexes: [{ name: "by_removed_hash", expression: "hashedSize, quickHash" }],
  },
  // Devices subscribed to the daily "on this day" notification (onThisDay/).
  push_subscriptions: {
    columns: [
      { name: "endpoint", type: "TEXT", isPrimaryKey: true },
      { name: "p256dh", type: "TEXT" },
      { name: "auth", type: "TEXT" },
      // The sign-in that subscribed; the subscription ends with it.
      { name: "sessionToken", type: "TEXT" },
      // Local date (2026-03-09) of the last notification, claimed before sending.
      { name: "lastSentOn", type: "TEXT" },
    ],
    compositeIndexes: [],
  },
  feedback: {
    columns: [
      { name: "id", type: "INTEGER", isPrimaryKey: true },
      { name: "text", type: "TEXT" },
      { name: "createdAt", type: "INTEGER", indexExpression: true },
      // Populated when an agent atomically claims the suggestion to work on it.
      // A claim older than CLAIM_EXPIRY_MS is treated as expired (agent crashed).
      { name: "claimedAt", type: "INTEGER" },
      { name: "claimedBy", type: "TEXT" },
      { name: "completedAt", type: "INTEGER" },
      // "external" for submissions made through a share-link session (an
      // unauthenticated viewer of a shared album, not the logged-in owner) —
      // null otherwise. Lets triage treat those with appropriate skepticism
      // without having to trust free-text content alone. See feedback #99.
      { name: "source", type: "TEXT" },
      // JSON diagnostics report for the submitter's browser session
      // (buildDiagnosticsReport.ts), served at /api/feedback/:id/diagnostics.
      { name: "diagnostics", type: "TEXT" },
    ],
    compositeIndexes: [],
  },
} as const satisfies Record<string, TableDefinition>;
