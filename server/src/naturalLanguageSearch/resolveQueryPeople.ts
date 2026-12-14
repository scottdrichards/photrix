import type {
  InterpretedFilterChip,
  InterpretedPersonAlternative,
} from "@photrix/filter-contract";
import {
  joinedPhrases,
  normalizeForMatch,
  queryMentions,
  typedWordsNaming,
  withSourceText,
} from "./queryEvidence.ts";
import type { VocabularyPerson } from "./searchVocabulary.ts";

/** How many other people a person chip offers to swap to. */
const MAX_PERSON_ALTERNATIVES = 8;

/**
 * Which of the library's people a search means: the names the model returned,
 * checked against the library and the query's own words, plus both sides of
 * an "A and B" the model only half answered. Returns the face clusters and
 * tagged names to filter on, a chip for each, and the names it couldn't place.
 */
export const resolveQueryPeople = ({
  query,
  requestedNames,
  knownPeople,
}: {
  /** The trimmed query as typed. */
  query: string;
  /** The names the model returned, deduplicated. */
  requestedNames: string[];
  knownPeople: VocabularyPerson[];
}) => {
  const chips: InterpretedFilterChip[] = [];
  const ignored: string[] = [];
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
      .filter((word) => normalizeForMatch(word) && queryMentions(query, word))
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
        typedWordsNaming(query, match.name),
      ),
    );
  };
  for (const requested of requestedNames) {
    const normalizedRequested = normalizeForMatch(requested);
    const requestedWords = requested.split(/\s+/).map(normalizeForMatch).filter(Boolean);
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
      if (queryMentions(query, requested, { matchAnyWord: true })) {
        ignored.push(requested);
      }
      continue;
    }
    // A real person the user never asked for is the worst case: the filter looks
    // legitimate and quietly empties the grid. Require the name in the query.
    if (!queryMentions(query, match.name, { matchAnyWord: true })) continue;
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
  for (const { left, right } of joinedPhrases(query)) {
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
      else if (
        !ignored.some(
          (entry) => normalizeForMatch(entry) === normalizeForMatch(tokens[0]),
        )
      ) {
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
      (alternative) =>
        !clusterIds.includes(alternative.value) &&
        !taggedNames.includes(alternative.value),
    );
    if (chip.alternatives.length === 0) delete chip.alternatives;
  }

  return { clusterIds, taggedNames, chosenNames, chips, ignored };
};
