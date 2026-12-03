import type {
  InterpretedFilterChip,
  InterpretedPersonAlternative,
  InterpretedSearchFilter,
  SearchInterpretation,
} from "@photrix/filter-contract";
import { getLogger } from "../observability/logger.ts";
import { ollamaGenerate } from "../shareDescription/ollamaGenerate.ts";
import {
  extractDateIntent,
  hasTemporalEvidence,
  joinedPhrases,
  mediaTypeEvidence,
  queryMentions,
  ratingEvidence,
  typedDateWords,
  typedMediaWords,
  typedRatingWords,
  typedWordsNaming,
  withoutNames,
  yearsInQuery,
} from "./queryEvidence.ts";
import { resolveDateIntent } from "./resolveDateIntent.ts";
import type { SearchVocabulary, VocabularyPerson } from "./searchVocabulary.ts";
import { config } from "../config/config.ts";

const log = getLogger("interpretSearchQuery");

/**
 * The search waits for this answer (PHOTRIX_NL_SEARCH_TIMEOUT_MS, 3 s by
 * default), so the deadline is short on purpose. A warm llama3.2:3b on a GPU
 * answers this prompt in well under a second; on CPU the same prompt was
 * measured at over 40 s, which no search should wait for. Past the deadline
 * the query is searched as typed and the UI says the AI filters timed out.
 */

/** Enough tokens for the JSON object below; anything longer is a runaway answer. */
const NUM_PREDICT = 120;

/** Longest query worth sending — beyond this it is a paste, not a search. */
const MAX_QUERY_LENGTH = 200;

/** How many other people a person chip offers to swap to. */
const MAX_PERSON_ALTERNATIVES = 8;

/** Cap on the leftover free-text handed to CLIP. */
const MAX_VISUAL_LENGTH = 120;

// Kept deliberately short. The Ollama box prices a request mostly by prompt
// length — the original three-times-longer prompt (which also taught the model a
// date grammar) measured 30s per query against 3s for a small one, and dates are
// parsed from the query text here anyway, far more reliably than the 3B model
// managed. So the model is asked for only what it is actually good at: spotting
// which known person/folder a sentence refers to and what is left describing the
// picture. Anything it does return is still validated and evidence-checked.
const SYSTEM_PROMPT = `Convert a photo search request into JSON. Reply with one JSON object, nothing else.

Keys, all optional — omit any that do not apply:
"people": a JSON array of every person named in the request, copied exactly from the People list. A request can name two or more people at once — list all of them, not just the first.
"folder": one name copied exactly from the Folders list
"mediaType": "photo" or "video"
"minRating": 1-5
"visual": what the picture shows (scene, objects, activity)

Example: "Ben and Aunt May at the lake" -> {"people": ["Ben", "Aunt May"], "visual": "at the lake"}

Never invent a person or folder that is not on the lists. Keep names, dates, folders and media words out of "visual".`;

type RawInterpretation = {
  people?: unknown;
  folder?: unknown;
  mediaType?: unknown;
  minRating?: unknown;
  date?: unknown;
  visual?: unknown;
};

/** Injectable so tests exercise the schema/grounding logic without a model. */
export type GenerateFn = (
  system: string,
  prompt: string,
  options: { numPredict: number; timeoutMs: number; json: boolean },
) => Promise<string | null>;

const buildPrompt = (query: string, vocabulary: SearchVocabulary): string => {
  const people = vocabulary.people.map(({ name }) => name);
  return [
    people.length > 0 ? `People list: ${people.join(", ")}` : "People list: (none)",
    vocabulary.folders.length > 0
      ? `Folders list: ${vocabulary.folders.join(", ")}`
      : "Folders list: (none)",
    "",
    `Request: ${query}`,
    "JSON:",
  ].join("\n");
};

/**
 * Pull the JSON object out of a model answer.
 *
 * Even in JSON mode a small model prepends prose or wraps the object in a fence
 * often enough to matter, so take the outermost braces rather than trusting the
 * whole string to parse.
 */
const parseJsonObject = (text: string): RawInterpretation | null => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

/** Match loosely enough to survive case and punctuation, never loosely enough to guess. */
const normalizeForMatch = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();

