import type http from "node:http";
import type { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import type { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";
import type { FeedbackStore } from "./feedback/feedbackStore.ts";
import type { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import type { ShareScope } from "@photrix/filter-contract";
import type { ShareLinkLimit } from "./shareScope/shareLinkLimit.ts";
import type { RouteAuth, RouteCaller } from "./auth/routeAuth.ts";
import type { FilterElement } from "./indexDatabase/indexDatabase.type.ts";
import { writeJson } from "./common/writeJson.ts";
import { decodeRequestPath } from "./common/decodeRequestPath.ts";
import { extractShareFolderRoots } from "./shareScope/shareFolderScope.ts";
import { buildDiagnosticsReport } from "./systemStatus/buildDiagnosticsReport.ts";
import { analyzeImage } from "./imageAnalysis/imageAnalysisWorker.ts";
import { killAllSessions } from "./videoProcessing/hlsSession.ts";
import { createCoverageReporter } from "./requestHandlers/analysisCoverage.ts";
import {
  authLoginHandler,
  authLogoutHandler,
  authShareSelectionHandler,
  authShareTokenHandler,
  passkeyAuthenticationOptionsHandler,
  passkeyAuthenticationVerifyHandler,
  passkeyRegistrationOptionsHandler,
  passkeyRegistrationVerifyHandler,
} from "./requestHandlers/authRequestHandler.ts";
import { accountRequestHandler } from "./requestHandlers/accountRequestHandler.ts";
import { diagnosticsEventsRequestHandler } from "./requestHandlers/diagnosticsRequestHandler.ts";
import { diagnosticsReportRequestHandler } from "./requestHandlers/diagnosticsReportRequestHandler.ts";
import { statusRequestHandler } from "./requestHandlers/statusRequestHandler.ts";
import { statusBackgroundTasksRequestHandler } from "./requestHandlers/statusBackgroundTasksRequestHandler.ts";
import {
  createUnreadableRetryHandler,
  unreadableFilesRequestHandler,
} from "./requestHandlers/unreadableFilesRequestHandler.ts";
import { featureFlagsRequestHandler } from "./requestHandlers/featureFlagsRequestHandler.ts";
import { networkProbeRequestHandler } from "./requestHandlers/networkProbeRequestHandler.ts";
import { dayPhotoRequestHandler } from "./requestHandlers/dayPhotoRequestHandler.ts";
import { screensaverRequestHandler } from "./requestHandlers/screensaverRequestHandler.ts";
import { foldersRequestHandler } from "./requestHandlers/foldersRequestHandler.ts";
import { pageTitleRequestHandler } from "./requestHandlers/pageTitleRequestHandler.ts";
import { photoCaptionRequestHandler } from "./requestHandlers/photoCaptionRequestHandler.ts";
import { suggestRotationRequestHandler } from "./requestHandlers/suggestRotationRequestHandler.ts";
import { feedbackRequestHandler } from "./requestHandlers/feedbackRequestHandler.ts";
import { suggestionsRequestHandler } from "./requestHandlers/suggestionsRequestHandler.ts";
import { videoNegotiationRequestHandler } from "./requestHandlers/video/videoNegotiation.ts";
import {
  searchInterpretRequestHandler,
  searchWarmRequestHandler,
} from "./requestHandlers/searchInterpretRequestHandler.ts";
import { searchRequestHandler } from "./requestHandlers/searchRequestHandler.ts";
import { searchStatusRequestHandler } from "./requestHandlers/searchSourceStatus.ts";
import { faceIdentifyRequestHandler } from "./requestHandlers/faceIdentifyRequestHandler.ts";
import { peopleRequestHandler } from "./requestHandlers/peopleRequestHandler.ts";
import { pushRequestHandler } from "./requestHandlers/pushRequestHandler.ts";
import { settingsRequestHandler } from "./requestHandlers/settingsRequestHandler.ts";
import { momentClustersRequestHandler } from "./requestHandlers/momentClustersRequestHandler.ts";
import { updateFileMetadataHandler } from "./requestHandlers/files/updateMetadataHandler.ts";
import { filesEndpointRequestHandler } from "./requestHandlers/files/filesRequestHandler.ts";

export type ApiRequest = http.IncomingMessage & { url: string };

export type RouteContext = {
  req: ApiRequest;
  res: http.ServerResponse;
  pathname: string;
  /** The caller's share scope, or null for a signed-in session (or auth disabled). */
  shareScope: ShareScope<unknown> | null;
  /** The share's filter, resolved. Only set on a `"scoped"` route; null otherwise. */
  shareFilter: unknown;
  /** The signed-in account calling a route with `auth`; null on every other route. */
  caller: RouteCaller | null;
};

/**
 * What a share-link caller may do on a route.
 *
 * - `"forbidden"`: 403. Owner-only state, the whole library's diagnostics, or
 *   anything that writes to the index.
 * - `"allowed"`: served as-is; the route reveals nothing outside the share.
 * - `"scoped"`: served, with the share's filter resolved into
 *   `ctx.shareFilter` first so the handler ANDs it into every query.
 */
export type ShareLinkAccess = "forbidden" | "allowed" | "scoped";

export type Route = {
  /** Omitted: any method. */
  method?: "GET" | "POST" | "PATCH";
  /** An exact pathname, or a prefix when it ends in `*`. Matched against the pathname, never the query. */
  path: string;
  shareLink: ShareLinkAccess;
  /**
   * Set when the route acts for a signed-in account; `createServer` answers
   * 401/403 for anyone else and puts the account in `ctx.caller`.
   */
  auth?: RouteAuth;
  /** A request budget for each share link on this route; signed-in callers have none. */
  shareLinkLimit?: ShareLinkLimit;
  handle: (ctx: RouteContext) => Promise<void> | void;
};

export type RouteDeps = {
  database: IndexDatabase;
  storageRoot: string;
  taskOrchestrator: TaskOrchestrator;
  featureFlags: FeatureFlagStore;
  feedback: FeedbackStore;
  pushSubscriptions: PushSubscriptionStore;
};

/** The caller of a route with `auth` set, which `createServer` has already checked. */
const callerOf = ({ caller }: RouteContext): RouteCaller => {
  if (!caller) throw new Error("This route reads its caller, so it needs `auth` set");
  return caller;
};

export const matchesRoute = (
  route: Route,
  method: string | undefined,
  pathname: string,
) =>
  (!route.method || route.method === method) &&
  (route.path.endsWith("*")
    ? pathname.startsWith(route.path.slice(0, -1))
    : pathname === route.path);

/**
 * Every `/api` route, in match order: the first route whose method and path
 * match handles the request, so a specific route must come before a prefix
 * that covers it (`/api/status/stream` before `/api/status*`).
 *
 * Auth has already run by the time a route is reached; see `createServer`.
 */
export const createRoutes = ({
  database,
  storageRoot,
  taskOrchestrator,
  featureFlags,
  feedback,
  pushSubscriptions,
}: RouteDeps): Route[] => {
  const getCoverage = createCoverageReporter(database.analysis);
  const retryUnreadableFiles = createUnreadableRetryHandler({ database, taskOrchestrator });

  return [
    // --- Sign-in. These bypass the auth gate; the ones with `auth` check
    // their caller instead. ---
    {
      method: "POST",
      path: "/api/auth/login",
      shareLink: "allowed",
      handle: ({ req, res }) => authLoginHandler(req, res),
    },
    {
      method: "POST",
      path: "/api/auth/logout",
      shareLink: "allowed",
      handle: ({ req, res }) => authLogoutHandler(req, res),
    },
    // Takes `?dryRun=1`.
    {
      method: "POST",
      path: "/api/auth/share-token",
      shareLink: "allowed",
      auth: "owner",
      handle: (ctx) =>
        authShareTokenHandler(ctx.req, ctx.res, database, callerOf(ctx).username),
    },
    // A link to exactly the posted files; see authShareSelectionHandler.
    {
      method: "POST",
      path: "/api/auth/share-selection",
      shareLink: "allowed",
      auth: "owner",
      handle: (ctx) =>
        authShareSelectionHandler(ctx.req, ctx.res, database, callerOf(ctx).username),
    },
    {
      method: "POST",
      path: "/api/auth/passkey/registration-options",
      shareLink: "allowed",
      auth: "session",
      handle: (ctx) => passkeyRegistrationOptionsHandler(ctx.res, callerOf(ctx).username),
    },
    {
      method: "POST",
      path: "/api/auth/passkey/registration-verify",
      shareLink: "allowed",
      auth: "session",
      handle: (ctx) =>
        passkeyRegistrationVerifyHandler(ctx.req, ctx.res, callerOf(ctx).username),
    },
    {
      method: "POST",
      path: "/api/auth/passkey/authentication-options",
      shareLink: "allowed",
      handle: ({ req, res }) => passkeyAuthenticationOptionsHandler(req, res),
    },
    {
      method: "POST",
      path: "/api/auth/passkey/authentication-verify",
      shareLink: "allowed",
      handle: ({ req, res }) => passkeyAuthenticationVerifyHandler(req, res),
    },
    {
      path: "/api/account*",
      shareLink: "allowed",
      auth: "session",
      handle: (ctx) => accountRequestHandler(ctx.req, ctx.res, callerOf(ctx)),
    },

    // The daily "on this day" notification picks from the whole library, and the
    // handler itself requires a login session to subscribe.
    {
      path: "/api/push*",
      shareLink: "forbidden",
      handle: ({ req, res }) => pushRequestHandler(req, res, pushSubscriptions),
    },

    // What kind of share link the caller holds, so a recipient's page can lay
    // itself out: a fixed selection or a live view. Reveals only the link's
    // own label; a signed-in session gets `{ kind: null }`.
    {
      method: "GET",
      path: "/api/share-info",
      shareLink: "allowed",
      handle: ({ res, shareScope }) =>
        writeJson(res, 200, {
          kind: shareScope ? (shareScope.selection ? "selection" : "view") : null,
          label: shareScope?.description ?? null,
        }),
    },

    // --- Health, status and diagnostics ---
    {
      method: "GET",
      path: "/api/health",
      shareLink: "allowed",
      handle: ({ res }) => {
        if (database.failed) {
          writeJson(res, 503, {
            status: "error",
            message: "Database worker died; the server is restarting",
          });
        } else if (database.mediaRootUnavailable) {
          writeJson(res, 503, {
            status: "unloaded",
            message:
              "Media root unavailable — index left untouched, not serving live library state",
          });
        } else {
          writeJson(res, 200, { status: "ok", message: "Server is running" });
        }
      },
    },
    // A share-link viewer's client reports its own diagnostics, but may not read
    // the buffer back: it holds every other client's sessions and requests.
    {
      method: "POST",
      path: "/api/diagnostics/events*",
      shareLink: "allowed",
      // The client sends batches of up to 50 events, so this is far above a real viewer.
      shareLinkLimit: { requests: 120, windowSeconds: 60 },
      handle: ({ req, res }) => diagnosticsEventsRequestHandler(req, res),
    },
    {
      path: "/api/diagnostics/events*",
      shareLink: "forbidden",
      handle: ({ req, res }) => diagnosticsEventsRequestHandler(req, res),
    },
    {
      method: "GET",
      path: "/api/diagnostics/perf",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        diagnosticsReportRequestHandler(req, res, taskOrchestrator),
    },
    {
      method: "GET",
      path: "/api/diagnostics/report",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        diagnosticsReportRequestHandler(req, res, taskOrchestrator),
    },
    {
      method: "GET",
      path: "/api/status/stream*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        statusRequestHandler(req, res, { stream: true, taskOrchestrator, getCoverage }),
    },
    {
      method: "POST",
      path: "/api/status/background-tasks",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        statusBackgroundTasksRequestHandler(req, res, { taskOrchestrator }),
    },
    {
      method: "POST",
      path: "/api/status/clear-hls",
      shareLink: "forbidden",
      handle: ({ res }) => {
        killAllSessions();
        writeJson(res, 200, { ok: true });
      },
    },
    {
      method: "GET",
      path: "/api/status/unreadable-files",
      shareLink: "forbidden",
      handle: ({ res }) => unreadableFilesRequestHandler(res, { database }),
    },
    {
      method: "POST",
      path: "/api/status/unreadable-files/retry",
      shareLink: "forbidden",
      handle: ({ req, res }) => retryUnreadableFiles(req, res),
    },
    {
      method: "GET",
      path: "/api/status*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        statusRequestHandler(req, res, { stream: false, taskOrchestrator, getCoverage }),
    },
    // Anyone may read the flags (the client needs them to render); only a
    // signed-in session may change one.
    {
      path: "/api/feature-flags*",
      shareLink: "allowed",
      handle: ({ req, res, shareScope }) =>
        featureFlagsRequestHandler(req, res, {
          store: featureFlags,
          canChange: !shareScope,
        }),
    },
    {
      method: "GET",
      path: "/api/network-probe*",
      shareLink: "allowed",
      handle: ({ req, res, shareScope }) =>
        networkProbeRequestHandler(req, res, { isShareLink: shareScope !== null }),
    },

    // --- Browsing the library ---
    // Picks from the whole library for any date, so it is outside every share.
    {
      method: "GET",
      path: "/api/day-photo/*",
      shareLink: "forbidden",
      handle: ({ req, res }) => dayPhotoRequestHandler(req, res),
    },
    // Weighted-random "top photos" of the last year for the wall screensaver.
    // Whole-library selection, so outside every share.
    {
      method: "GET",
      path: "/api/screensaver*",
      shareLink: "forbidden",
      handle: ({ req, res }) => screensaverRequestHandler(req, res),
    },
    // A share link browses its own subtree: the listing is ANDed with the share
    // filter and the requested path is clamped to the shared root.
    {
      method: "GET",
      path: "/api/folders/*",
      shareLink: "scoped",
      handle: ({ req, res, shareScope, shareFilter }) =>
        foldersRequestHandler(req, res, {
          database,
          shareFilter,
          shareFolderRoots: shareScope
            ? extractShareFolderRoots(shareScope.filter as FilterElement)
            : null,
        }),
    },
    {
      method: "POST",
      path: "/api/page-title",
      shareLink: "scoped",
      // Each call asks the language model; the client asks once per filter change.
      shareLinkLimit: { requests: 30, windowSeconds: 60 },
      handle: ({ req, res, shareFilter }) =>
        pageTitleRequestHandler(req, res, database, shareFilter),
    },
    // Calls a local vision model and reveals who and when is in the library.
    {
      method: "GET",
      path: "/api/photos/caption*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        photoCaptionRequestHandler(req, res, { database, storageRoot }),
    },
    {
      method: "GET",
      path: "/api/photos/suggest-rotation*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        suggestRotationRequestHandler(req, res, { database, storageRoot }),
    },
    {
      method: "GET",
      path: "/api/suggestions*",
      shareLink: "scoped",
      handle: ({ req, res, shareFilter }) =>
        suggestionsRequestHandler(req, res, { database, shareFilter }),
    },
    {
      method: "GET",
      path: "/api/video/negotiate*",
      shareLink: "scoped",
      // Can start a transcode. Generous, so a slideshow or a grid of video previews isn't cut off.
      shareLinkLimit: { requests: 240, windowSeconds: 60 },
      handle: ({ req, res, shareFilter }) =>
        videoNegotiationRequestHandler(req, res, {
          database,
          storageRoot,
          taskOrchestrator,
          shareFilter,
        }),
    },
    // Grounds the model in every person and folder in the library.
    {
      method: "POST",
      path: "/api/search/interpret",
      shareLink: "forbidden",
      handle: ({ req, res }) => searchInterpretRequestHandler(req, res, { database }),
    },
    // Loads the search-filter model when the search box is focused, so the
    // first search does not wait out a cold load.
    {
      method: "POST",
      path: "/api/search/warm",
      shareLink: "forbidden",
      handle: ({ res }) => searchWarmRequestHandler(res),
    },
    {
      method: "GET",
      path: "/api/search/status",
      shareLink: "allowed",
      handle: ({ res }) => searchStatusRequestHandler(res),
    },
    {
      method: "GET",
      path: "/api/search*",
      shareLink: "scoped",
      handle: ({ req, res, shareScope, shareFilter }) =>
        searchRequestHandler(req, res, { database, shareFilter, shareScope }),
    },
    {
      method: "PATCH",
      path: "/api/files/*",
      shareLink: "forbidden",
      handle: ({ req, res, pathname }) =>
        updateFileMetadataHandler(
          req,
          decodeRequestPath(pathname.slice("/api/files/".length)),
          res,
          database,
        ),
    },
    // A trailing slash queries a folder (`/api/files/sub/`); none serves a file (`/api/files/sub/a.jpg`).
    {
      method: "GET",
      path: "/api/files/*",
      shareLink: "scoped",
      handle: ({ req, res, shareFilter }) =>
        filesEndpointRequestHandler(req, res, {
          database,
          storageRoot,
          taskOrchestrator,
          shareFilter,
        }),
    },

    // --- Feedback ---
    // The global "Comments" button works from a shared link, so a share may
    // submit; it may not list or manage the triage queue.
    {
      method: "POST",
      path: "/api/feedback",
      shareLink: "allowed",
      // Each item is stored and shown in the triage queue.
      shareLinkLimit: { requests: 10, windowSeconds: 60 * 60 },
      handle: ({ req, res, shareScope }) =>
        feedbackRequestHandler(req, res, feedback, {
          markExternal: Boolean(shareScope),
          buildDiagnosticsReport: (clientSessionId) =>
            buildDiagnosticsReport(clientSessionId, taskOrchestrator),
        }),
    },
    {
      path: "/api/feedback*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        feedbackRequestHandler(req, res, feedback, {
          markExternal: false,
          buildDiagnosticsReport: (clientSessionId) =>
            buildDiagnosticsReport(clientSessionId, taskOrchestrator),
        }),
    },

    // --- Owner-only management. Each handler checks its own methods and sub-routes. ---
    // Runs the shared analysis worker and enumerates every named person.
    {
      path: "/api/faces/*",
      shareLink: "forbidden",
      handle: ({ req, res }) =>
        faceIdentifyRequestHandler(req, res, { database, analyzeImage }),
    },
    {
      path: "/api/people/*",
      shareLink: "forbidden",
      handle: ({ req, res }) => peopleRequestHandler(req, res, database),
    },
    // The owner's default exclusions still apply to what a share sees (resolveShareFilter).
    {
      path: "/api/settings/*",
      shareLink: "forbidden",
      handle: ({ req, res }) => settingsRequestHandler(req, res, database),
    },
    {
      method: "POST",
      path: "/api/moment-clusters/*",
      shareLink: "forbidden",
      handle: ({ req, res }) => momentClustersRequestHandler(req, res, database),
    },
  ];
};
