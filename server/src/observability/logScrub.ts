import path from "node:path";
import pino from "pino";
import { PATH_KEYS, SEARCH_KEYS, pathToken } from "./privacy.ts";

/**
 * Log-line scrubbing. `privacy.ts` sets the policy (no raw library paths in
 * logs, no search text); this applies it to every pino line, so call sites
 * can keep logging `{ err, path }` and stay safe:
 *
 * - values under path-like keys (`path`, `subPath`, `folder`, ...) become a
 *   `pathToken`, and the same value inside the message is replaced too;
 * - any string (an `err.message`, a stack, subprocess stderr, a template
 *   message) containing the library root or cache directory has that whole
 *   path replaced by a token;
 * - `Error`s are serialized first, so their message, stack, `cause` and
 *   fs fields (`path`, `dest`) are covered as well.
 *
 * A relative library path inside free text (no known prefix) cannot be
 * recognised; pass it under a path key, or wrap it in `pathToken`.
 */

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MAX_DEPTH = 6;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const createLogScrubber = (getRoots: () => readonly (string | undefined)[]) => {
  let cacheKey = "";
  let matcher: RegExp | undefined;

  const roots = (): RegExp | undefined => {
    const list = [
      ...new Set(
        getRoots()
          .filter((root): root is string => !!root)
          .flatMap((root) => [root, path.resolve(root)])
          .map((root) => root.replace(/[\\/]+$/, ""))
          .filter((root) => root.length > 1),
      ),
    ].sort((a, b) => b.length - a.length);
    const key = list.join("\0");
    if (key !== cacheKey) {
      cacheKey = key;
      // Root, then the rest of the path: up to a quote, a line end or ": ".
      matcher = list.length
        ? new RegExp(
            `(?:${list.map(escapeRegExp).join("|")})(?=[\\\\/'"\`\\s:]|$)[^\\n\\r'"\`]*?(?=['"\`\\n\\r]|: |$)`,
            "g",
          )
        : undefined;
    }
    return matcher;
  };

  /** Replaces library-root paths in free text. */
  const text = (value: string): string => {
    const re = roots();
    return re ? value.replace(re, (match) => pathToken(match)) : value;
  };

  const value = (input: unknown, depth: number): unknown => {
    if (typeof input === "string") return text(input);
    // The serializer returns a prototype-carrying object, so walk it directly.
    if (input instanceof Error) return fields(pino.stdSerializers.err(input), depth - 1);
    if (depth <= 0) return typeof input === "object" && input !== null ? "[truncated]" : input;
    if (Array.isArray(input)) return input.map((item) => value(item, depth - 1));
    if (isPlainObject(input)) return fields(input, depth - 1);
    return input;
  };

  /** Scrubs a log object's fields (not its message). */
  const fields = (input: Record<string, unknown>, depth = MAX_DEPTH): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(input)) {
      if (SEARCH_KEYS.has(key)) continue;
      out[key] = PATH_KEYS.has(key) && typeof item === "string" && item ? pathToken(item) : value(item, depth);
    }
    return out;
  };

  /** Scrubs a log message, also replacing values the line carries under path keys. */
  const message = (msg: string, data?: Record<string, unknown>): string => {
    let out = msg;
    if (data) {
      for (const [key, item] of Object.entries(data)) {
        if (PATH_KEYS.has(key) && typeof item === "string" && item) out = out.split(item).join(pathToken(item));
      }
    }
    return text(out);
  };

  return { text, fields, message };
};

/** The pino options that apply a scrubber to every line. */
export const scrubbingPinoOptions = (scrubber: LogScrubber): Pick<pino.LoggerOptions, "formatters" | "hooks"> => ({
  formatters: { log: (object) => scrubber.fields(object) },
  hooks: {
    logMethod(args, method) {
      const [first, second] = args as unknown[];
      if (typeof first === "string") {
        args[0] = scrubber.message(first);
      } else if (typeof second === "string" && first && typeof first === "object") {
        args[1] = scrubber.message(second, first as Record<string, unknown>);
      }
      return method.apply(this, args);
    },
  },
});

export type LogScrubber = ReturnType<typeof createLogScrubber>;
