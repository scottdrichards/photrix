import type { CSSProperties, RefObject } from "react";
import { useCallback, useEffect, useState } from "react";

const VIEWPORT_PADDING = 12;
const MINIMUM_WIDTH = 280;
const MOBILE_BREAKPOINT = 720;

/**
 * One popout panel open at a time, pinned under the button that opened it and
 * kept inside the viewport. Closes on a click outside `containerRef`, and
 * follows the trigger on resize and scroll.
 */
export const useFloatingPanel = <Panel extends string>(
  containerRef: RefObject<HTMLElement | null>,
  preferredWidth: (panel: Panel) => number,
) => {
  const [activePanel, setActivePanel] = useState<Panel | null>(null);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [panelStyle, setPanelStyle] = useState<CSSProperties | undefined>();

  const close = useCallback(() => {
    setActivePanel(null);
    setTrigger(null);
    setPanelStyle(undefined);
  }, []);

  const applyLayout = useCallback(() => {
    if (!activePanel || !trigger || typeof window === "undefined") {
      setPanelStyle(undefined);
      return;
    }

    const triggerRect = trigger.getBoundingClientRect();
    const top = Math.round(triggerRect.bottom + 4);
    const maxHeight = `calc(100vh - ${top + VIEWPORT_PADDING}px)`;

    if (window.innerWidth <= MOBILE_BREAKPOINT) {
      setPanelStyle({
        position: "fixed",
        top: `${top}px`,
        left: `${VIEWPORT_PADDING}px`,
        right: `${VIEWPORT_PADDING}px`,
        width: "auto",
        maxWidth: "none",
        maxHeight,
      });
      return;
    }

    const availableWidth = window.innerWidth - VIEWPORT_PADDING * 2;
    const width = Math.max(
      MINIMUM_WIDTH,
      Math.min(availableWidth, preferredWidth(activePanel)),
    );
    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(
        Math.round(triggerRect.right - width),
        window.innerWidth - VIEWPORT_PADDING - width,
      ),
    );

    setPanelStyle({
      position: "fixed",
      top: `${top}px`,
      left: `${left}px`,
      width: `${width}px`,
      maxWidth: `${width}px`,
      maxHeight,
    });
  }, [activePanel, trigger, preferredWidth]);

  const toggle = useCallback(
    (panel: Panel, nextTrigger: HTMLButtonElement) => {
      if (activePanel === panel) {
        close();
        return;
      }
      setActivePanel(panel);
      setTrigger(nextTrigger);
    },
    [activePanel, close],
  );

  useEffect(() => {
    if (!activePanel) return;
    const handle = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [activePanel, close, containerRef]);

  useEffect(() => {
    applyLayout();
  }, [applyLayout]);

  useEffect(() => {
    if (!activePanel) return;
    window.addEventListener("resize", applyLayout);
    window.addEventListener("scroll", applyLayout, true);
    return () => {
      window.removeEventListener("resize", applyLayout);
      window.removeEventListener("scroll", applyLayout, true);
    };
  }, [activePanel, applyLayout]);

  return { activePanel, panelStyle, toggle };
};
