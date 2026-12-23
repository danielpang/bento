import { and, desc, eq, ne } from "drizzle-orm";
import { agentRuns, type Db } from "@bento/db";
import { asPipelineRun, type PipelineRun } from "./pipeline-run.js";

/** The card's newest run someone can continue. Every follow-up door asks here. */
export async function latestConversationRun(db: Db, featureId: string): Promise<PipelineRun | null> {
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), eq(agentRuns.type, "pipeline"), ne(agentRuns.role, "judge")))
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  // The query already decided this is a card's run.
  return run ? asPipelineRun(run) : null;
}

/** What a follow-up continues: the stage, agent and session of the last work run. */
export interface FollowUpWorkRun {
  stageId: string;
  agentProfileId: string;
  cliSessionId: string | null;
  executor: "server" | "runner";
  /** The machine the run worked in; absent or null for one on this host. */
  sandboxId?: string | null;
}
