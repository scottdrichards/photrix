import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PhotoItem } from "../../api";
import { buildViewerImageUrl, pickViewerHeight } from "../../api/photoItem";
import { formatProgressLabel, useProgressiveImageFetch } from "./useProgressiveImageFetch";
import { Spinner } from "../../Spinner";
import type { EditStyle } from "./photoEdit/editAdj";
import css from "./SwipePhotoViewer.module.css";

const MAX_SCALE = 5;
const ZOOM_DEFAULT_SCALE = 2.5;
const SWIPE_COMMIT_RATIO = 0.22;
const SWIPE_COMMIT_MAX_PX = 90;
const DOUBLE_TAP_MS = 300;
const AXIS_LOCK_PX = 8;
// How long the full-resolution image takes to fade in over its low-res
// underlay. The underlay goes when that fade ends, never during it.
const IMAGE_FADE_MS = 220;
// Fallback for a fade whose transitionend never arrives (no transition
// support, an interrupted fade). A timer of exactly IMAGE_FADE_MS was not
// enough: under load the fade starts frames late and the underlay left early.
const UNDERLAY_RETIRE_FALLBACK_MS = IMAGE_FADE_MS + 600;

const clampN = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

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

type GestureMode = "idle" | "swipe" | "pan" | "pinch";

type GestureState = {
  mode: GestureMode;
  startX: number;
  startY: number;
  startTx: number;
  startTy: number;
  pinchStartDist: number;
  pinchStartScale: number;
  axisLocked: "x" | "y" | null;
  moved: boolean;
};

type ZoomState = { scale: number; tx: number; ty: number };

