import { useEffect, useRef } from "react";

const LONG_PRESS_MS = 500;
/** How far a held finger may wobble before the press counts as a scroll or drag. */
const MOVE_TOLERANCE_PX = 10;

/**
 * Drops the click that lifting the finger makes, since the press already acted.
 * It is caught at the window because selecting changes the page: by now the
 * selection bar, or another tile, may be what lies under the finger. Some
 * phones send no such click, so the next press or key stops the wait.
 */
const ignoreLiftClick = () => {
  const wait = new AbortController();
  const options = { capture: true, signal: wait.signal };
  const stop = () => wait.abort();
  window.addEventListener("pointerdown", stop, options);
  window.addEventListener("keydown", stop, options);
  window.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      e.preventDefault();
      stop();
    },
    options,
  );
};

/**
 * Handlers that run `onLongPress` when a tile is held. Lifting early, scrolling,
 * or a second finger cancels it.
 *
 * On a touch screen the browser has its own idea of what holding an image
 * means, at about the same moment, and once it acts the page's touch is
 * cancelled. So the tile claims the gesture: Android announces its image menu
 * with a `contextmenu` event, which is refused and counts as the long press
 * itself (it follows the phone's own touch-and-hold delay); a system image drag
 * is refused too. iOS sends no such event, so `.tile` turns its image preview
 * off in CSS. A mouse's right click and image drag are left alone.
 */
export const useLongPressSelect = (onLongPress: () => void) => {
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const triggeredRef = useRef(false);
  const pressRef = useRef({ x: 0, y: 0, isTouch: false });

  const cancel = () => clearTimeout(timerRef.current);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const trigger = () => {
    cancel();
    triggeredRef.current = true;
    ignoreLiftClick();
    onLongPress();
  };

  const onPointerDown = (e: React.PointerEvent) => {
    cancel();
    if (!e.isPrimary) return;
    triggeredRef.current = false;
    pressRef.current = { x: e.clientX, y: e.clientY, isTouch: e.pointerType !== "mouse" };
    if (e.button === 0) timerRef.current = setTimeout(trigger, LONG_PRESS_MS);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const { x, y } = pressRef.current;
    if (Math.hypot(e.clientX - x, e.clientY - y) > MOVE_TOLERANCE_PX) cancel();
  };

  const onContextMenu = (e: React.MouseEvent) => {
    cancel();
    if (!pressRef.current.isTouch) return;
    e.preventDefault();
    if (!triggeredRef.current) trigger();
  };

  const onDragStart = (e: React.DragEvent) => {
    if (pressRef.current.isTouch) e.preventDefault();
  };

  return {
    onPointerDown,
    onPointerUp: cancel,
    onPointerMove,
    onPointerCancel: cancel,
    onContextMenu,
    onDragStart,
  };
};
