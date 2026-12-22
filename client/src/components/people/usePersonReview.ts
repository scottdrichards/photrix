import { useCallback, useEffect, useState } from "react";
import type { CapChange, PersonReview, ReviewFace } from "../../api";
import {
  applyPersonCutoff,
  fetchPersonReview,
  refitCluster,
  setFaceVerdicts,
  shrinkToExcludeFace,
} from "../../api";

/**
 * One person's review and the repairs made from it: loads the ranked faces
 * (with the server's suggested cut line), and runs each action (verdicts,
 * removal, refit, cut, clearing the radius), reloading and telling the
 * caller after each.
 */
export const usePersonReview = (personId: string, onChanged: () => void) => {
  const [review, setReview] = useState<PersonReview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * Index of the first face *below* the line, or null for no line. Starts at
   * the server's suggestion so the common case is one click: look, then apply.
   */
  const [cutIndex, setCutIndex] = useState<number | null>(null);
  /** A removal waiting on confirmation because it would take others with it. */
  const [pendingRemoval, setPendingRemoval] = useState<{
    face: ReviewFace;
    preview: CapChange;
  } | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const next = await fetchPersonReview(personId, signal);
        if (signal?.aborted) return;
        setReview(next);
        setCutIndex(next.suggestedCutoff?.keepCount ?? null);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load review");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [personId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const runAction = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      await load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const handleVerdict = (face: ReviewFace, verdict: "confirmed" | "rejected") =>
    runAction(() =>
      setFaceVerdicts([face.faceId], face.verdict === verdict ? null : verdict),
    );

  /**
   * Removing a face has two different mechanisms behind one button, and which
   * one applies is a property of the geometry rather than a choice the user
   * should have to understand.
   *
   * Tightening the cluster's radius is preferred: it is a statement about the
   * cluster's shape, so it keeps this face — and anything further out — from
   * drifting back in on the next scan. But a cap can only exclude from the
   * outside in, so a convincing look-alike sitting *closer* to the centre than
   * genuine members cannot be removed that way at any radius. The server says
   * so (`excludable: false`) and we fall back to a per-face exception.
   *
   * In between there is the case worth asking about: tightening works, but
   * takes others with it. That is what the confirmation is for.
   */
  const handleRemove = async (face: ReviewFace) => {
    setBusy(true);
    try {
      const preview = await shrinkToExcludeFace({
        clusterId: personId,
        faceId: face.faceId,
        dryRun: true,
      });
      if (preview.excludable === false) {
        await setFaceVerdicts([face.faceId], "rejected");
        await load();
        onChanged();
        return;
      }
      if (preview.affected <= 1) {
        await shrinkToExcludeFace({ clusterId: personId, faceId: face.faceId });
        await load();
        onChanged();
        return;
      }
      setPendingRemoval({ face, preview });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not work out what that removes",
      );
    } finally {
      setBusy(false);
    }
  };

  const confirmRemoval = () => {
    const pending = pendingRemoval;
    if (!pending) return;
    setPendingRemoval(null);
    return runAction(() =>
      shrinkToExcludeFace({ clusterId: personId, faceId: pending.face.faceId }),
    );
  };

  const exceptOnly = () => {
    const pending = pendingRemoval;
    if (!pending) return;
    setPendingRemoval(null);
    return runAction(() => setFaceVerdicts([pending.face.faceId], "rejected"));
  };

  const handleRefit = () => runAction(() => refitCluster(personId));

  const applyCut = (threshold: number) =>
    runAction(() => applyPersonCutoff({ clusterId: personId, threshold }));

  const handleClearRadius = () =>
    runAction(() => applyPersonCutoff({ clusterId: personId, threshold: null }));

  const handleRestore = (face: ReviewFace) =>
    runAction(() => setFaceVerdicts([face.faceId], null));

  return {
    review,
    loading,
    error,
    busy,
    cutIndex,
    setCutIndex,
    pendingRemoval,
    setPendingRemoval,
    handleVerdict,
    handleRemove,
    confirmRemoval,
    exceptOnly,
    handleRefit,
    applyCut,
    handleClearRadius,
    handleRestore,
  };
};
