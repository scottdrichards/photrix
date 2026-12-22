import { Fragment, memo, useMemo, useState } from "react";
import type { TranscriptSegment } from "../../api/api.type";
import { formatDuration } from "./photoInfoFormat";
import css from "./TranscriptPanel.module.css";

/** The words of a caption with each one's character offset. */
const wordsOf = (text: string) =>
  [...text.matchAll(/\S+/g)].map((match) => ({ text: match[0], at: match.index }));

/**
 * Captions are timed per line, not per word, so a word's time is estimated
 * from where it sits in the line.
 */
export const wordTime = (segment: TranscriptSegment, charOffset: number): number =>
  segment.start +
  ((segment.end - segment.start) * charOffset) / Math.max(segment.text.length, 1);

type Props = {
  segments: TranscriptSegment[];
  /** Play the video from this many seconds. */
  onSeek: (seconds: number) => void;
};

/**
 * The video's whole transcript, to read in the info panel. Click a word or a
 * line's time to play from there. Finding a phrase is TranscriptSearch's job.
 *
 * A long video has thousands of words, so none are rendered until it's opened,
 * and they don't render again each time the viewer does.
 */
export const TranscriptPanel = memo(({ segments, onSeek }: Props) => {
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => [...segments].sort((a, b) => a.start - b.start), [segments]);

  return (
    <details className={css.transcript} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={css.summary}>Transcript</summary>
      {open && (
        <ol className={css.lines}>
          {lines.map((segment, index) => (
            <li key={index} className={css.line}>
              <button
                type="button"
                className={css.time}
                onClick={() => onSeek(segment.start)}
                aria-label={`Play from ${formatDuration(segment.start)}`}
              >
                {formatDuration(segment.start)}
              </button>
              <span className={css.text}>
                {wordsOf(segment.text).map((word) => (
                  <Fragment key={word.at}>
                    <button
                      type="button"
                      className={css.word}
                      // The keyboard steps line by line, through the times.
                      tabIndex={-1}
                      onClick={() => onSeek(wordTime(segment, word.at))}
                    >
                      {word.text}
                    </button>{" "}
                  </Fragment>
                ))}
              </span>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
});
TranscriptPanel.displayName = "TranscriptPanel";
