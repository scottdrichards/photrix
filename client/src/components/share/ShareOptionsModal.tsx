import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PhotoItem } from "../../api";
import css from "./ShareOptionsModal.module.css";
import { logFailure } from "../../logFailure";
import { attempt } from "../../result";
import { mintSelectionLink } from "../../api/share";
import { copyToClipboard } from "../../copyToClipboard";
import { ShareLinkModal } from "./ShareLinkModal";
import { fitsOneShare, WEB_SHARE_MAX_FILES } from "./webShareLimits";
import {
  type ShareQuality,
  type DownloadItem,
  type QualityDef,
  QUALITIES,
  isAlreadyWebSafe,
  isSmallEnough,
  getImageShareUrl,
  getImageFilename,
  isHeicLikeOriginal,
  getVideoShareUrl,
  getVideoShareFilename,
  getVideoShareMimeType,
  getVideoDownloads,
} from "./shareQuality";

type ShareAction = "share" | "download";
type PreparedAction =
  | { kind: "share"; files: File[]; quality: ShareQuality }
  // Too many files or bytes for one share sheet: offer a link or a download.
  | { kind: "overLimit"; quality: ShareQuality }
  | { kind: "download"; imageFiles: File[]; videoDownloads: DownloadItem[] };

const triggerDownload = (url: string, filename: string) => {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

/** "photo", "videos", "items": what a set of files is called in the sheet's wording. */
const nounFor = (photos: PhotoItem[], count = photos.length): string => {
  const videos = photos.filter((photo) => photo.mediaType === "video").length;
  const singular = count === 1;
  if (photos.length > 0 && videos === photos.length) return singular ? "video" : "videos";
  if (videos === 0) return singular ? "photo" : "photos";
  return singular ? "item" : "items";
};

/** The promise a selection link makes, in the sheet and in the link dialog. */
const fixedLinkNote = (photos: PhotoItem[], count = photos.length): string =>
  count === 1
    ? `Only this ${nounFor(photos, 1)}. Nothing new is ever added to the link.`
    : `Only these ${count.toLocaleString()} ${nounFor(photos, count)}. Nothing new is ever added to the link.`;

type Props = {
  photos: PhotoItem[];
  mode?: ShareAction;
  onClose: () => void;
  portalRoot?: Element | DocumentFragment | null;
  /**
   * Offer "Copy link" to exactly these files. False for a share-link visitor,
   * who can't mint links of their own but can still send the files.
   */
  canLink?: boolean;
  /** The search these files were picked from; goes in the title of a link to them. */
  search?: string;
  /** Offers a link to the whole view the files were picked from, beside the link to just them. */
  viewLink?: {
    /** What the view holds: "Everything your search “beach” finds". */
    holds: string;
    /** Makes the link and shows it; resolves false when that failed. */
    share: () => Promise<boolean>;
  };
};

export const ShareOptionsModal: React.FC<Props> = ({
  photos,
  mode = "share",
  onClose,
  portalRoot,
  canLink = true,
  search,
  viewLink,
}) => {
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preparedAction, setPreparedAction] = useState<PreparedAction | null>(null);
  const [link, setLink] = useState<{ url: string; copied: boolean; count: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const portalTarget = portalRoot ?? document.body;

  const images = photos.filter((p) => p.mediaType !== "video");
  const videos = photos.filter((p) => p.mediaType === "video");
  const hasVideos = videos.length > 0;
  const hasImages = images.length > 0;
  const actionLabel = mode === "download" ? "Download" : "Share";

  // Only offer a quality tier if it would change at least one selected
  // image's output — e.g. don't offer "web-safe" for an already-JPEG photo,
  // and don't offer "smaller size" when every image is already small.
  // Any video keeps both tiers available: each is a real converted MP4.
  const showWebSafeFull =
    !hasImages || hasVideos || images.some((p) => !isAlreadyWebSafe(p));
  const showWebSafeSmall =
    !hasImages || hasVideos || images.some((p) => !isSmallEnough(p));
  const visibleQualities = QUALITIES.filter((q) => {
    if (q.id === "websafe-full") return showWebSafeFull;
    if (q.id === "websafe-small") return showWebSafeSmall;
    return true;
  });

  const triggerDownloads = (items: DownloadItem[]) => {
    for (const item of items) {
      triggerDownload(item.url, item.filename);
    }
  };

  // Offer `files` as a download instead: images from the bytes already fetched,
  // videos from their URL, so the download never depends on the share blobs.
  const downloadInstead = (files: File[], quality: ShareQuality, message: string) => {
    const names = new Set(files.map((file) => file.name));
    setPreparedAction({
      kind: "download",
      imageFiles: files.filter((file) => !file.type.startsWith("video/")),
      videoDownloads: getVideoDownloads(
        videos.filter((video) => names.has(getVideoShareFilename(video, quality))),
        quality,
      ),
    });
    setError(message);
    setProgress(null);
  };

  // Download straight from each file's URL: nothing is fetched into memory.
  const downloadFromUrls = (quality: ShareQuality, signal?: AbortSignal) => {
    const itemsToDownload = [
      ...images.map((photo) => ({
        url: getImageShareUrl(photo, quality),
        filename: getImageFilename(photo, quality),
      })),
      ...getVideoDownloads(videos, quality),
    ];
    for (const item of itemsToDownload) {
      if (signal?.aborted) return;
      triggerDownload(item.url, item.filename);
    }
  };

  // A link to exactly these files: the first choice for a selection, and the
  // way out when it is too big to share as files. The server keeps the list,
  // so the URL stays short however many files there are.
  const shareAsLink = async () => {
    setError(null);
    setProgress("Creating link…");
    const result = await attempt(mintSelectionLink(photos.map((photo) => photo.path), search));
    if (!result.ok) {
      setProgress(null);
      logFailure("share.selectionLink.failed", "Could not create a link to the selection")(
        result.error,
      );
      setError("Couldn't create a link. Try sending the files instead.");
      return;
    }
    // Copy straight away; the link dialog offers Copy again from a fresh tap
    // in case the browser refuses a copy made after a network round trip.
    const copied = await attempt(copyToClipboard(result.value.url));
    setProgress(null);
    setLink({
      url: result.value.url,
      copied: copied.ok && copied.value,
      count: result.value.count ?? photos.length,
    });
  };

  // The view's link is the caller's to make and show, since it isn't about these files.
  const shareView = async () => {
    if (!viewLink) return;
    setError(null);
    setProgress("Creating link…");
    if (await viewLink.share()) {
      onClose();
      return;
    }
    setProgress(null);
    setError("Couldn't create a link. Try sending the files instead.");
  };

  const handlePreparedAction = async () => {
    if (!preparedAction) return;

    setError(null);

    if (preparedAction.kind === "download") {
      for (const file of preparedAction.imageFiles) {
        const objectUrl = URL.createObjectURL(file);
        triggerDownload(objectUrl, file.name);
        URL.revokeObjectURL(objectUrl);
      }

      if (preparedAction.videoDownloads.length > 0) {
        triggerDownloads(preparedAction.videoDownloads);
      }

      onClose();
      return;
    }

    if (preparedAction.kind === "overLimit") {
      downloadFromUrls(preparedAction.quality);
      onClose();
      return;
    }

    if (typeof navigator.share !== "function") return;

    setProgress("Opening share sheet…");

    try {
      await navigator.share({ files: preparedAction.files });
      onClose();
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        setProgress(null);
        return;
      }
      downloadInstead(
        preparedAction.files,
        preparedAction.quality,
        "Sharing failed on this browser. The files are ready to download instead.",
      );
    }
  };

  const handleAction = async (quality: ShareQuality) => {
    setError(null);
    setPreparedAction(null);
    const abort = new AbortController();
    abortRef.current = abort;

    try {
      if (mode === "download") {
        if (photos.length > 0) {
          setProgress(
            photos.length === 1 ? "Starting download…" : `Starting ${photos.length} downloads…`,
          );
        }
        downloadFromUrls(quality, abort.signal);
        onClose();
        return;
      }

      // Over the browser's share limit before anything is fetched: by count, or
      // for originals by their stored size. Offer a link or a download instead
      // of fetching everything only for the share to be refused.
      const knownSizes = photos.map((photo) =>
        quality === "original" ? photo.metadata?.sizeInBytes : undefined,
      );
      if (!fitsOneShare(knownSizes)) {
        setPreparedAction({ kind: "overLimit", quality });
        return;
      }

      setProgress("Preparing…");

      // Images: fetch as blobs so the OS share sheet can pass them to other apps
      const imageFiles: File[] = [];
      for (let i = 0; i < images.length; i++) {
        if (abort.signal.aborted) return;
        const photo = images[i];
        setProgress(
          images.length > 1
            ? `Preparing image ${i + 1} of ${images.length}…`
            : "Preparing image…",
        );
        const url = getImageShareUrl(photo, quality);
        const response = await fetch(url, { signal: abort.signal });
        if (!response.ok) throw new Error(`Failed to fetch ${photo.name}`);
        const blob = await response.blob();
        imageFiles.push(
          new File([blob], getImageFilename(photo, quality), { type: blob.type }),
        );
      }

      if (abort.signal.aborted) return;

      const hasNativeShare = typeof navigator.share === "function";
      const shouldTryOriginalHeicShare =
        hasNativeShare && images.some((photo) => isHeicLikeOriginal(photo, quality));

      // Check whether the OS can share these file types at all *before*
      // fetching potentially gigabyte-sized video bytes into memory for
      // nothing — probe with zero-byte placeholder files of the right type.
      const dummyVideoFiles = videos.map(
        (video) =>
          new File([""], getVideoShareFilename(video, quality), {
            type: getVideoShareMimeType(video, quality),
          }),
      );
      const probeFiles = [...imageFiles, ...dummyVideoFiles];
      const canShareFiles =
        hasNativeShare &&
        (shouldTryOriginalHeicShare ||
          typeof navigator.canShare !== "function" ||
          navigator.canShare({ files: probeFiles }));

      if (canShareFiles) {
        // Videos: fetch the real file too, same as images, so the share
        // sheet gets the actual video — only reached once canShareFiles
        // confirms the OS can use it, so an unsupported device never pays
        // for the full download.
        const videoFiles: File[] = [];
        for (let i = 0; i < videos.length; i++) {
          if (abort.signal.aborted) return;
          const video = videos[i];
          // A converted video is encoded on request, which takes a while
          // for a long clip — say so rather than look stuck.
          const verb = quality === "original" ? "Preparing" : "Converting";
          setProgress(
            videos.length > 1
              ? `${verb} video ${i + 1} of ${videos.length}…`
              : `${verb} video…`,
          );
          const response = await fetch(getVideoShareUrl(video, quality), {
            signal: abort.signal,
          });
          if (!response.ok) throw new Error(`Failed to fetch ${video.name}`);
          const blob = await response.blob();
          videoFiles.push(
            new File([blob], getVideoShareFilename(video, quality), {
              type: blob.type || getVideoShareMimeType(video, quality),
            }),
          );
        }

        if (abort.signal.aborted) return;

        const allFiles = [...imageFiles, ...videoFiles];
        if (allFiles.length > 0) {
          // Native file share is gesture-sensitive, so after any async
          // prepare step we defer the real browser action to a second
          // explicit tap.
          // Converted sizes are only known now.
          if (!fitsOneShare(allFiles.map((file) => file.size))) {
            setPreparedAction({ kind: "overLimit", quality });
            setProgress(null);
            return;
          }
          setPreparedAction({ kind: "share", files: allFiles, quality });
          setProgress(null);
          return;
        }
      }

      // Can't (or don't need to) share files — fall back to the download
      // flow, still gated behind an explicit second tap so a long prepare
      // step can't sever the eventual save action from user intent. Videos
      // never blob-load here (they can be gigabytes); the browser downloads
      // them directly from their original URL.
      if (imageFiles.length > 0 || videos.length > 0) {
        setPreparedAction({
          kind: "download",
          imageFiles,
          videoDownloads: getVideoDownloads(videos, quality),
        });
        setProgress(null);
        return;
      }

      onClose();
    } catch (err) {
      if (err instanceof Error && (err.name === "AbortError" || abort.signal.aborted))
        return;
      setError("Something went wrong. Please try again.");
      setProgress(null);
    }
  };

  const handleClose = () => {
    abortRef.current?.abort();
    setPreparedAction(null);
    onClose();
  };

  // Close on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const count = photos.length;
  const noun = count === 1 ? "item" : "items";

  const getDesc = (q: QualityDef) => {
    if (hasImages && hasVideos) return `${q.imageDesc} · ${q.videoDesc}`;
    if (hasVideos) return q.videoDesc;
    return q.imageDesc;
  };

  if (link) {
    return (
      <ShareLinkModal
        url={link.url}
        copied={link.copied}
        onClose={onClose}
        portalRoot={portalRoot}
        title={link.count === 1 ? `Link to 1 ${nounFor(photos, 1)}` : `Link to ${link.count.toLocaleString()} ${nounFor(photos, link.count)}`}
        note={fixedLinkNote(photos, link.count)}
      />
    );
  }

  const offersLink = mode === "share" && canLink;

  return createPortal(
    <div
      className={css.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      role="presentation"
    >
      <div
        className={css.sheet}
        role="dialog"
        aria-modal="true"
        aria-label={`${actionLabel} ${count} ${noun}`}
      >
        <div className={css.handle} />
        <h3 className={css.title}>
          {actionLabel} {count} {noun}
        </h3>

        {hasVideos && (
          <p className={css.videoNote}>
            {mode === "share"
              ? "Everything is shared via the system share sheet as the real file (falls back to downloading if your device can't share it directly)."
              : "Web-safe and smaller videos are converted to MP4 first, which can take a minute for a long clip."}
          </p>
        )}

        {progress ? (
          <div className={css.progress}>
            <div className={css.spinner} />
            {progress}
          </div>
        ) : preparedAction ? (
          <div className={css.readyState}>
            <p className={css.readyMessage}>
              {preparedAction.kind === "share"
                ? "Files are ready. Tap Share to open the system share sheet."
                : preparedAction.kind === "overLimit"
                  ? `Too much to share as files: the share sheet takes at most ${WEB_SHARE_MAX_FILES} files or 50 MB. Share a link to ${count === 1 ? "it" : `these ${count}`} instead, or download ${count === 1 ? "it" : "them"}.`
                  : "Files are ready. Tap Download to save them."}
            </p>
            <div className={css.readyActions}>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => {
                  setPreparedAction(null);
                  setError(null);
                }}
              >
                Back
              </button>
              {preparedAction.kind === "overLimit" ? (
                <>
                  <button type="button" className="btn btn-subtle" onClick={() => void handlePreparedAction()}>
                    Download
                  </button>
                  <button type="button" className="btn" onClick={() => void shareAsLink()}>
                    Share link
                  </button>
                </>
              ) : (
                <button type="button" className="btn" onClick={() => void handlePreparedAction()}>
                  {preparedAction.kind === "share" ? "Share" : "Download"}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className={css.options}>
            {offersLink && (
              <>
                <button
                  className={`${css.option} ${css.optionPrimary}`}
                  onClick={() => void shareAsLink()}
                >
                  <span className={css.optionLabel}>Copy link</span>
                  <span className={css.optionDesc}>{fixedLinkNote(photos)}</span>
                </button>
                {viewLink && (
                  <button className={css.option} onClick={() => void shareView()}>
                    <span className={css.optionLabel}>Share the whole view</span>
                    <span className={css.optionDesc}>
                      {viewLink.holds}
                      {count === 1 ? `, opened on this ${nounFor(photos, 1)}.` : ", not only these."}{" "}
                      New photos that match join it.
                    </span>
                  </button>
                )}
                <h4 className={css.sectionLabel}>Send files</h4>
              </>
            )}
            {visibleQualities.map((q) => (
              <button
                key={q.id}
                className={css.option}
                onClick={() => void handleAction(q.id)}
              >
                <span className={css.optionLabel}>{q.label}</span>
                <span className={css.optionDesc}>{getDesc(q)}</span>
              </button>
            ))}
          </div>
        )}

        {error && <p className={css.error}>{error}</p>}

        <button className={`btn btn-subtle ${css.cancel}`} onClick={handleClose}>
          Cancel
        </button>
      </div>
    </div>,
    portalTarget,
  );
};