const asStringList = (value: unknown): string[] => {
  // The model is asked for an array, but a small model occasionally answers a
  // multi-person request with one comma-joined string instead (observed live:
  // `"Scott Douglas Richards,Linda Simmons Richards"`). No vocabulary name
  // contains a comma, so splitting one is safe and recovers the second
  // person rather than treating the pair as a single unmatchable string.
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  return values
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.length <= 80);
};

const dedupe = (values: string[]) => [...new Set(values)];

/** Attach the typed words behind a chip, when any can be pointed to. */
const withSourceText = (
  chip: InterpretedFilterChip,
  sourceText: string,
): InterpretedFilterChip => (sourceText ? { ...chip, sourceText } : chip);

type InterpretOptions = {
  query: string;
  vocabulary: SearchVocabulary;
  /** Request time — relative dates resolve against this, never a build constant. */
  now?: number;
  generate?: GenerateFn;
  /** Deadline for the model's answer. Default PHOTRIX_NL_SEARCH_TIMEOUT_MS. */
  timeoutMs?: number;
};

/**
 * Translate a natural-language search into the app's structured filters.
 *
 * Everything the model produces is treated as a suggestion that must survive
 * validation: names and folders have to exist in the supplied vocabulary, dates
 * are re-derived here from a relative intent, and any field that fails is
 * dropped (and reported in `ignored`) rather than applied. When nothing
 * survives — or the model is unavailable, slow, or answers with garbage — the
 * result is `interpreted: false` and the caller runs the query as a plain
 * semantic search, exactly as before this feature existed.
 */
