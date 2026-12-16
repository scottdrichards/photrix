# Photrix MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI
agents query and tidy your Photrix photo library — semantic search, face recognition,
"on this day" nostalgia, metadata filtering, viewing actual photos, and fixing
people and photo details.

It talks to Photrix over the **HTTP API** (the same endpoints the web client
uses), so it inherits Photrix's auth/share-scoping and can run on a different
host from Photrix itself. It never opens the SQLite index directly.

## Running

**It starts automatically** in-process alongside the main app (`bun run start` /
`tsx src/main.ts`) — there's nothing extra to run for the common case of
Photrix and its MCP server living on the same host.

If you want it as a separate process instead (e.g. running it on a different
host from Photrix, or restarting it independently), set `MCP_AUTOSTART=false`
in the main app's env to opt out of the in-process copy, then run it standalone:

```bash
# from server/
bun run mcp
```

Configuration (env vars, e.g. in `server/.env`):

| Variable                 | Default                 | Purpose                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTOSTART`          | `true`                  | Whether the main app starts this in-process on boot. Set `false` to run it standalone only.                                                                                                                                                                                                                                                                         |
| `MCP_PORT`               | `3100`                  | Port the MCP server listens on.                                                                                                                                                                                                                                                                                                                                     |
| `PHOTRIX_BASE_URL`       | `http://localhost:3000` | Base URL of the Photrix HTTP server to proxy.                                                                                                                                                                                                                                                                                                                       |
| `PHOTRIX_PUBLIC_URL`     | `PHOTRIX_BASE_URL`      | Origin used for the `view:` links in tool results, which open the photo in the web app's viewer (`/?preview=<path>`). They are not raw file links: a browser opening one of those sends no sign-in, so it fails even when you are signed in. Set it to the address people open Photrix at; the default is usually a loopback address that only works on the server. |
| `PHOTRIX_TOKEN`          | _(none)_                | Photrix bearer used in legacy shared-secret mode (`MCP_AUTH_TOKEN` set) only.                                                                                                                                                                                                                                                                                       |
| `MCP_AUTH_TOKEN`         | _(none)_                | Legacy shared-secret gate (see Authentication below).                                                                                                                                                                                                                                                                                                               |
| `PHOTRIX_MCP_TIMEOUT_MS` | `30000`                 | Per-request timeout when calling Photrix.                                                                                                                                                                                                                                                                                                                           |
| `MCP_PUBLIC_URL`         | _(none)_                | The MCP endpoint's internet address, ending in `/mcp`. With `MCP_OAUTH_SECRET`, turns on OAuth sign-in (below).                                                                                                                                                                                                                                                     |
| `MCP_OAUTH_SECRET`       | _(none)_                | Key OAuth tokens are encrypted with (32+ random characters, e.g. `openssl rand -base64 32`).                                                                                                                                                                                                                                                                        |

## Authentication

There are two modes, chosen by whether `MCP_AUTH_TOKEN` is set:

- **Per-user keys (recommended, `MCP_AUTH_TOKEN` unset):** each caller sends
  `Authorization: Bearer <mcp-key>` and the MCP server **forwards that key to
  Photrix**, so every agent authenticates as a specific user. Generate a key
  from the Photrix web app → account panel → **MCP keys**, or via the API. A
  revoked key immediately stops working (Photrix returns 401). A caller that
  sends no bearer gets a 401; the env `PHOTRIX_TOKEN` is never used in this mode.

  The key is checked with Photrix before a request is served, so a wrong or
  revoked key gets an HTTP 401 at connect time rather than a client that
  connects and then fails every tool call. A key that passed is remembered for
  five minutes. If Photrix can't be reached, the request is served anyway and
  the tools report the error.

- **Legacy shared secret (`MCP_AUTH_TOKEN` set):** callers must send
  `Authorization: Bearer <MCP_AUTH_TOKEN>` to reach `/mcp`, and the MCP server
  talks to Photrix using the single env `PHOTRIX_TOKEN`.

### OAuth sign-in (Claude custom connectors)

Claude's custom connectors can't send a fixed `Authorization` header, so they
sign in with OAuth instead. Set `MCP_PUBLIC_URL` and `MCP_OAUTH_SECRET` to turn
it on; per-user MCP keys keep working alongside it.

- The MCP server becomes its own OAuth 2.1 authorization server, with the
  metadata at `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-authorization-server`, and its endpoints under `/oauth/`.
  Route the whole host to `MCP_PORT`, e.g. in Caddy:

  ```caddy
  mcp.photos.example.com {
      reverse_proxy <photrix-host>:3100
  }
  ```

  A path under the main Photrix host doesn't work: the `/.well-known` paths
  must reach the MCP server.

- In Claude, add a custom connector with the URL `https://mcp.photos.example.com/mcp`
  and no client id or secret. Claude registers itself and opens Photrix's sign-in
  page, which shows where you'll be sent back to. Sign in with your Photrix
  username and password, or press **Allow with a passkey**.
- The passkey button needs `PHOTRIX_RP_ORIGIN` to be the same origin as
  `MCP_PUBLIC_URL` (the page must be on the passkey's site), and a passkey
  already added under Account → Passkeys. Each challenge is bound to that one
  sign-in page, single-use, expires after 2 minutes and requires user
  verification (PIN or biometric). Failed passkeys count against Photrix's
  per-address login limit, like wrong passwords.
- Allowing it makes an MCP key named after the app, listed with your other MCP
  keys. Revoke that key to disconnect the app: its tool calls stop at once.
- Only Claude's callback (`https://claude.ai/api/mcp/auth_callback`,
  `https://claude.com/...`) and loopback callbacks (`http://localhost:<port>/callback`)
  can register, so nobody can register an app that sends a sign-in elsewhere.
