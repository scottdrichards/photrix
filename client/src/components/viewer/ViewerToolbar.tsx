import { Dismiss24Regular } from "@fluentui/react-icons";
import { qualityChoices, viewerActions, type ViewerActionProps } from "./viewerActions";
import css from "./FullscreenViewer.module.css";

/** The buttons in the viewer's top-right corner, on a desktop-sized screen. */
export const ViewerToolbar = (props: ViewerActionProps) => {
  const { video, onClose } = props;
  const qualities = qualityChoices(props);
  return (
    <div className={css.topRightActions}>
      {qualities && (
        <select
          className={css.qualitySelect}
          value={video.manualLevel}
          aria-label="Video quality"
          title="Video quality"
          onChange={(e) => video.chooseLevel(Number(e.target.value))}
        >
          {qualities.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      )}
      {viewerActions(props).map((action) => {
        const base = action.look === "face" ? css.faceButton : css.infoButton;
        return (
          <button
            key={action.id}
            type="button"
            onClick={action.onClick}
            className={action.active ? `${base} ${css.infoButtonActive}` : base}
            aria-pressed={action.pressed}
            aria-label={action.label}
            title={action.title ?? action.label}
            disabled={action.disabled}
          >
            {action.icon}
          </button>
        );
      })}
      <button
        type="button"
        onClick={onClose}
        className={css.closeButton}
        aria-label="Close"
      >
        <Dismiss24Regular />
      </button>
    </div>
  );
};
