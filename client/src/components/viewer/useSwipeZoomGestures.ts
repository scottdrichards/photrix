import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * The photo viewer's touch and mouse handling: swipe between photos, pinch,
 * double-tap or click to zoom, pan while zoomed, and wheel to fine-tune a zoom.
 * The viewer owns the layout; this owns the gesture state and hands back the
 * zoom and swipe offset to draw, plus the handlers to put on the viewport.
 */

const MAX_SCALE = 5;
const ZOOM_DEFAULT_SCALE = 2.5;
const SWIPE_COMMIT_RATIO = 0.22;
const SWIPE_COMMIT_MAX_PX = 90;
const DOUBLE_TAP_MS = 300;
const AXIS_LOCK_PX = 8;

const clampN = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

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

type SwipeZoomGestureOptions = {
  /** Gesture and zoom state reset whenever this changes. */
  photoPath: string;
  paneWidth: number;
  /** The centre photo's letterboxed size at scale 1. */
  centerFit: { w: number; h: number };
  viewportRef: RefObject<HTMLDivElement | null>;
  boxRef: RefObject<HTMLDivElement | null>;
  hasPrev: boolean;
  hasNext: boolean;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  /**
   * A single touch tap, on the photo or beside it, once it is clear it isn't
   * the first half of a double tap. Phones use it to show and hide the
   * viewer's controls; without it a tap beside the photo closes the viewer.
   */
  onSingleTap?: () => void;
};

export function useSwipeZoomGestures({
  photoPath,
  paneWidth,
  centerFit,
  viewportRef,
  boxRef,
  hasPrev,
  hasNext,
  onNext,
  onPrev,
  onClose,
  onSingleTap,
}: SwipeZoomGestureOptions) {
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pendingCommit = useRef<"next" | "prev" | null>(null);
  const lastTap = useRef(0);
  const singleTapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSingleTapRef = useRef(onSingleTap);
  onSingleTapRef.current = onSingleTap;
  const cancelSingleTap = () => {
    if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
    singleTapTimer.current = null;
  };
  // A tap waits out the double-tap window before it counts as a single tap.
  const scheduleSingleTap = () => {
    cancelSingleTap();
    singleTapTimer.current = setTimeout(() => {
      singleTapTimer.current = null;
      onSingleTapRef.current?.();
    }, DOUBLE_TAP_MS);
  };
  useEffect(() => cancelSingleTap, []);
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
  const [dragDx, setDragDx] = useState(0);
  const [trackAnimating, setTrackAnimating] = useState(false);
  const [zoom, setZoom] = useState<ZoomState>(NO_ZOOM);
  const [zoomAnimating, setZoomAnimating] = useState(true);

  // Reset all interaction state whenever the centre photo changes.
  useEffect(() => {
    setZoom(NO_ZOOM);
    setZoomAnimating(true);
    setDragDx(0);
    setTrackAnimating(false);
    pointers.current.clear();
    gesture.current.mode = "idle";
    pendingCommit.current = null;
    cancelSingleTap();
  }, [photoPath]);

  const clampPan = (
    tx: number,
    ty: number,
    scale: number,
  ): { tx: number; ty: number } => {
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
    const isTouch = e.pointerType === "touch";
    if (!isOnImage) {
      if (isTouch && onSingleTapRef.current) {
        scheduleSingleTap();
        return;
      }
      onClose();
      return;
    }
    const now = Date.now();
    const isDoubleTap = now - lastTap.current < DOUBLE_TAP_MS;
    lastTap.current = now;
    // Mouse users get single-click zoom; touch users double-tap, and a single
    // tap shows or hides the controls.
    if (e.pointerType === "mouse" || isDoubleTap) {
      cancelSingleTap();
      zoomToPoint(e.clientX, e.clientY);
      return;
    }
    if (isTouch && onSingleTapRef.current) scheduleSingleTap();
  };

  const finishSwipe = () => {
    const width = paneWidth || viewportRef.current?.clientWidth || 1;
    const threshold = Math.min(width * SWIPE_COMMIT_RATIO, SWIPE_COMMIT_MAX_PX);
    setTrackAnimating(true);
    if (dragDx <= -threshold && hasNext) {
      pendingCommit.current = "next";
      setDragDx(-width);
    } else if (dragDx >= threshold && hasPrev) {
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
      const scale = clampN(
        (distance(p1, p2) / g.pinchStartDist) * g.pinchStartScale,
        1,
        MAX_SCALE,
      );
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
      if ((d > 0 && !hasPrev) || (d < 0 && !hasNext)) d *= 0.25;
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

  return {
    zoom,
    zoomAnimating,
    dragDx,
    trackAnimating,
    pointerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onWheel,
    },
    onTrackTransitionEnd,
  };
}
