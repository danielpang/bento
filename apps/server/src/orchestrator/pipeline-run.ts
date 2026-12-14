import type { agentRuns } from "@bento/db";

export type AgentRunRow = typeof agentRuns.$inferSelect;

/**
 * A card's run. `featureId` and `stageId` are nullable on agent_runs, so each
 * entry point narrows once to this type.
 */
export type PipelineRun = AgentRunRow & {
  type: "pipeline";
  featureId: string;
  stageId: string;
};

/** Whether this row is the pipeline's. The id checks make it a type guard, not a cast. */
export function isPipelineRun(run: AgentRunRow): run is PipelineRun {
  return run.type === "pipeline" && run.featureId !== null && run.stageId !== null;
}

/** Throws for a swarm run: a quiet return would leave it queued forever. */
export function asPipelineRun(run: AgentRunRow): PipelineRun {
  if (!isPipelineRun(run)) {
    throw new Error(`run ${run.id} is a ${run.type} run, not a pipeline run`);
  }
  return run;
}
