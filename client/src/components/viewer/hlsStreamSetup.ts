import Hls from "hls.js";
import { attemptSync } from "../../result";

// hls.js plumbing for the viewer's adaptive streams: reading the full length
// the server reports, showing it on the scrubber while the event playlist is
// still growing, and recovering from transient errors in place.

type DefaultLoader = InstanceType<typeof Hls.DefaultConfig.loader>;
type DefaultLoadArgs = Parameters<DefaultLoader["load"]>;

type ResponseHeaders = Pick<XMLHttpRequest, "getResponseHeader">;

// hls.js's XHR loader hands back the XMLHttpRequest itself as `networkDetails`;
// accept a `{ xhr }` wrapper too.
export const responseOf = (networkDetails: unknown): ResponseHeaders | undefined => {
  if (typeof networkDetails !== "object" || networkDetails === null) return undefined;
  if (typeof (networkDetails as XMLHttpRequest).getResponseHeader === "function") {
    return networkDetails as XMLHttpRequest;
  }
  return (networkDetails as { xhr?: XMLHttpRequest }).xhr;
};

/**
 * A loader that reports the `X-Content-Duration` header of manifest and level
 * playlist responses: the whole video's length, known before the on-the-fly
 * playlist lists every segment.
 */
export const createDurationCapturingLoader = (
  BaseLoader: typeof Hls.DefaultConfig.loader,
  onDuration: (durationS: number) => void,
) =>
  class DurationCapturingLoader extends BaseLoader {
    load(...args: DefaultLoadArgs) {
      const [context, config, callbacks] = args;
      const originalOnSuccess = callbacks.onSuccess;
      callbacks.onSuccess = (...onSuccessArgs) => {
        const [, , callbackContext, networkDetails] = onSuccessArgs;
        const response = responseOf(networkDetails);
        const requestType =
          typeof callbackContext === "object" && callbackContext !== null
            ? (callbackContext as { type?: string }).type
            : undefined;

        if ((requestType === "manifest" || requestType === "level") && response) {
          const durationHeader = response.getResponseHeader("X-Content-Duration");
          if (durationHeader) {
            const parsed = parseFloat(durationHeader);
            if (Number.isFinite(parsed) && parsed > 0) onDuration(parsed);
          }
        }
        originalOnSuccess(...onSuccessArgs);
      };
      super.load(context, config, callbacks);
    }
  };

type HlsMediaWithSource = HTMLMediaElement & {
  mediaSource?: MediaSource & { updating?: boolean };
};

/**
 * Sets the MediaSource's duration so the scrubber shows the total length even
 * while the event playlist is still growing (no #EXT-X-ENDLIST yet). Returns
 * true once it was set; false means try again later (call it after buffer
 * appends and playlist loads, when no append is in progress).
 */
export const applyMediaSourceDuration = (
  hls: Hls,
  durationS: number | undefined,
): boolean => {
  if (!(durationS && Number.isFinite(durationS) && durationS > 0)) return false;
  const media = hls.media as HlsMediaWithSource | null;
  const mediaSource = media?.mediaSource;
  // A duration change is refused while a SourceBuffer is mid-append.
  if (
    !mediaSource ||
    mediaSource.readyState !== "open" ||
    [...mediaSource.sourceBuffers].some((buffer) => buffer.updating)
  )
    return false;
  if (media.duration === durationS) return false;
  // It can also be refused when media past `durationS` is already buffered;
  // that resolves itself, so the caller keeps listening and tries again.
  return attemptSync(() => {
    mediaSource.duration = durationS;
  }).ok;
};

/**
 * Recovers from fatal network and media errors in place rather than dropping
 * playback: the raw original is a multi-tens-of-Mbps stream that would buffer
 * far worse over a constrained link. `onUnrecoverable` gets the error details
 * once the recovery budget is spent.
 *
 * The budget is per run of trouble, not per playback: a segment arriving means
 * the stream recovered, so the next hiccup gets the full budget. Without this,
 * the third timeout of a long session ended playback, however far apart the
 * three were.
 */
export const attachHlsErrorRecovery = (
  hls: Hls,
  onUnrecoverable: (details: string) => void,
): void => {
  let mediaRecoveries = 0;
  let networkRecoveries = 0;
  hls.on(Hls.Events.FRAG_LOADED, () => {
    networkRecoveries = 0;
  });
  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    mediaRecoveries = 0;
  });
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < 2) {
      networkRecoveries += 1;
      hls.startLoad();
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
      mediaRecoveries += 1;
      hls.recoverMediaError();
      return;
    }
    onUnrecoverable(data.details);
  });
};
