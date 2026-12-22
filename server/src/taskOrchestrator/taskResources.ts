import type { Resources, TaskType } from "./taskTypes.ts";

/*
 * Notional resource budgets: what each kind of task reserves, and whether a
 * task fits alongside what is already running.
 */

// Default notional fractions of each resource's capacity (cap 1.0), keyed by
// task type. They exist to bound how much heavy work runs at once and are
// deliberately conservative so the box is not oversubscribed; the real-load gate
// below is the dynamic backstop.
//
// Some types intentionally have no entry and default to no reservation because
// they don't use this static table: audio tasks pass explicit `resources` (their
// GPU/CPU split depends on CUDA availability, decided at runtime in main.ts), and
// video encodes run on the blocking queue, which bypasses the budget entirely.
const RESOURCE_BUDGETS: Partial<Record<TaskType, Partial<Record<Resources, number>>>> = {
  mediaMetadata: { disk: 0.5 },
  diskInfo: { disk: 0.5 },
  // Heavy combined pass (decode + face detection + CLIP). The dominant
  // background CPU consumer; leaves only a sliver so a single user-triggered
  // image conversion can still slip alongside it. When CUDA is present the
  // face (ONNX) and CLIP (torch) models run on the GPU, so it claims a GPU
  // share too: without it the budget saw image analysis as CPU-only and let
  // it become a third resident GPU model on top of both audio workers,
  // exhausting an 8 GB card's VRAM (cudaErrorMemoryAllocation). At gpu: 0.5,
  // any two of the three GPU workers may run concurrently but the third is
  // gated until one frees VRAM.
  imageAnalysis: { cpu: 0.75, gpu: 0.5, memoryMB: 2500 },
};

export const getResourceRequirements = (
  type?: TaskType,
): Partial<Record<Resources, number>> => (type && RESOURCE_BUDGETS[type]) || {};

/** The resources a task can't get right now; empty when it can start. */
export const unmetResources = (
  state: Record<Resources, number>,
  requirements: Partial<Record<Resources, number>>,
  availableMemoryMB: () => number,
): Resources[] =>
  (Object.entries(requirements) as Array<[Resources, number | undefined]>)
    .filter(([resource, amount]) => {
      if (amount == null) return false;
      // Compare against live OS memory minus what's already reserved, so the
      // system never over-commits RAM across concurrent ML workers.
      if (resource === "memoryMB") return availableMemoryMB() - state.memoryMB < amount;
      return state[resource] + amount > 1;
    })
    .map(([resource]) => resource);

export const canRunTask = (
  state: Record<Resources, number>,
  requirements: Partial<Record<Resources, number>>,
  availableMemoryMB: () => number,
): boolean => unmetResources(state, requirements, availableMemoryMB).length === 0;

export const checkoutResources = (
  state: Record<Resources, number>,
  requirements: Partial<Record<Resources, number>>,
) => {
  Object.entries(requirements).forEach(([resource, amount]) => {
    state[resource as Resources] += amount ?? 0;
  });
};

export const checkInResources = (
  state: Record<Resources, number>,
  requirements: Partial<Record<Resources, number>>,
) => {
  Object.entries(requirements).forEach(([resource, amount]) => {
    state[resource as Resources] = Math.max(
      state[resource as Resources] - (amount ?? 0),
      0,
    );
  });
};
