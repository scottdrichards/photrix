import { ImageSparkle24Regular, TextDescription24Regular } from "@fluentui/react-icons";
import { SEARCH_SUB_SOURCES, type SearchSubSource } from "@photrix/filter-contract";
import type { SearchSource } from "../../../api";
import css from "../ThumbnailTile.module.css";

const SOURCE_LABELS: Record<SearchSource, string> = {
  semantic: "Semantic match",
  text: "Text match",
};

const PART_LABELS: Record<SearchSubSource, string> = {
  image: "image content",
  audio: "sound or music",
  metadata: "name or tag",
  caption: "caption",
  transcript: "transcript",
  path: "folder or file name",
};

/** "0:42" / "1:02:05", for the moment in a video a search matched. */
const formatMatchTime = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

/**
 * "Text match: caption, folder or file name". The individual searches name
 * what matched; a video matched on image content names the moment
 * (feedback #150).
 */
const sourceLabel = (
  source: SearchSource,
  matchedBy: readonly SearchSubSource[] | undefined,
  matchMs: number | undefined,
): string => {
  const parts = (matchedBy ?? [])
    .filter((part) => SEARCH_SUB_SOURCES[source].includes(part))
    .map((part) =>
      part === "image" && matchMs !== undefined
        ? `${PART_LABELS.image} at ${formatMatchTime(matchMs)}`
        : PART_LABELS[part],
    );
  return parts.length > 0
    ? `${SOURCE_LABELS[source]}: ${parts.join(", ")}`
    : SOURCE_LABELS[source];
};

const SOURCE_ICONS: Record<SearchSource, React.ReactNode> = {
  semantic: <ImageSparkle24Regular fontSize={14} />,
  text: <TextDescription24Regular fontSize={14} />,
};

type SearchMatchBadgesProps = {
  sources: readonly SearchSource[];
  matchedBy: readonly SearchSubSource[] | undefined;
  matchMs: number | undefined;
};

/** One small icon per search that matched the tile, each titled with what it matched on. */
export const SearchMatchBadges: React.FC<SearchMatchBadgesProps> = ({
  sources,
  matchedBy,
  matchMs,
}) => (
  <span
    className={css.sourceBadges}
    aria-label={`Matched by: ${sources.map((s) => sourceLabel(s, matchedBy, matchMs)).join("; ")}`}
  >
    {sources.map((source) => (
      <span
        key={source}
        className={css.sourceBadge}
        title={sourceLabel(source, matchedBy, matchMs)}
      >
        {SOURCE_ICONS[source]}
      </span>
    ))}
  </span>
);
