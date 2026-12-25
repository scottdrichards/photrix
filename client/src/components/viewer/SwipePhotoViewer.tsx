import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PhotoItem } from "../../api";
import { buildViewerImageUrl, pickViewerHeight } from "../../api/photoItem";
import { formatProgressLabel, useProgressiveImageFetch } from "./useProgressiveImageFetch";
import { Spinner } from "../../Spinner";
import type { EditStyle } from "./photoEdit/editAdj";
import css from "./SwipePhotoViewer.module.css";
import { useSwipeZoomGestures } from "./useSwipeZoomGestures";

// How long the full-resolution image takes to fade in over its low-res
// underlay. The underlay goes when that fade ends, never during it.
const IMAGE_FADE_MS = 220;
// Fallback for a fade whose transitionend never arrives (no transition
// support, an interrupted fade). A timer of exactly IMAGE_FADE_MS was not
// enough: under load the fade starts frames late and the underlay left early.
const UNDERLAY_RETIRE_FALLBACK_MS = IMAGE_FADE_MS + 600;

const readAspect = (item: PhotoItem | null | undefined): number => {
  const width = Number(item?.metadata?.dimensionWidth);
  const height = Number(item?.metadata?.dimensionHeight);
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return width / height;
  }
  return 1;
};

/**
 * The photo at the size this screen shows it, from the window and the photo's
 * own proportions: on a phone 1080 or 1440 px rather than 2160 (see
 * pickViewerHeight). Measured from the window, not the pane, so opening the
 * info panel doesn't re-fetch the photo at another size.
 */
const viewerUrlFor = (item: PhotoItem): string => {
  const aspect = readAspect(item);
  const fitW = Math.min(window.innerWidth, window.innerHeight * aspect);
  const longEdge = Math.max(fitW, fitW / aspect);
  return buildViewerImageUrl(item, pickViewerHeight(longEdge, window.devicePixelRatio || 1));
};

// Viewer-size URLs a neighbour pane has finished loading. The underlay paints
// one of these under the photo a swipe lands on, rather than dropping to the
// blurrier grid thumbnail. Only URLs known to be loaded: an underlay layer
// that is still downloading is a second request and a second decode.
const loadedViewerUrls = new Set<string>();
const rememberLoaded = (url: string) => {
  if (loadedViewerUrls.size > 200) loadedViewerUrls.clear();
  loadedViewerUrls.add(url);
};

// Neighbours only need to look right during the swipe. Until the open photo
// has shown they get the grid thumbnail, which is already loaded, so they
// don't compete with it for the link or the server's conversion slots.
const neighborSrc = (item: PhotoItem, openPhotoShown: boolean): string =>
  item.mediaType === "video" || !openPhotoShown ? item.thumbnailUrl : viewerUrlFor(item);

type SwipePhotoViewerProps = {
  photo: PhotoItem;
  prevPhoto: PhotoItem | null;
  nextPhoto: PhotoItem | null;
  photoAspectRatio: number;
  fullImageLoaded: boolean;
  editStyle?: EditStyle;
  /**
   * CSS `view-transition-name` for the letterboxed photo box — lets the
   * browser match this element with the originating grid tile (see
   * ThumbnailGrid/ThumbnailTile) so opening/closing the viewer morphs the
   * tile into place instead of a hard cut. Only meaningful when the caller
   * also wraps the state change that mounts/unmounts this component in
   * `document.startViewTransition` (see SelectionContext's `setSelected`).
   */
  viewTransitionName?: string;
  /** The full-resolution image has loaded *and* decoded, so it can paint at once. */
  onImageLoad: (img: HTMLImageElement) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  /** A single touch tap: shows or hides the viewer's controls on a phone. */
  onSingleTap?: () => void;
  children?: ReactNode;
};

