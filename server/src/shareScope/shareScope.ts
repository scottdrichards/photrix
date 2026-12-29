import {
  normalizeSearchSources,
  SEARCH_SOURCES,
  SHARED_SEARCH_MAX_FILES,
  toSearchSource,
  type SearchSource,
  type ShareScope,
} from "@photrix/filter-contract";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { FilterCompileError, filterToSQL } from "../indexDatabase/filterToSQL.ts";
import { embedText } from "../imageAnalysis/imageAnalysisWorker.ts";
import { embedTextWithClap } from "../audioProcessing/clapWorker.ts";
import { config } from "../config/config.ts";
import {
  CLOSEST_RESULTS,
  searchLibrary,
  type LibrarySearchDatabase,
} from "../librarySearch/searchLibrary.ts";
import { joinPath } from "../indexDatabase/utils/pathUtils.ts";

// Resolving a semantic share runs its search (or, for an older link, embeds its
// query text), and an expanded one lists its folders. New photos reach the link
// when the entry expires, so the result can live a while. It used to expire after
// 5 s, and every request in a cold window ran its own embed: a grid's ~100
// concurrent tile requests each queued an ML-worker job behind background work
// and 503'd on PHOTRIX_SEARCH_TIMEOUT_MS. Concurrent callers now share one in-flight
// resolution.
const SHARE_FILTER_CACHE_TTL_MS = 10 * 60_000;

type CachedFilter = {
  expiresAt: number;
  filter: Promise<FilterElement>;
};

const resolvedShareFilters = new Map<string, CachedFilter>();

const evictExpiredShareFilters = (now: number) => {
  for (const [key, entry] of resolvedShareFilters) {
    if (entry.expiresAt <= now) resolvedShareFilters.delete(key);
  }
};

export class ShareScopeError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(`${label} search timed out after ${config().search.timeoutMs}ms`),
        ),
      config().search.timeoutMs,
    );
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });

export const normalizeShareSearchSources = (raw: unknown): SearchSource[] | null => {
  if (raw === undefined) {
    return [...SEARCH_SOURCES];
  }
  if (!Array.isArray(raw)) {
    return null;
  }

  // Older clients name the five sources from before they merged into two.
  const normalized = normalizeSearchSources(raw);
  return normalized.length > 0 ? normalized : null;
};

export const combineFilters = (conditions: FilterElement[]): FilterElement => {
  const nonEmptyConditions = conditions.filter((condition) => {
    if ("operation" in condition) {
      return condition.conditions.length > 0;
    }
    return Object.keys(condition).length > 0;
  });

  if (nonEmptyConditions.length === 0) {
    return {};
  }
  if (nonEmptyConditions.length === 1) {
    return nonEmptyConditions[0] ?? {};
  }

  return { operation: "and", conditions: nonEmptyConditions };
};

/**
 * Refuses a share whose filter doesn't actually scope anything.
 *
 * Every query ANDs the share filter in, so a share filter that compiles to no
 * WHERE at all (`{}`, a root folder, a clause that can't be compiled) grants the
 * whole library while every `if (shareFilter)` check believes a scope is in
 * force. Compiled strictly, so a clause that would be dropped fails instead.
 */
export const assertShareFilterIsScoped = (
  filter: FilterElement,
  { allowWholeLibrary = false }: { allowWholeLibrary?: boolean } = {},
): void => {
  let where: string;
  try {
    ({ where } = filterToSQL(filter, { strict: true }));
  } catch (error) {
    if (error instanceof FilterCompileError) {
      throw new ShareScopeError(`Invalid share filter: ${error.message}`, 403);
    }
    throw error;
  }
  // A whole-library share still compiles strictly above, so a clause that
  // can't compile is refused rather than silently widening anything.
  if (!where && !allowWholeLibrary) {
    throw new ShareScopeError("This share link has no scope", 403);
  }
};

type ShareScopeDatabase = LibrarySearchDatabase & {
  maintenance: Pick<IndexDatabase["maintenance"], "getDefaultExclusionFilter">;
  fileQueries: Pick<IndexDatabase["fileQueries"], "matchingFolders">;
};

/**
 * The filter every request a share link makes is bounded by: the share's own
 * scope, minus whatever the owner hides by default (feedback #95). The
 * exclusions are read per request, so changing them applies to live links.
 */
export const resolveShareFilter = async (
  shareScope: ShareScope<unknown>,
  database: ShareScopeDatabase,
  cacheKey?: string,
): Promise<FilterElement> => {
  const excluded = await database.maintenance.getDefaultExclusionFilter();
  const withoutExcluded = (filter: FilterElement): FilterElement =>
    excluded
      ? {
          operation: "and",
          conditions: [filter, { operation: "not", conditions: [excluded] }],
        }
      : filter;
  const filter = await resolveUncheckedShareFilter(
    shareScope,
    database,
    withoutExcluded,
    cacheKey,
  );
  assertShareFilterIsScoped(filter, {
    allowWholeLibrary: isWholeLibraryShare(shareScope),
  });
  return withoutExcluded(filter);
};

/** Only a plain share can be whole-library; a semantic share is scoped by its query. */
const isWholeLibraryShare = (shareScope: ShareScope<unknown>): boolean =>
  shareScope.wholeLibrary === true && !shareScope.semanticQuery?.trim();

