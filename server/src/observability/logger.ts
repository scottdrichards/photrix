import path from "node:path";
import pino from "pino";
import { config } from "../config/config.ts";
import { createLogScrubber, scrubbingPinoOptions } from "./logScrub.ts";

const isDev = !config().server.isProduction;

// Library paths never reach a log line; see logScrub.ts and privacy.ts.
const scrubber = createLogScrubber(() => [config().media.root, config().media.cacheDir, path.resolve(config().media.cacheDir)]);

export const logger = pino({
  level: config().server.logLevel,
  ...scrubbingPinoOptions(scrubber),
  ...(isDev && {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss.l",
        ignore: "pid,hostname",
      },
    },
  }),
});

/** Returns a child logger tagged with a module name. */
export const getLogger = (name: string) => logger.child({ module: name });