export function SwipePhotoViewer({
  photo,
  prevPhoto,
  nextPhoto,
  photoAspectRatio,
  fullImageLoaded,
  editStyle,
  viewTransitionName,
  onImageLoad,
  onNext,
  onPrev,
  onClose,
  onSingleTap,
  children,
}: SwipePhotoViewerProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  // Feedback #125: starting at {0, 0} means the letterboxed box (and the
  // thumbnail placeholder + loading pill inside it) has no size at all until
  // the ResizeObserver below reports back on the next tick, so the very
  // first frame after opening a photo renders nothing — reading as "the
  // window waited to open". Seeding this from the current viewport gives it
  // a reasonable size immediately; the observer corrects it a moment later
  // once the real pane is measured (smaller when e.g. the info panel is
  // open), same as before.
  const [pane, setPane] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 0,
    h: typeof window !== "undefined" ? window.innerHeight : 0,
  }));
  // Feedback #186: the low-res underlay and the full image used to cross-fade,
  // so halfway through both were half transparent and the black backdrop
  // showed through as a flash. The underlay now stays fully opaque until the
  // full image has finished fading in on top of it, and only then goes.
  // Held against the photo it was set for, like everything here that a new
  // photo starts without: reset in an effect, it stayed set for the frame a
  // swipe lands on (see FullscreenViewer's loadedPath).
  const [retiredPath, setRetiredPath] = useState<string | null>(null);
  const underlayRetired = retiredPath === photo.path;
  // Streams the full-resolution image via fetch (rather than a bare <img src>)
  // so a slow load gets a real percentage/ETA instead of an indefinite gray
  // box — see useProgressiveImageFetch. Only the centre photo, not the
  // swipe-neighbour previews, which stay plain <img>s. Once loaded this holds
  // a stable object URL — it must NOT be swapped back to the plain remote URL
  // afterwards, or the browser would silently re-fetch the same image a
  // second time right after finishing the first.
  //
  // Fetched at the size this screen needs (viewerUrlFor), not the 2160 px
  // `fullUrl`: on a phone that was 2-4x the bytes and decoded pixels.
  const viewerUrl = useMemo(() => viewerUrlFor(photo), [photo]);
  // A photo swiped in from a neighbour pane is already loaded at this size:
  // the <img> takes it from the memory cache at once, where a second fetch
  // waited on the network and flashed the loading pill.
  const loadedByNeighbor = useMemo(() => loadedViewerUrls.has(viewerUrl), [viewerUrl]);
  const fullImageFetch = useProgressiveImageFetch(loadedByNeighbor ? undefined : viewerUrl);
  const fullImageSrc = loadedByNeighbor ? viewerUrl : fullImageFetch.src;
  // Zooming in wants more pixels than the screen-sized image has, so the
  // 2160 px image is layered over it once the user zooms, and kept for this photo.
  const [hiResWantedPath, setHiResWantedPath] = useState<string | null>(null);
  const [hiResShownPath, setHiResShownPath] = useState<string | null>(null);
  const hiResShown = hiResShownPath === photo.path;

  const hiResUrl =
    hiResWantedPath === photo.path && fullImageLoaded && photo.fullUrl !== viewerUrl
      ? photo.fullUrl
      : undefined;

  useEffect(() => {
    if (!fullImageLoaded) return;
    const path = photo.path;
    const timer = setTimeout(() => setRetiredPath(path), UNDERLAY_RETIRE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [fullImageLoaded, photo.path]);

  // Track the pane size so the letterboxed box is measured against the visible
  // area (which shrinks when the info panel opens), not the raw viewport.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => setPane({ w: el.clientWidth, h: el.clientHeight });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fit = (aspect: number): { w: number; h: number } => {
    const { w, h } = pane;
    if (!w || !h) return { w: 0, h: 0 };
    let fitW = w;
    let fitH = w / aspect;
    if (fitH > h) {
      fitH = h;
      fitW = h * aspect;
    }
    return { w: fitW, h: fitH };
  };

  const centerFit = fit(photoAspectRatio);

  const { zoom, zoomAnimating, dragDx, trackAnimating, pointerHandlers, onTrackTransitionEnd } =
    useSwipeZoomGestures({
      photoPath: photo.path,
      paneWidth: pane.w,
      centerFit,
      viewportRef,
      boxRef,
      hasPrev: prevPhoto != null,
      hasNext: nextPhoto != null,
      onNext,
      onPrev,
      onClose,
      onSingleTap,
    });

  // On the photo's own zoom only: the zoom carried over from the last photo
  // until its reset must not fetch this one's 2160 px image.
  const photoPathRef = useRef(photo.path);
  photoPathRef.current = photo.path;
  useEffect(() => {
    if (zoom.scale > 1.05) setHiResWantedPath(photoPathRef.current);
  }, [zoom.scale]);

  const trackStyle: React.CSSProperties = {
    transform: `translateX(calc(-100% + ${dragDx}px))`,
    transition: trackAnimating ? "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)" : "none",
  };

  const boxStyle: React.CSSProperties = {
    width: centerFit.w || undefined,
    height: centerFit.h || undefined,
    transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`,
    transition: zoomAnimating ? "transform 180ms ease-out" : "none",
    cursor: zoom.scale > 1 ? "grab" : "zoom-in",
    // Exposed so a nested FaceOverlay's name labels can counter-scale by the
    // inverse of this value — the box itself (and everything painted inside
    // it, including the face label layer) is being scaled up by `zoom.scale`,
    // so without this the labels would grow right along with the photo.
    "--label-counter-scale": (1 / zoom.scale).toString(),
    ...(viewTransitionName ? { viewTransitionName } : {}),
  } as React.CSSProperties;

  const renderNeighbor = (item: PhotoItem | null, key: string) => (
    <div className={css.pane} key={key} data-role="pane">
      {item && pane.w > 0 && (
        <img
          src={neighborSrc(item, fullImageLoaded)}
          alt=""
          aria-hidden="true"
          decoding="async"
          onLoad={(e) => rememberLoaded(e.currentTarget.currentSrc || e.currentTarget.src)}
          className={css.neighborImage}
          style={{ width: fit(readAspect(item)).w, height: fit(readAspect(item)).h }}
          draggable={false}
        />
      )}
    </div>
  );

  return (
    <div
      ref={viewportRef}
      className={css.viewport}
      {...pointerHandlers}
    >
      <div className={css.track} style={trackStyle} onTransitionEnd={onTrackTransitionEnd}>
        {renderNeighbor(prevPhoto, "prev")}

        <div className={css.pane} data-role="pane">
          <div ref={boxRef} className={css.box} style={boxStyle}>
            <div
              className={css.thumb}
              aria-hidden="true"
              style={{
                // What the grid already loaded: the 320 px tile over the micro
                // one, under the viewer-size image when a swipe neighbour has
                // loaded it. Never a layer still to be downloaded: that was the
                // 2160 px image fetched and decoded a second time on open.
                backgroundImage: [
                  loadedViewerUrls.has(viewerUrl) ? viewerUrl : null,
                  photo.thumbnailUrl,
                  photo.microThumbnailUrl,
                ]
                  .filter((url): url is string => Boolean(url))
                  .map((url) => `url("${url}")`)
                  .join(", "),
                opacity: underlayRetired ? 0 : 1,
              }}
            />
            <img
              src={fullImageSrc}
              alt={photo.name}
              data-role="image"
              className={css.image}
              decoding="async"
              draggable={false}
              onTransitionEnd={(e) => {
                if (e.propertyName === "opacity" && fullImageLoaded) setRetiredPath(photo.path);
              }}
              onLoad={(e) => {
                const img = e.currentTarget;
                const src = img.currentSrc || img.src;
                // `load` fires before a large image is decoded; revealing it
                // then shows a blank frame while it decodes. Wait for decode.
                const reveal = () => {
                  if (img.isConnected && (img.currentSrc || img.src) === src) onImageLoad(img);
                };
                if (typeof img.decode === "function") img.decode().then(reveal, reveal);
                else reveal();
              }}
              style={{
                opacity: fullImageLoaded ? 1 : 0,
                // Fade in only. Going back to hidden (the next photo) is
                // instant, over an underlay that is already fully opaque.
                transition: fullImageLoaded ? `opacity ${IMAGE_FADE_MS}ms ease-out` : "none",
                ...(editStyle?.filter ? { filter: editStyle.filter } : {}),
                ...(editStyle?.transform ? { transform: editStyle.transform } : {}),
                ...(editStyle?.clipPath ? { clipPath: editStyle.clipPath } : {}),
              }}
            />
            {hiResUrl && (
              <img
                src={hiResUrl}
                alt=""
                aria-hidden="true"
                className={css.hiResImage}
                decoding="async"
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  const path = photo.path;
                  const show = () => {
                    if (img.isConnected) setHiResShownPath(path);
                  };
                  if (typeof img.decode === "function") img.decode().then(show, show);
                  else show();
                }}
                style={{
                  opacity: hiResShown ? 1 : 0,
                  transition: `opacity ${IMAGE_FADE_MS}ms ease-out`,
                  ...(editStyle?.filter ? { filter: editStyle.filter } : {}),
                  ...(editStyle?.transform ? { transform: editStyle.transform } : {}),
                  ...(editStyle?.clipPath ? { clipPath: editStyle.clipPath } : {}),
                }}
              />
            )}
            {!fullImageLoaded && (
              // Feedback: a slow-loading photo used to sit as a plain gray box
              // with no indication anything was happening. Shows as soon as the
              // fetch starts (even before the first byte), then fills in a real
              // percentage + ETA once Content-Length + a download rate are known.
              <div className={css.loadingPill} aria-live="polite">
                <Spinner size="extra-tiny" />
                <span>{formatProgressLabel(fullImageFetch)}</span>
              </div>
            )}
            {editStyle?.vignetteBackground && (
              <div
                className={css.vignetteOverlay}
                aria-hidden="true"
                style={{
                  opacity: fullImageLoaded ? 1 : 0,
                  background: editStyle.vignetteBackground,
                  ...(editStyle.transform ? { transform: editStyle.transform } : {}),
                  ...(editStyle.clipPath ? { clipPath: editStyle.clipPath } : {}),
                }}
              />
            )}
            {children}
          </div>
        </div>

        {renderNeighbor(nextPhoto, "next")}
      </div>
    </div>
  );
}