- PKCE (S256) is required. Access tokens last an hour; refresh tokens last 30
  days from last use and rotate on every refresh. Nothing is stored: tokens are
  encrypted with `MCP_OAUTH_SECRET`, so a restart keeps apps signed in and
  changing the secret signs them all out.
- The sign-in goes through Photrix's own login, with your real address (from
  `X-Forwarded-For`, trusting `PHOTRIX_TRUSTED_PROXY_HOPS` proxies), so its
  login limits apply. Each OAuth endpoint is also rate-limited per address.

You can also obtain a raw Photrix bearer for `PHOTRIX_TOKEN` via:

```bash
curl -s -X POST "$PHOTRIX_BASE_URL/api/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<your AUTH_PASSWORD>"}'
```

## Transport

Streamable HTTP (stateless). POST JSON-RPC to `http://<host>:<MCP_PORT>/mcp`.
`GET /health` returns a liveness check.

### Connecting a client

Any MCP client that speaks Streamable HTTP can connect. Example Claude Code /
Claude Desktop config:

```json
{
  "mcpServers": {
    "photrix": {
      "type": "http",
      "url": "http://your-server:3100/mcp",
      "headers": { "Authorization": "Bearer <your-mcp-key>" }
    }
  }
}
```

Use a per-user **MCP key** from the account panel as the bearer (per-user mode),
or the `MCP_AUTH_TOKEN` value in legacy mode. Omit `headers` only if Photrix auth
is disabled and no `MCP_AUTH_TOKEN` is set.

## Tools

Read-only tools:

| Tool                   | What it does                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `search_photos`        | Natural-language / semantic search (CLIP image + CLAP audio + transcripts).                                                |
| `list_people`          | List face-clustered people (id, name, face count), optionally by name.                                                     |
| `get_person_photos`    | Photos a person appears in, by id or name; date range, sort, paging.                                                       |
| `on_this_day`          | Photos taken on a month/day across all years; highest-rated first, paged.                                                  |
| `query_photos`         | Structured filters: date range, rating, tag, camera, folder, media type, people (all, any or only these), number of faces. |
| `get_photo_image`      | Fetch a photo as an image (small 320px / medium 640px / large 1080px high).                                                |
| `get_photo_details`    | One photo's rating, tags, description and every face in it (face id, person, box).                                         |
| `list_person_faces`    | A person's individual faces with face id, photo and date; filter by date, oldest/newest/best first.                        |
| `view_face`            | A cropped image of one face, to check who it really is.                                                                    |
| `review_person`        | The faces that match a person least well, weakest first, with a suggested cut-off.                                         |
| `suggest_people_fixes` | Photrix's merge/tighten suggestions for the people list.                                                                   |

Tools that change the library (each describes what it changes; none deletes files):

| Tool                   | What it does                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `assign_face`          | Move one face to an existing person, or to a new person by name.                          |
| `set_face_verdicts`    | Mark faces as confirmed for, or not, their person (or clear the mark). Up to 200 at once. |
| `rename_person`        | Name, rename or unname a person. Reports the old name.                                    |
| `set_person_tags`      | Replace a person's tags. Reports the old tags.                                            |
| `merge_people`         | Merge up to 20 people into one. Refuses ambiguous names.                                  |
| `split_person_cluster` | Split one of a person's face clusters back out as its own person.                         |
| `apply_person_cutoff`  | Drop faces below a similarity threshold from a person. Dry run unless `apply: true`.      |
| `update_photo`         | Set a photo's rating, tags (replace, add or remove) and description. Reports old values.  |

Not exposed on purpose: file deletion, photo edit adjustments, share links,
account/keys/passkeys/sessions, admin and background-task controls, diagnostics,
and the cluster geometry tools (refit, shrink, grow, new cluster).

A name passed to `get_person_photos` may be a first or partial name. When it
matches more than one person the tool lists them instead of guessing.

`get_photo_image` sizes are Photrix's standard heights. Photrix rounds any other
height up to the next one, and anything above the largest means the original
file, which can be tens of megabytes, so the tool doesn't accept arbitrary sizes.

Photos are identified by a `relativePath` like `/2023/trip/img.jpg`, returned by
every listing tool and accepted by `get_photo_image`.

## Design notes

- **Stateless**: a fresh `McpServer` + transport is built per POST and torn down
  on response close. There are no server→client notifications, so no session
  state is needed. See `main.ts`.
- **API proxy, not DB**: all data access goes through `photrixApi.ts`, a thin
  `fetch` wrapper over the Photrix REST endpoints (`/api/search`, `/api/files/`
  with `aggregate=people|peopleClusterDetail|dateRange`, etc.).
- **Dates**: Photrix stores `dateTaken` as epoch-ms integers and its filter layer
  only converts `Date` instances (never JSON strings), so date filters are sent
  as epoch-ms numbers. `on_this_day` builds an `OR` of per-year day ranges.
- **Sort and page on the server.** Every listing passes `sort` and `page` to
  Photrix and asks for exactly `limit` rows. Fetching a large page to sort it in
  the MCP server was two orders of magnitude slower on a large library.
- **People list cache**: the face aggregation behind `list_people` (and a
  name lookup) is cached per caller key for a minute.