const resolveUncheckedShareFilter = async (
  shareScope: ShareScope<unknown>,
  database: ShareScopeDatabase,
  withoutExcluded: (filter: FilterElement) => FilterElement,
  cacheKey?: string,
): Promise<FilterElement> => {
  const semantic = Boolean(shareScope.semanticQuery?.trim());
  if (!semantic && !shareScope.expandToFolder) return shareScope.filter ?? {};

  const resolve = () =>
    !semantic
      ? resolveExpandedShareFilter(shareScope, database, withoutExcluded)
      : shareScope.searchResults
        ? resolveSearchResultsShareFilter(shareScope, database, withoutExcluded)
        : resolveSemanticShareFilter(shareScope);
  if (!cacheKey) return resolve();

  const now = Date.now();
  const cached = resolvedShareFilters.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.filter;
  }
  evictExpiredShareFilters(now);
  const filter = resolve();
  const entry = { expiresAt: now + SHARE_FILTER_CACHE_TTL_MS, filter };
  resolvedShareFilters.set(cacheKey, entry);
  // A failure isn't cached: the next request retries.
  filter.catch(() => {
    if (resolvedShareFilters.get(cacheKey) === entry)
      resolvedShareFilters.delete(cacheKey);
  });
  return filter;
};

/**
 * Every file in each folder that holds a match, as the grid shows them with
 * "whole folders" on. The folders are listed here, not left to the query, so
 * the filter names exactly what the link opens.
 */
const resolveExpandedShareFilter = async (
  shareScope: ShareScope<unknown>,
  database: ShareScopeDatabase,
  withoutExcluded: (filter: FilterElement) => FilterElement,
): Promise<FilterElement> => {
  const base = shareScope.filter ?? {};
  // Expanding a filter that restricts nothing would list every folder.
  assertShareFilterIsScoped(base);
  return { folder: await database.fileQueries.matchingFolders(withoutExcluded(base)) };
};

/**
 * A shared search opens the files the search itself finds: run again for the
 * link, so photos added later join when they rank, and nothing past the best
 * matches is reachable whatever the visitor searches for.
 */
const resolveSearchResultsShareFilter = async (
  shareScope: ShareScope<unknown>,
  database: ShareScopeDatabase,
  withoutExcluded: (filter: FilterElement) => FilterElement,
): Promise<FilterElement> => {
  const base = shareScope.filter ?? {};
  const { ranked, strength, parts } = await searchLibrary(database, {
    query: shareScope.semanticQuery?.trim() ?? "",
    filter: withoutExcluded(base),
    // Judged as the owner's own search was, so the link holds what they saw.
    within: {},
    ...(shareScope.searchSources ? { sources: shareScope.searchSources } : {}),
    candidateLimit: SHARED_SEARCH_MAX_FILES,
  });
  // A link must not hold fewer photos for ten minutes because a model was
  // still loading: fail this request and let the next one try again. What went
  // wrong is in the log, not in the answer to a visitor.
  if (Object.values(parts).some(({ result }) => result.status === "rejected")) {
    throw new ShareScopeError("The shared search isn't ready yet", 503);
  }
  const shown = ranked.slice(0, strength.weak ? CLOSEST_RESULTS : SHARED_SEARCH_MAX_FILES);
  return combineFilters([
    base,
    { relativePath: shown.map(({ folder, fileName }) => joinPath(folder, fileName)) },
  ]);
};

/** Links minted before searches were shared by their results; see `searchResults`. */
const resolveSemanticShareFilter = async (
  shareScope: ShareScope<unknown>,
): Promise<FilterElement> => {
  const baseFilter = shareScope.filter ?? {};
  const semanticQuery = shareScope.semanticQuery?.trim() ?? "";
  // A share's text matching stays on transcripts: widening it to captions,
  // tags and paths would silently grant existing links more photos. Tokens
  // minted before the two kinds merged name the old sources; those keep
  // exactly the searches they named rather than gaining the rest of the kind.
  const partsFor = (source: string): Array<"image" | "audio" | "transcript"> => {
    if (source === "image" || source === "audio" || source === "transcript")
      return [source];
    if (toSearchSource(source) === "semantic") return ["image", "audio"];
    return toSearchSource(source) === "text" ? ["transcript"] : [];
  };
  const named = [
    ...new Set((shareScope.searchSources ?? [...SEARCH_SOURCES]).flatMap(partsFor)),
  ];
  // Nothing recognisable still has to narrow by the query, never drop it.
  const parts = named.length > 0 ? named : SEARCH_SOURCES.flatMap(partsFor);

  try {
    const semanticFilters = await Promise.all(
      parts.map(async (part): Promise<FilterElement> => {
        if (part === "image") {
          const queryVector = await withTimeout(embedText(semanticQuery), "clip");
          return {
            semanticImage: {
              queryVector: Array.from(queryVector),
              minSimilarity: config().search.clipMinSimilarity,
            },
          };
        }

        if (part === "audio") {
          const queryVector = await withTimeout(embedTextWithClap(semanticQuery), "clap");
          return {
            semanticAudio: {
              queryVector: Array.from(queryVector),
              minSimilarity: config().shareScope.clapMinSimilarity,
            },
          };
        }

        return { transcriptSearch: { includes: semanticQuery } };
      }),
    );

    const semanticFilter =
      semanticFilters.length === 1
        ? (semanticFilters[0] ?? {})
        : { operation: "or" as const, conditions: semanticFilters };
    return combineFilters([baseFilter, semanticFilter]);
  } catch (error) {
    throw new ShareScopeError(
      error instanceof Error ? error.message : String(error),
      503,
    );
  }
};