export const interpretSearchQuery = async ({
  query,
  vocabulary,
  now = Date.now(),
  generate = ollamaGenerate,
  timeoutMs = config().search.naturalLanguageTimeoutMs,
}: InterpretOptions): Promise<SearchInterpretation> => {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return { interpreted: false, reason: "empty-query" };
  if (trimmedQuery.length > MAX_QUERY_LENGTH) {
    return { interpreted: false, reason: "empty-query" };
  }

  let answer: string | null;
  try {
    answer = await generate(SYSTEM_PROMPT, buildPrompt(trimmedQuery, vocabulary), {
      numPredict: NUM_PREDICT,
      timeoutMs,
      json: true,
    });
  } catch (error) {
    // ollamaGenerate swallows its own failures, but a stubbed/other generator
    // may throw; a search must never fail because of the enhancement path.
    log.warn({ err: error }, "query interpretation failed");
    return { interpreted: false, reason: "error" };
  }

  if (!answer) return { interpreted: false, reason: "unavailable" };

  const raw = parseJsonObject(answer);
  if (!raw) {
    // Only the length: the model's answer restates the user's query.
    log.warn({ answerLength: answer.length }, "query interpretation was not JSON");
    return { interpreted: false, reason: "malformed" };
  }

  const filter: InterpretedSearchFilter = {};
  const chips: InterpretedFilterChip[] = [];
  const ignored: string[] = [];

  // People — only names that exist in this library. A named face cluster wins
  // over the metadata tag: it filters on recognized faces rather than on
  // whatever the file happened to be tagged with.
  // Matched against everyone the library knows, not only the few the prompt
  // lists: the model copies a name out of the query whether or not it was on
  // the list, and that name used to be reported as "ignored" (feedback #193).
  const knownPeople = vocabulary.knownPeople ?? vocabulary.people;
  const peopleByName = new Map(
    knownPeople.map((person) => [normalizeForMatch(person.name), person]),
  );
  // Fallback for a partial name: the model is told to "copy exactly from the
  // People list", but a small local model routinely mangles a multi-word name
  // instead of copying it — observed live against "Sarah Johnson Richards":
  // "Sarah", and also "Sarah Johnson" (a plausible-looking but wrong
  // *truncation*, dropping the last word entirely, not just a single missing
  // word). Without this, either shape resolves to no person at all and the
  // search silently falls back to a plain, person-blind CLIP query.
  //
  // A word-for-word candidate is any vocabulary person whose name contains
  // *every* word the model returned — i.e. the model's answer is a subset of
  // theirs, in any order/count. Trust it only when exactly one candidate
  // qualifies; an ambiguous requested word (e.g. "Johnson" alone, shared by
  // several people) must not guess.
  const peopleWithWords = knownPeople.map((person) => ({
    person,
    words: new Set(person.name.split(/\s+/).map(normalizeForMatch).filter(Boolean)),
  }));
  const asAlternative = (person: VocabularyPerson): InterpretedPersonAlternative =>
    person.clusterId
      ? { field: "faceClusterFilter", label: person.name, value: person.clusterId }
      : { field: "peopleInImageFilter", label: person.name, value: person.name };
  // Feedback #170: "rachel" names every Rachel in the library, and the model
  // picks one. Offer the others: everyone whose name has every word of the
  // match that the query actually typed. A query that spells out the full name
  // types every word, so it gets no alternatives.
  const alternativesFor = (match: VocabularyPerson): InterpretedPersonAlternative[] => {
    const typedWords = match.name
      .split(/\s+/)
      .filter((word) => normalizeForMatch(word) && queryMentions(trimmedQuery, word))
      .map(normalizeForMatch);
    if (typedWords.length === 0) return [];
    const seen = new Set([normalizeForMatch(match.name)]);
    const alternatives: InterpretedPersonAlternative[] = [];
    for (const { person, words } of peopleWithWords) {
      const key = normalizeForMatch(person.name);
      if (seen.has(key) || !typedWords.every((word) => words.has(word))) continue;
      seen.add(key);
      alternatives.push(asAlternative(person));
      if (alternatives.length >= MAX_PERSON_ALTERNATIVES) break;
    }
    return alternatives;
  };
  const clusterIds: string[] = [];
  const taggedNames: string[] = [];
  const chosenNames: string[] = [];
  const addPerson = (match: VocabularyPerson) => {
    const chip = asAlternative(match);
    const chosen = chip.field === "faceClusterFilter" ? clusterIds : taggedNames;
    if (chosen.includes(chip.value)) return;
    chosen.push(chip.value);
    chosenNames.push(match.name);
    const alternatives = alternativesFor(match);
    chips.push(
      withSourceText(
        alternatives.length > 0 ? { ...chip, alternatives } : chip,
        typedWordsNaming(trimmedQuery, match.name),
      ),
    );
  };
  for (const requested of dedupe(asStringList(raw.people))) {
    const normalizedRequested = normalizeForMatch(requested);
    const requestedWords = requested
      .split(/\s+/)
      .map(normalizeForMatch)
      .filter(Boolean);
    const subsetCandidates =
      requestedWords.length > 0
        ? peopleWithWords.filter(({ words }) =>
            requestedWords.every((word) => words.has(word)),
          )
        : [];
    const match =
      peopleByName.get(normalizedRequested) ??
      (subsetCandidates.length === 1 ? subsetCandidates[0].person : undefined);
    if (!match) {
      // A name with no textual support at all is a pure hallucination — the
      // People list primed the model even though the query never mentioned
      // anyone. Only surface "ignored" for names the query actually names.
      if (queryMentions(trimmedQuery, requested, { matchAnyWord: true })) {
        ignored.push(requested);
      }
      continue;
    }
    // A real person the user never asked for is the worst case: the filter looks
    // legitimate and quietly empties the grid. Require the name in the query.
    if (!queryMentions(trimmedQuery, match.name, { matchAnyWord: true })) continue;
    addPerson(match);
  }

  // Feedback #193: "Ana and Bo" came back from the model as Ana alone. Where
  // the query joins two phrases and *both* sides name a known person, both
  // were asked for, whatever the model returned. One side alone is not
  // enough ("Rose with a dog", "sunset and May"): a lone name-like word is
  // exactly what the model is there to judge.
  //
  // A side reads outward from the joiner. Its nearest word picks the people
  // with that word in their name, and further words narrow them ("Ana Lee"
  // over "Ana Cruz"). Still ambiguous, it is not guessed at, the same as an
  // ambiguous name from the model.
  const peopleNamedBy = (
    tokens: string[],
  ): { candidates: VocabularyPerson[]; meant: VocabularyPerson[] } => {
    const asWord = (token: string) => normalizeForMatch(token.replace(/'s$/, ""));
    const nearest = tokens[0] ? asWord(tokens[0]) : "";
    if (nearest.length < 2) return { candidates: [], meant: [] };
    let candidates = peopleWithWords.filter(({ words }) => words.has(nearest));
    let matchedWords = 1;
    for (const token of tokens.slice(1, 4)) {
      if (candidates.length <= 1) break;
      const narrowed = candidates.filter(({ words }) => words.has(asWord(token)));
      if (narrowed.length === 0) break;
      candidates = narrowed;
      matchedWords += 1;
    }
    // "Sarah" typed alone means the person called just Sarah, not Sarah Connor.
    const exact = candidates.filter(({ words }) => words.size === matchedWords);
    return {
      candidates: candidates.map(({ person }) => person),
      meant: (exact.length === 1 ? exact : candidates).map(({ person }) => person),
    };
  };
  const isChosen = (person: VocabularyPerson) => chosenNames.includes(person.name);
  for (const { left, right } of joinedPhrases(trimmedQuery)) {
    const sides = [
      { tokens: left, ...peopleNamedBy(left) },
      { tokens: right, ...peopleNamedBy(right) },
    ];
    if (sides.some(({ candidates }) => candidates.length === 0)) continue;
    for (const { tokens, candidates, meant } of sides) {
      // The model already picked someone these words could mean: its choice
      // stands, with the others offered as alternatives (feedback #170).
      if (candidates.some(isChosen)) continue;
      if (meant.length === 1) addPerson(meant[0]);
      else if (!ignored.some((entry) => normalizeForMatch(entry) === normalizeForMatch(tokens[0]))) {
        ignored.push(tokens[0]);
      }
    }
  }
  // A name the model returned in a form that matched nobody, when the join
  // has since found who it meant, was not ignored after all.
  for (let index = ignored.length - 1; index >= 0; index -= 1) {
    if (chosenNames.some((name) => typedWordsNaming(ignored[index], name))) {
      ignored.splice(index, 1);
    }
  }
  // Someone already filtered on is not an alternative to anyone else.
  for (const chip of chips) {
    if (!chip.alternatives) continue;
    chip.alternatives = chip.alternatives.filter(
      (alternative) => !clusterIds.includes(alternative.value) && !taggedNames.includes(alternative.value),
    );
    if (chip.alternatives.length === 0) delete chip.alternatives;
  }
  if (clusterIds.length > 0) filter.faceClusterFilter = clusterIds;
  if (taggedNames.length > 0) filter.peopleInImageFilter = taggedNames;

  // Folder — must be a real folder *and* be named in the query. The model
  // happily answers "Trips" for any query about a trip.
  //
  // Feedback #111: a vocabulary entry can now be a nested "Parent/Child"
  // relative path (see searchVocabulary.ts), not just a bare top-level name.
  // The model is still only ever asked to copy one exact string, and for a
  // nested folder it just as often echoes only the meaningful leaf part
  // ("Beach trip 2024") as the full compound one — a real user's query text
  // almost never mentions the parent category either. So: fall back to
  // matching on each entry's leaf segment when the full-string match misses,
  // and check `queryMentions` against that same leaf, not the whole path.
  if (typeof raw.folder === "string" && raw.folder.trim()) {
    const requested = raw.folder.trim();
    const normalizedRequested = normalizeForMatch(requested);
    const leafOf = (folder: string) =>
      folder.includes("/") ? folder.slice(folder.lastIndexOf("/") + 1) : folder;
    const match =
      vocabulary.folders.find((folder) => normalizeForMatch(folder) === normalizedRequested) ??
      vocabulary.folders.find(
        (folder) => normalizeForMatch(leafOf(folder)) === normalizedRequested,
      );
    if (!match) {
      ignored.push(requested);
    } else if (queryMentions(trimmedQuery, leafOf(match))) {
      filter.path = `${match}/`;
      filter.includeSubfolders = true;
      chips.push(
        withSourceText(
          { field: "path", label: `Folder: ${match}` },
          typedWordsNaming(trimmedQuery, leafOf(match)),
        ),
      );
    }
  }

  // Media type: the query has to actually say "photos" or "videos". Left to
  // itself the model answers "photo" for every query, which hides all videos.
  const mediaType = mediaTypeEvidence(trimmedQuery);
  if (mediaType && (raw.mediaType === mediaType || raw.mediaType === undefined)) {
    filter.mediaTypeFilter = mediaType;
    chips.push(
      withSourceText(
        { field: "mediaTypeFilter", label: mediaType === "photo" ? "Photos only" : "Videos only" },
        typedMediaWords(trimmedQuery),
      ),
    );
  }

  if (
    typeof raw.minRating === "number" &&
    Number.isFinite(raw.minRating) &&
    raw.minRating >= 1 &&
    ratingEvidence(trimmedQuery)
  ) {
    const rating = Math.min(5, Math.round(raw.minRating));
    filter.ratingFilter = { rating, atLeast: true };
    chips.push(
      withSourceText({ field: "ratingFilter", label: `${rating}+ stars` }, typedRatingWords(trimmedQuery)),
    );
  }

  // Dates come from the query's own wording first. The model is a fallback for
  // phrasings the parser misses, and only when the query is temporal at all and
  // any absolute year it claims is literally written in the query.
  const dateIntent = extractDateIntent(trimmedQuery, now);
  const modelDateIsCredible = (intent: unknown): boolean => {
    if (!hasTemporalEvidence(trimmedQuery)) return false;
    const kind = (intent as { kind?: unknown }).kind;
    if (kind !== "year" && kind !== "yearRange") return true;
    const claimed = intent as { year?: number; startYear?: number; endYear?: number };
    const written = new Set(yearsInQuery(trimmedQuery));
    return [claimed.year, claimed.startYear, claimed.endYear]
      .filter((year): year is number => typeof year === "number")
      .every((year) => written.has(year));
  };

  const proposedDate =
    dateIntent ??
    (raw.date !== undefined && raw.date !== null && modelDateIsCredible(raw.date)
      ? raw.date
      : null);
  if (proposedDate !== null) {
    const resolved = resolveDateIntent(proposedDate, now);
    if (resolved) {
      filter.dateRange = { start: resolved.start, end: resolved.end };
      chips.push(
        withSourceText({ field: "dateRange", label: resolved.label }, typedDateWords(trimmedQuery)),
      );
    } else {
      ignored.push("date");
    }
  }

  // Whatever is left describes the picture itself and goes to CLIP unchanged.
  let visual =
    typeof raw.visual === "string" ? raw.visual.trim().slice(0, MAX_VISUAL_LENGTH) : "";
  // The people chips already filter on these names. Left in the text search
  // they match nothing visual, and a model that dropped the second of two
  // names tends to leave it, or just the "with" before it, here.
  if (visual && chosenNames.length > 0) visual = withoutNames(visual, chosenNames);

  // Nothing structured came back: the "interpretation" is just the original
  // query, so say so and let the plain search stand rather than re-rendering the
  // same results behind an AI badge.
  if (chips.length === 0) {
    return { interpreted: false, reason: "no-filters" };
  }

  // Feedback #119: "2022" against a folder literally named "2022" matched
  // the folder (correctly) *and* kept "2022" as the leftover CLIP query —
  // the whole query was consumed by that one structured match, so nothing
  // is actually left to describe. The system prompt already tells the model
  // to keep folders/dates/names out of "visual", but a small model doesn't
  // reliably comply; this enforces it deterministically whenever `visual`
  // is just a verbatim echo of the query some other chip already explains,
  // regardless of which field kept it (folder, date, person, ...).
  if (visual && normalizeForMatch(visual) === normalizeForMatch(trimmedQuery)) {
    visual = "";
  }

  filter.semanticQuery = visual || undefined;
  if (visual) chips.push({ field: "semanticQuery", label: `“${visual}”` });

  log.info(
    // Deliberately no query text: search history is private.
    { chips: chips.length, ignored: ignored.length },
    "query interpreted",
  );

  return { interpreted: true, query: trimmedQuery, filter, chips, ignored };
};
