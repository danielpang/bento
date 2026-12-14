import { DEFAULT_STAGES } from "@bento/core";

/**
 * A project's stage lane count at its last load here, for the skeleton. Per
 * browser and best effort: a wrong count costs only a layout shift.
 */
const key = (projectId: string) => `bento:board-stages:${projectId}`;

/** The most columns a skeleton draws, backlog and done included. */
export const MAX_SKELETON_LANES = 5;

/** Backlog and done frame every board; the rest are stage lanes. */
export const MAX_SKELETON_STAGES = MAX_SKELETON_LANES - 2;

export function defaultSkeletonStages(): number {
  return Math.min(DEFAULT_STAGES.length, MAX_SKELETON_STAGES);
}

/** The count when it fits, otherwise the default shape. */
export function skeletonStageCount(count: number): number {
  return Number.isInteger(count) && count >= 0 && count <= MAX_SKELETON_STAGES ? count : defaultSkeletonStages();
}

/** Stored counts are kept to three digits, so the read can refuse anything longer. */
const MAX_STORED = 999;

export type StorageWindow = Pick<Window, "localStorage">;

function browserOrNull(): StorageWindow | null {
  return typeof window === "undefined" ? null : window;
}

export function rememberedStageCount(projectId: string | null, browser: StorageWindow | null = browserOrNull()): number {
  if (projectId && browser) {
    try {
      const saved = browser.localStorage.getItem(key(projectId));
      // Digits only: Number("") is 0, and an emptied key is not a board.
      const count = saved !== null && /^\d{1,3}$/.test(saved) ? Number(saved) : NaN;
      return skeletonStageCount(count);
    } catch { /* Storage can be unavailable. The seeded shape is the guess. */ }
  }
  return defaultSkeletonStages();
}

export function rememberStageCount(projectId: string, count: number, browser: StorageWindow | null = browserOrNull()): void {
  if (!browser || !Number.isInteger(count) || count < 0) return;
  // The real count, not the drawn one, so the cap can change without
  // rewriting stored values.
  const stored = Math.min(count, MAX_STORED);
  try { browser.localStorage.setItem(key(projectId), String(stored)); } catch { /* Best effort. */ }
}

/** Loads the board's pipeline and remembers its stage count. */
export async function loadBoardPipeline<P extends { stages: readonly unknown[] }>(
  client: { getPipeline(projectId: string): Promise<P> },
  projectId: string,
  browser: StorageWindow | null = browserOrNull(),
): Promise<P> {
  const pipeline = await client.getPipeline(projectId);
  rememberStageCount(projectId, pipeline.stages.length, browser);
  return pipeline;
}

/** Imports a pipeline file and remembers its stage count. */
export async function importBoardPipeline<R extends { stages: number }>(
  client: { importPipeline(projectId: string, yaml: string): Promise<R> },
  projectId: string,
  yaml: string,
  browser: StorageWindow | null = browserOrNull(),
): Promise<R> {
  const result = await client.importPipeline(projectId, yaml);
  rememberStageCount(projectId, result.stages, browser);
  return result;
}
