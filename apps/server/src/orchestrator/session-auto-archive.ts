import { and, eq, gt, gte, inArray, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { agentRuns, featureMessages, features, projects } from "@bento/db";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

export async function archiveIdleSessions(ctx: AppContext, now = new Date()): Promise<void> {
  const cutoff = sql`${now.toISOString()}::timestamptz - ${projects.sessionAutoArchiveDays} * interval '24 hours'`;
  const eligible = and(
    gt(projects.sessionAutoArchiveDays, 0),
    eq(features.kind, "card"),
    eq(features.standalone, true),
    isNull(features.currentStageId),
    isNull(features.archivedAt),
    lt(features.updatedAt, cutoff),
    notExists(ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.featureId, features.id),
      or(inArray(agentRuns.status, ACTIVE_RUN_STATUSES), gte(agentRuns.queuedAt, cutoff), gte(agentRuns.endedAt, cutoff)),
    ))),
    notExists(ctx.db.select({ id: featureMessages.id }).from(featureMessages).where(and(
      eq(featureMessages.featureId, features.id),
      or(inArray(featureMessages.status, ["queued", "sent"]), gte(featureMessages.createdAt, cutoff)),
    ))),
  );
  const inProject = eq(features.projectId, projects.id);
  const candidates = await ctx.db.select({ id: features.id }).from(features)
    .innerJoin(projects, inProject).where(eligible);

  for (let i = 0; i < candidates.length; i += 100) {
    const ids = candidates.slice(i, i + 100).map(({ id }) => id);
    const archived = await ctx.db.transaction(async (tx) => {
      // Share the run-start lock, then recheck activity in a fresh snapshot.
      const locked = await tx.select({ id: features.id }).from(features)
        .where(inArray(features.id, ids)).for("update", { skipLocked: true });
      if (!locked.length) return [];
      return tx.update(features).set({ archivedAt: now }).from(projects)
        .where(and(inProject, eligible, inArray(features.id, locked.map(({ id }) => id))))
        .returning({ id: features.id, projectId: features.projectId });
    });
    for (const { id, projectId } of archived) {
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId, featureId: id });
    }
  }
}
