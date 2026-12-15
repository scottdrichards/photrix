import type { ReactNode } from "react";
import {
  ArrowDownload24Regular,
  ClosedCaption24Regular,
  ClosedCaptionOff24Regular,
  DocumentSearch24Regular,
  ImageEdit24Regular,
  Info24Regular,
  Print24Regular,
  ScanPerson24Regular,
  Share24Regular,
} from "@fluentui/react-icons";
import type { PhotoItem } from "../../api";
import type { useVideoPlayback } from "./useVideoPlayback";
import type { useViewerTranscript } from "./useViewerTranscript";

/** What both the desktop toolbar and the phone's top bar and menu are given. */
export type ViewerActionProps = {
  photo: PhotoItem;
  video: Pick<
    ReturnType<typeof useVideoPlayback>,
    "videoStatus" | "hlsLevels" | "manualLevel" | "activeLevelHeight" | "chooseLevel"
  >;
  transcript: ReturnType<typeof useViewerTranscript>;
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
  id:
    | "share"
    | "download"
    | "print"
    | "searchCaptions"
    | "captions"
    | "faces"
    | "edit"
    | "info";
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
  transcript,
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
    isVideo &&
      transcript.transcriptSegments.length > 0 && {
        id: "searchCaptions",
        label: "Search captions",
        title: "Find where something is said",
        menuLabel: "Find in captions",
        icon: <DocumentSearch24Regular />,
        onClick: () => transcript.setShowTranscriptSearch((current) => !current),
        pressed: transcript.showTranscriptSearch,
        look: "face",
      },
    isVideo &&
      Boolean(transcript.transcriptTrackUrl) && {
        id: "captions",
        label: transcript.showCaptions ? "Hide captions" : "Show captions",
        menuLabel: transcript.showCaptions ? "Hide captions" : "Show captions",
        icon: transcript.showCaptions ? (
          <ClosedCaption24Regular />
        ) : (
          <ClosedCaptionOff24Regular />
        ),
        onClick: () => transcript.setShowCaptions((current) => !current),
        look: "face",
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

/** The quality picker's choices, best first, when the stream offers more than one. */
export const qualityChoices = ({
  photo,
  video: { videoStatus, hlsLevels, activeLevelHeight },
}: Pick<ViewerActionProps, "photo" | "video">) => {
  if (photo.mediaType !== "video" || videoStatus !== "hls" || hlsLevels.length <= 1)
    return null;
  return [
    { value: -1, label: `Auto${activeLevelHeight ? ` (${activeLevelHeight}p)` : ""}` },
    ...[...hlsLevels].reverse().map((level) => ({
      value: level.index,
      label: level.height >= 2160 ? "4K" : `${level.height}p`,
    })),
  ];
};
