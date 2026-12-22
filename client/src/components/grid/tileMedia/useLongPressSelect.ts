import { useRef } from "react";

const LONG_PRESS_MS = 500;

/**
 * Holding a tile runs `onLongPress` (the tile picks itself, entering selection
 * mode first if needed). Moving or lifting the pointer early cancels it.
 * `consumeLongPress` tells the click that ends a long press to do nothing,
 * since the press already acted.
 */
export const useLongPressSelect = (onLongPress: () => void) => {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggeredRef = useRef(false);

  const cancel = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const onPointerDown = () => {
    triggeredRef.current = false;
    timerRef.current = setTimeout(() => {
      triggeredRef.current = true;
      onLongPress();
    }, LONG_PRESS_MS);
  };

  /** True once, for the click that ends a long press. */
  const consumeLongPress = () => {
    if (!triggeredRef.current) return false;
    triggeredRef.current = false;
    return true;
  };

  return {
    consumeLongPress,
    pointerProps: {
      onPointerDown,
      onPointerUp: cancel,
      onPointerMove: cancel,
      onPointerCancel: cancel,
    },
  };
};
