import type { ReactNode } from "react";
import {
  ArrowDownload24Regular,
  ImageEdit24Regular,
  Info24Regular,
  Print24Regular,
  ScanPerson24Regular,
  Share24Regular,
} from "@fluentui/react-icons";
import type { PhotoItem } from "../../api";

/**
 * What both the desktop toolbar and the phone's top bar and menu are given. A
 * video's own settings (quality, captions, speed) live in its player.
 */
export type ViewerActionProps = {
  photo: PhotoItem;
  showFaces: boolean;
  faceToggleDisabled: boolean;
  onToggleFaces: () => void;
  editMode: boolean;
  onToggleEdit: () => void;
  showFileInfo: boolean;
  onToggleFileInfo: () => void;
  onExport: (mode: "share" | "download") => void;
  onClose: () => void;
};

export type ViewerAction = {
  id: "share" | "download" | "print" | "faces" | "edit" | "info";
  /** The button's accessible name on the desktop toolbar. */
  label: string;
  /** The desktop tooltip, where it says more than the label. */
  title?: string;
  /** The words in the phone's menu. */
  menuLabel: string;
  icon: ReactNode;
  onClick: () => void;
  /** A toggle's state, for the buttons that announce it as pressed. */
  pressed?: boolean;
  /** Drawn highlighted on the desktop toolbar. */
  active?: boolean;
  disabled?: boolean;
  /** Which of the toolbar's two button styles it uses. */
  look: "info" | "face";
};

/** The viewer's actions for this item, in toolbar order. */
export const viewerActions = ({
  photo,
  showFaces,
  faceToggleDisabled,
  onToggleFaces,
  editMode,
  onToggleEdit,
  showFileInfo,
  onToggleFileInfo,
  onExport,
}: ViewerActionProps): ViewerAction[] => {
  const isVideo = photo.mediaType === "video";
  const actions: (ViewerAction | false)[] = [
    {
      id: "share",
      label: "Share item",
      menuLabel: "Share",
      icon: <Share24Regular />,
      onClick: () => onExport("share"),
      look: "info",
    },
    {
      id: "download",
      label: "Download item",
      menuLabel: "Download",
      icon: <ArrowDownload24Regular />,
      onClick: () => onExport("download"),
      look: "info",
    },
    !isVideo && {
      id: "print",
      label: "Print item",
      menuLabel: "Print",
      icon: <Print24Regular />,
      onClick: () => window.print(),
      look: "info",
    },
    {
      id: "faces",
      label: showFaces ? "Hide faces" : "Show faces",
      menuLabel: showFaces ? "Hide faces" : "Show faces",
      icon: <ScanPerson24Regular />,
      onClick: onToggleFaces,
      pressed: showFaces,
      active: showFaces,
      disabled: faceToggleDisabled,
      look: "face",
    },
    !isVideo && {
      id: "edit",
      label: editMode ? "Close editor" : "Edit photo",
      menuLabel: editMode ? "Close editor" : "Edit",
      icon: <ImageEdit24Regular />,
      onClick: onToggleEdit,
      active: editMode,
      look: "info",
    },
    {
      id: "info",
      label: showFileInfo ? "Hide file info" : "Show file info",
      menuLabel: showFileInfo ? "Hide info" : "Info",
      icon: <Info24Regular />,
      onClick: onToggleFileInfo,
      look: "info",
    },
  ];
  return actions.filter((action): action is ViewerAction => Boolean(action));
};
