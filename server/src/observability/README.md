# Observability

Logging, request tracing, and system metrics.

## Logging — `logger.ts`

`pino` logger. In development (`NODE_ENV !== "production"`) it pretty-prints via
`pino-pretty`; in production it emits newline-delimited JSON to stdout (intended
for a log shipper). Level comes from `LOG_LEVEL` (default `debug` in dev, `info`
in prod).

Use `getLogger("ModuleName")` to get a child logger tagged with `module`. **Do
not use `console.*`** anywhere in `src/` — it bypasses levels, structure, and the
shipper. Worker `stderr` lines and child-process failures should be forwarded
through the logger (`log.warn({ line }, "worker stderr")`).

## Request tracing — `requestTrace.ts`

`runWithRequestTrace` wraps each HTTP request in an AsyncLocalStorage context so
logs and spans carry a request id (honoring an inbound `x-request-id`). The
server echoes it back as `X-Request-Id` and logs request completion exactly once
on `finish`/`close`. `measureOperation` wraps a named async block as a span (also
used for bootstrap).

## Library paths never reach a log line

`logger.ts` runs every line through `logScrub.ts` (policy in `privacy.ts`).
Values under path-like keys (`path`, `subPath`, `folder`, `fileName`, `frame`,
...) become `p:<hash>` tokens, also inside the message. Any string that holds
the media root or cache directory (an `err.message`, a stack, subprocess
stderr) has the whole path replaced; errors, their `cause` and fs fields are
walked too. Search text keys are dropped. Tokens are keyed per process and
cannot be mapped back to a file, by design. A relative path inside free text
cannot be recognised: log it under a path key.
