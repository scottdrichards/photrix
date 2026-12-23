# @photrix/api-contract

What the server and client must agree on, defined once.

## `@photrix/api-contract`: response types

The JSON shapes the server sends and the client reads: the face cluster
summaries, details, centroids, PCA points and review results the people
endpoints return, and the date histogram.

Types only. Nothing here imports from the client or the server. When the client
reshapes a response (a face's `path` becomes a `PhotoItem`), it derives its own
type from the one here with `Omit<...> & {...}` instead of copying the fields.

Add a type here when both sides use the same wire shape. Leave it out when the
two differ on purpose (the files list, moment stacks): the server's is the row,
the client's is the hydrated item.

## `@photrix/api-contract/feature-flags`: the feature flag list

The one list of feature flags, shared by client and server.

### Adding a flag

Add an entry to `featureFlags` in `src/featureFlags.ts`. That is the whole
registration: the server exposes it at `GET /api/feature-flags`, the status
panel lists it with a toggle, and both sides get a typed name.

- Server: `featureFlagStore.isEnabled("name")` — cheap, synchronous, safe to call
  in a hot loop. Use `onChange` when a running component must react at once.
- Client: `useFeatureFlag("name")`.

### Where a flag's value comes from

1. **Environment** — `PHOTRIX_FLAG_<NAME>` (`THUMBNAIL_BACKFILL` for
   `thumbnailBackfill`) set to `true` or `false` pins the flag for that
   deployment. Any other value is a startup error. A pinned flag can't be
   toggled at runtime; the UI shows it as locked.
2. **Override** — set at runtime by a signed-in user (not a share link) through
   `PUT /api/feature-flags/<name>` with `{ "enabled": true | false | null }`.
   Stored in the database, so it survives restarts. `null` clears it.
3. **Default** — the `default` in the definition.

Remove a flag once its feature is permanent: delete the entry and the checks.

## `@photrix/api-contract/hls-segment-headers`: segment timing headers

Response headers the server sets on every on-the-fly HLS segment, read by the
player to tell a slow encoder from a slow network (feedback #178):

- `X-Photrix-Segment-Wait-Ms`: how long the request waited for the encoder to
  write the segment.
- `X-Photrix-Encode-Speed`: how fast that encoder is going, in multiples of
  realtime. Sent only when the request had to wait.

## `@photrix/api-contract/video-storyboard`: storyboard layout

The layout of a video's storyboard: the sprite of small frames the viewer shows
while you drag through a video (feedback #168). The server builds the sprite
and the client finds a frame in it, so both read the same plan from here.

- One frame every `intervalSeconds`, at least 2 s apart and at most 100 frames,
  so a 3-minute clip gets a frame every 2 s and an hour gets one every 36 s.
- Frame `i` is taken from the middle of its slot, `(i + 0.5) × interval`.
- Frames are laid out left to right, top to bottom, `columns` to a row. Every
  frame is the same size, so the client positions them by percentage and never
  needs the pixel size.

## `@photrix/api-contract/face-crop`: which part of a photo a face crop shows

The detected face box, grown by a margin for hair and chin and kept inside the
photo. The client asks for this region in the crop URL and the server caches the
result under it. The server also makes the People list's crops ahead of time
(`imageProcessing/faceCropBackfill.ts`), and a request only finds those if both
sides compute the very same region, so both take it from here. Changing the
margin orphans every cached crop.
