import { useEffect, useRef } from "react";

const LONG_PRESS_MS = 500;
/** How far a held finger may wobble before the press counts as a scroll or drag. */
const MOVE_TOLERANCE_PX = 10;

/**
 * Holding a tile runs `onLongPress`. Lifting early, scrolling, or a second
 * finger cancels it. `consumeLongPress` tells the click that ends a long press
 * to do nothing, since the press already acted.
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

  /** True once, for the click that ends a long press. */
  const consumeLongPress = () => {
    if (!triggeredRef.current) return false;
    triggeredRef.current = false;
    return true;
  };

  return {
    consumeLongPress,
    pressProps: {
      onPointerDown,
      onPointerUp: cancel,
      onPointerMove,
      onPointerCancel: cancel,
      onContextMenu,
      onDragStart,
    },
  };
};
