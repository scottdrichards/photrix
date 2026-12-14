import type { SearchSource } from "../../api";
import type { Phase } from "./searchStatusRows";
import css from "./SearchStatus.module.css";

const RING_SIZE = 20;
const RING_RADIUS = 8;
const RING_GAP_DEG = 18;

/**
 * One arc per kind of matching. While searching, each arc fills as its source
 * gets going; otherwise a source that is switched off leaves a gap, so the
 * icon itself shows a partial search. `check` draws a tick inside: a finished
 * search that left some kinds of matching out.
 */
export const SourceRing = ({
  phases,
  spinning,
  check,
}: {
  phases: { source: SearchSource; phase: Phase }[];
  spinning: boolean;
  check?: boolean;
}) => {
  const count = Math.max(phases.length, 1);
  const sweep = 360 / count;
  const circumference = 2 * Math.PI * RING_RADIUS;
  const arcLength = (circumference * (sweep - RING_GAP_DEG)) / 360;
  const c = RING_SIZE / 2;
  return (
    <svg
      className={css.ring}
      data-spinning={spinning || undefined}
      width={RING_SIZE}
      height={RING_SIZE}
      viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
      aria-hidden="true"
    >
      {phases.map((row, i) => (
        <circle
          key={row.source}
          className={css.segment}
          data-phase={row.phase}
          cx={c}
          cy={c}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeDasharray={`${arcLength} ${circumference}`}
          transform={`rotate(${-90 + i * sweep + RING_GAP_DEG / 2} ${c} ${c})`}
        />
      ))}
      {check && (
        <path
          className={css.innerCheck}
          d={`M ${c - 3.5} ${c} L ${c - 1} ${c + 2.5} L ${c + 3.5} ${c - 2.5}`}
          fill="none"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
};
