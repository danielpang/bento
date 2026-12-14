import type { Feature, Stage } from "@bento/api-client";

export function statusColor(status: string): string {
  switch (status) {
    case "running":
    case "starting":
    case "queued":
      return "blue";
    case "succeeded":
      return "green";
    case "failed":
      return "red";
    case "gated":
      return "yellow";
    default:
      return "gray";
  }
}

/**
 * A card's state in one word. A working agent outranks the gate, because a
 * card stays gated while an agent judges or re-runs it.
 */
export function cardState(feature: Feature, runStatus: string | undefined): string {
  if (feature.status === "done") return "completed";
  if (feature.status === "cancelled") return "cancelled";
  if (runStatus === "queued" || runStatus === "starting" || runStatus === "running") return runStatus;
  if (feature.status === "gated") return "gated";
  if (!feature.currentStageId) return "backlog";
  return runStatus ?? "idle";
}

export function isFinished(feature: Pick<Feature, "status">): boolean {
  return feature.status === "done" || feature.status === "cancelled";
}

const inBacklog = (feature: Feature) => !feature.currentStageId && !isFinished(feature);
const inLane = (feature: Feature, stageId: string) =>
  feature.currentStageId === stageId && !isFinished(feature);

/** Selection order: backlog, stages, then finished cards (kept apart). */
export function orderFeatures(stages: Stage[], features: Feature[]): Feature[] {
  const backlog = features.filter(inBacklog);
  const staged = stages.flatMap((stage) => features.filter((f) => inLane(f, stage.id)));
  const finished = features.filter(isFinished);
  return [...backlog, ...staged, ...finished];
}
