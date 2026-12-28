/**
 * How alike two faces in one video must be to count as the same person: when
 * its frames are collapsed to one face per person
 * (videoFaceAnalysis/collapseFaceTracks.ts), and when a re-read finds its
 * people again (people/store/matchRedetectedFaces.ts).
 *
 * Lower than the cluster threshold (0.62, faceClusterEngine.ts) on purpose:
 * one clip has one light and one camera, so the same person scores higher
 * there than across years of photos. Measured 2026-10-26 on 6,000 faces of 57
 * named people in the library: different people reach 0.45 in 0.03% of pairs
 * (0.4: 0.09%, 0.5: 0.01%). On 14 real videos, 0.5 left the same person split
 * into two or three tracks at 0.44-0.50, which 0.45 mostly joins. Two faces in
 * one frame are kept apart regardless, which covers people side by side.
 */
export const VIDEO_TRACK_SIMILARITY = 0.45;
