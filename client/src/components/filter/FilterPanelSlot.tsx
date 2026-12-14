import type { CSSProperties, ReactNode } from "react";
import css from "./Filter.module.css";

type FilterPanelSlotProps = {
  title: string;
  label: string;
  icon: ReactNode;
  /** A filter of this kind is on: the icon stays lit with its panel closed. */
  isActive: boolean;
  isOpen?: boolean;
  onClick: (trigger: HTMLButtonElement) => void;
  panelStyle?: CSSProperties;
  surfaceClassName?: string;
  /** The panel's content, drawn only while it is open. */
  children?: ReactNode;
};

/** One icon in the filter bar, with the popout panel it opens. */
export const FilterPanelSlot = ({
  title,
  label,
  icon,
  isActive,
  isOpen = false,
  onClick,
  panelStyle,
  surfaceClassName = css.panelSurface,
  children,
}: FilterPanelSlotProps) => (
  <div className="popover-anchor">
    <button
      title={title}
      aria-label={label}
      aria-pressed={isActive}
      className={`btn btn-icon ${css.filterIconButton} ${isOpen || isActive ? "btn-primary" : "btn-subtle"}`}
      onClick={(e) => onClick(e.currentTarget)}
    >
      {icon}
    </button>
    {isOpen && children ? (
      <div className={`popover-surface ${surfaceClassName}`} style={panelStyle}>
        {children}
      </div>
    ) : null}
  </div>
);
