// Public API surface — all consumers import from 'api' or 'api/index'.
// Internal modules (http, filters, photoItem) are not re-exported; only
// the public-facing types and functions appear here.

export type {
  BackgroundTaskStatus,
  DateRangeFilter,
  GeoBounds,
  SearchSource,
  ApiPhotoItem,
  PhotoItem,
  GeoPoint,
  DateHistogramBucket,
  DateHistogramResult,
  FaceBox,
  ClusterFace,
  FaceAnomalyFlag,
  FaceVerdict,
  ReviewFace,
  PersonReview,
  OptimizeProposal,
  PersonCluster,
  PersonClusterWithFaces,
  PersonCentroid,
  PeopleClustersResult,
  PersonClusterDetailResult,
  ApiPhotoResponse,
  FetchPhotosOptions,
  FetchFoldersOptions,
  SuggestionsField,
  FetchSuggestionsOptions,
  FetchPhotosResult,
  SuggestionWithCount,
  FolderSummary,
  FetchGeotaggedPhotosOptions,
  FetchDateRangeOptions,
  FetchDateHistogramOptions,
  FetchPeopleClustersOptions,
  ProgressEntry,
  ServerStatus,
  SemanticSearchResult,
  FetchSemanticSearchOptions,
  VideoNegotiationResult,
  TranscriptSegment,
  FaceClusterPCAPoint,
  MomentClusterMember,
  MomentClusterDetail,
  TaskHoldup,
  FaceAppearance,
} from "./api.type";

export { buildShareScope } from "./filters";
export { fetchShareScopeCount, LARGE_SHARE_THRESHOLD, mintViewLink } from "./share";

export { subscribeStatusStream, fetchStatus, setBackgroundTasksEnabled, clearHlsSessions } from "./status";

export {
  fetchFolders,
  fetchPhotos,
  fetchPhotoByPath,
  fetchGeotaggedPhotos,
  buildGeoPointThumbnailUrl,
  fetchDateHistogram,
  fetchSemanticSearch,
  updatePhotoMetadata,
} from "./photos";

export type { CapChange } from "./personReview";

export type { PhotoMetadataPatch } from "./photos";

export { createFallbackPhoto, buildMomentClusterPreviewUrl } from "./photoItem";

export {
  fetchPeopleClusters,
  fetchClusterDetail,
  fetchFaceClustersPCA,
  fetchPeopleFacesForFile,
  fetchNamedPeople,
  fetchClusterFacePreview,
  buildFaceCropUrl,
  renameCluster,
  mergeClusters,
  assignFaceToPerson,
  separateCluster,
  setPersonTags,
  excludeFaceFromCluster,
} from "./people";

export {
  fetchPersonReview,
  applyPersonCutoff,
  setFaceVerdicts,
  refitCluster,
  shrinkToExcludeFace,
} from "./personReview";

export {
  fetchMomentClusterDetail,
  setMomentClusterRepresentative,
  dissolveMomentCluster,
} from "./momentClusters";

export { fetchSuggestions, fetchSuggestionsWithCounts } from "./suggestions";

export { negotiateVideoPlayback, fetchTranscriptSegments } from "./video";

export type {
  SearchModelLoad,
  SearchModelState,
  SearchSourceOutcome,
  SearchSourceStatus,
  SearchStatusDetail,
} from "./searchStatus";
export {
  fetchSearchStatus,
  fetchSearchStatusDetail,
  SearchUnavailableError,
} from "./searchStatus";

export type { FeedbackItem, FeedbackStatus } from "./feedback";
export { fetchFeedbackItems } from "./feedback";

export { fetchPhotoCaption, streamPhotoDescription } from "./photoCaption";

export type { DefaultExclusionFilter } from "./settings";
export { fetchDefaultExclusionFilter, setDefaultExclusionFilter } from "./settings";

export { fetchFeatureFlags, setFeatureFlagOverride } from "./featureFlags";
export { fetchUnreadableFiles, retryUnreadableFiles } from "./unreadableFiles";