const NO_ZOOM: ZoomState = { scale: 1, tx: 0, ty: 0 };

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
  children,
}: SwipePhotoViewerProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pendingCommit = useRef<"next" | "prev" | null>(null);
  const lastTap = useRef(0);
  const gesture = useRef<GestureState>({
    mode: "idle",
    startX: 0,
    startY: 0,
    startTx: 0,
    startTy: 0,
    pinchStartDist: 1,
    pinchStartScale: 1,
    axisLocked: null,
    moved: false,
  });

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
  const [dragDx, setDragDx] = useState(0);
  const [trackAnimating, setTrackAnimating] = useState(false);
  const [zoom, setZoom] = useState<ZoomState>(NO_ZOOM);
  const [zoomAnimating, setZoomAnimating] = useState(true);
  // Feedback #186: the low-res underlay and the full image used to cross-fade,
  // so halfway through both were half transparent and the black backdrop
  // showed through as a flash. The underlay now stays fully opaque until the
  // full image has finished fading in on top of it, and only then goes.
  const [underlayRetired, setUnderlayRetired] = useState(false);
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
  const fullImageFetch = useProgressiveImageFetch(viewerUrl);
  // Zooming in wants more pixels than the screen-sized image has, so the
  // 2160 px image is layered over it once the user zooms, and kept for this photo.
  const [hiResWanted, setHiResWanted] = useState(false);
  const [hiResShown, setHiResShown] = useState(false);

  // Reset all interaction state whenever the centre photo changes.
  useEffect(() => {
    setZoom(NO_ZOOM);
    setZoomAnimating(true);
    setDragDx(0);
    setTrackAnimating(false);
    pointers.current.clear();
    gesture.current.mode = "idle";
    pendingCommit.current = null;
    setUnderlayRetired(false);
    setHiResWanted(false);
    setHiResShown(false);
  }, [photo.path]);

  useEffect(() => {
    if (zoom.scale > 1.05) setHiResWanted(true);
  }, [zoom.scale]);
  const hiResUrl =
    hiResWanted && fullImageLoaded && photo.fullUrl !== viewerUrl ? photo.fullUrl : undefined;

  useEffect(() => {
    if (!fullImageLoaded) {
      setUnderlayRetired(false);
      return;
    }
    const timer = setTimeout(() => setUnderlayRetired(true), UNDERLAY_RETIRE_FALLBACK_MS);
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

  const clampPan = (tx: number, ty: number, scale: number): { tx: number; ty: number } => {
    const maxX = Math.max(0, (centerFit.w * scale - centerFit.w) / 2);
    const maxY = Math.max(0, (centerFit.h * scale - centerFit.h) / 2);
    return { tx: clampN(tx, -maxX, maxX), ty: clampN(ty, -maxY, maxY) };
  };

  const zoomToPoint = (clientX: number, clientY: number) => {
    setZoomAnimating(true);
    setZoom((current) => {
      if (current.scale > 1) return NO_ZOOM;
      const box = boxRef.current;
      if (!box) return { scale: ZOOM_DEFAULT_SCALE, tx: 0, ty: 0 };
      const rect = box.getBoundingClientRect();
      const offsetX = clientX - (rect.left + rect.width / 2);
      const offsetY = clientY - (rect.top + rect.height / 2);
      const { tx, ty } = clampPan(
        -offsetX * (ZOOM_DEFAULT_SCALE - 1),
        -offsetY * (ZOOM_DEFAULT_SCALE - 1),
        ZOOM_DEFAULT_SCALE,
      );
      return { scale: ZOOM_DEFAULT_SCALE, tx, ty };
    });
  };

  const handleTap = (e: React.PointerEvent) => {
    // setPointerCapture retargets all pointer events to the viewport element,
    // so e.target is always the viewport — check position against the box instead.
    const box = boxRef.current;
    const rect = box?.getBoundingClientRect();
    const isOnImage =
      rect != null &&
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (!isOnImage) {
      onClose();
      return;
    }
    const now = Date.now();
    const isDoubleTap = now - lastTap.current < DOUBLE_TAP_MS;
    lastTap.current = now;
    // Mouse users get single-click zoom; touch users double-tap (a single tap
    // stays free for closing / future interactions).
    if (e.pointerType === "mouse" || isDoubleTap) {
      zoomToPoint(e.clientX, e.clientY);
    }
  };

  const finishSwipe = () => {
    const width = pane.w || viewportRef.current?.clientWidth || 1;
    const threshold = Math.min(width * SWIPE_COMMIT_RATIO, SWIPE_COMMIT_MAX_PX);
    setTrackAnimating(true);
    if (dragDx <= -threshold && nextPhoto) {
      pendingCommit.current = "next";
      setDragDx(-width);
    } else if (dragDx >= threshold && prevPhoto) {
      pendingCommit.current = "prev";
      setDragDx(width);
    } else {
      setDragDx(0);
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Optional call: jsdom has no pointer capture.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    g.moved = false;

    if (pointers.current.size >= 2) {
      const [p1, p2] = [...pointers.current.values()];
      g.mode = "pinch";
      g.pinchStartDist = distance(p1, p2) || 1;
      g.pinchStartScale = zoom.scale;
      setTrackAnimating(false);
      setZoomAnimating(false);
      return;
    }

    g.startX = e.clientX;
    g.startY = e.clientY;
    g.axisLocked = null;
    if (zoom.scale > 1) {
      g.mode = "pan";
      g.startTx = zoom.tx;
      g.startTy = zoom.ty;
      setZoomAnimating(false);
    } else {
      g.mode = "swipe";
      setTrackAnimating(false);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;

    if (g.mode === "pinch" && pointers.current.size >= 2) {
      const [p1, p2] = [...pointers.current.values()];
      const scale = clampN((distance(p1, p2) / g.pinchStartDist) * g.pinchStartScale, 1, MAX_SCALE);
      setZoom((z) => {
        const { tx, ty } = clampPan(z.tx, z.ty, scale);
        return { scale, tx, ty };
      });
      return;
    }

    if (g.mode === "pan") {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
      setZoom((z) => {
        const { tx, ty } = clampPan(g.startTx + dx, g.startTy + dy, z.scale);
        return { ...z, tx, ty };
      });
      return;
    }

    if (g.mode === "swipe") {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (!g.axisLocked && (Math.abs(dx) > AXIS_LOCK_PX || Math.abs(dy) > AXIS_LOCK_PX)) {
        g.axisLocked = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      if (g.axisLocked !== "x") return;
      g.moved = true;
      // Rubber-band resistance when there's no neighbour in that direction.
      let d = dx;
      if ((d > 0 && !prevPhoto) || (d < 0 && !nextPhoto)) d *= 0.25;
      setDragDx(d);
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const g = gesture.current;
    const wasMoved = g.moved;
    pointers.current.delete(e.pointerId);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (g.mode === "pinch") {
      // Lifting one finger of a pinch — continue with the remaining finger.
      if (pointers.current.size === 1) {
        const [remaining] = [...pointers.current.values()];
        g.startX = remaining.x;
        g.startY = remaining.y;
        if (zoom.scale > 1) {
          g.mode = "pan";
          g.startTx = zoom.tx;
          g.startTy = zoom.ty;
        } else {
          g.mode = "swipe";
          g.axisLocked = null;
        }
        return;
      }
      setZoomAnimating(true);
      if (zoom.scale <= 1.02) setZoom(NO_ZOOM);
      g.mode = "idle";
      return;
    }

    if (g.mode === "swipe") {
      finishSwipe();
    } else if (g.mode === "pan") {
      setZoomAnimating(true);
      if (zoom.scale <= 1.02) setZoom(NO_ZOOM);
    }
    g.mode = "idle";

    if (!wasMoved) handleTap(e);
  };

  const onWheel = (e: React.WheelEvent) => {
    // Only fine-tune an existing zoom; entry into zoom is via click / pinch.
    if (zoom.scale <= 1) return;
    setZoomAnimating(false);
    setZoom((z) => {
      const scale = clampN(z.scale + (e.deltaY < 0 ? 0.25 : -0.25), 1, MAX_SCALE);
      const { tx, ty } = clampPan(z.tx, z.ty, scale);
      return { scale, tx, ty };
    });
  };

  const onTrackTransitionEnd = (e: React.TransitionEvent) => {
    if (e.propertyName !== "transform") return;
    const commit = pendingCommit.current;
    pendingCommit.current = null;
    setTrackAnimating(false);
    setDragDx(0);
    if (commit === "next") onNext();
    else if (commit === "prev") onPrev();
  };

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
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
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
              src={fullImageFetch.src}
              alt={photo.name}
              data-role="image"
              className={css.image}
              decoding="async"
              draggable={false}
              onTransitionEnd={(e) => {
                if (e.propertyName === "opacity" && fullImageLoaded) setUnderlayRetired(true);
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
                  const show = () => {
                    if (img.isConnected) setHiResShown(true);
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
