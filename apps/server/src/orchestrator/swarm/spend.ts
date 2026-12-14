import { and, eq, inArray, sql } from "drizzle-orm";
import { agentRuns, swarms } from "@bento/db";
import type { AppContext } from "../../context.js";

/**
 * Fired when a swarm ends, with its spend broken down by role and by cost
 * tier. One event per swarm, so dashboards sum `cost_usd`. A floor, not a
 * bill: silent tools report nothing.
 */
export const AGENT_SWARM_SPEND_EVENT = "agent swarm spend";

export type SwarmSpendOutcome = "done" | "cancelled" | "budget_exhausted" | "timed_out" | "failed";

/** Awaited so the event is queued before the caller moves on. A failure only warns. */
export async function captureSwarmSpend(
  ctx: Pick<AppContext, "db" | "analytics">,
  swarmId: string,
  outcome: SwarmSpendOutcome,
): Promise<void> {
  const analytics = ctx.analytics;
  if (!analytics) return;
  try {
    const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, swarmId)).limit(1);
    if (!swarm) return;

    /*
     * Counted from the runs to say where the money went. The swarm's columns
     * are the authority for the total and are sent too.
     */
    const rows = await ctx.db
      .select({
        role: agentRuns.role,
        tier: agentRuns.costTier,
        runs: sql<number>`count(*)::int`,
        costUsd: sql<string | null>`sum(${agentRuns.costUsd})`,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.swarmId, swarmId), inArray(agentRuns.status, ["succeeded", "failed", "cancelled"])))
      .groupBy(agentRuns.role, agentRuns.costTier);

    const byRole: Record<string, number> = {};
    const byTier: Record<string, number> = {};
    const runsByRole: Record<string, number> = {};
    let runs = 0;
    let untiered = 0;
    for (const row of rows) {
      const usd = row.costUsd === null ? 0 : Number(row.costUsd);
      byRole[row.role] = (byRole[row.role] ?? 0) + usd;
      runsByRole[row.role] = (runsByRole[row.role] ?? 0) + row.runs;
      runs += row.runs;
      // A run with no tier is counted apart.
      if (row.tier === null) untiered += row.runs;
      else byTier[row.tier] = (byTier[row.tier] ?? 0) + usd;
    }

    analytics.capture({
      event: AGENT_SWARM_SPEND_EVENT,
      userId: swarm.startedBy ?? null,
      organizationId: swarm.organizationId,
      properties: {
        swarm_id: swarm.id,
        project_id: swarm.projectId,
        outcome,
        /*
         * Measured and estimated spend count toward the budget; notional and
         * legacy costs do not.
         */
        cost_usd: Number(swarm.spentMeasuredUsd) + Number(swarm.spentEstimatedUsd),
        measured_usd: Number(swarm.spentMeasuredUsd),
        estimated_usd: Number(swarm.spentEstimatedUsd),
        assumed_usd: Number(swarm.spentAssumedUsd),
        notional_usd: Number(swarm.spentNotionalUsd),
        budget_usd: swarm.budgetUsd === null ? null : Number(swarm.budgetUsd),
        by_role: byRole,
        by_tier: byTier,
        runs_by_role: runsByRole,
        run_count: runs,
        runs_without_tier: untiered,
        max_workers: swarm.maxWorkers,
      },
    });
  } catch (err) {
    console.warn(`could not record what swarm ${swarmId} spent:`, err);
    analytics.captureException(err, null, null, { swarm_id: swarmId, source: "swarm_spend" });
  }
}
