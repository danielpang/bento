import { and, eq, isNull, ne } from "drizzle-orm";
import { featureEvents, features, type Db } from "@bento/db";
import type { AppContext } from "../context.js";
import { queueLinearOutbound } from "./linear-sync.js";
import { queueSandboxReap } from "./reap-sandbox.js";

export type FeatureEvent = {
  featureId: string;
  kind: "stage_moved" | "status_changed";
  fromStageId?: string | null;
  toStageId?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  trigger: "manual" | "manual_back" | "agent_run" | "system";
  actorUserId?: string | null;
  runId?: string | null;
  detail?: Record<string, unknown> | null;
};

type FeatureEventWriter = Pick<Db, "insert">;

/** Appends to a feature's history. Takes a writer to join the caller's transaction. */
export async function insertFeatureEvent(db: FeatureEventWriter, event: FeatureEvent): Promise<void> {
  await db.insert(featureEvents).values({
    featureId: event.featureId,
    kind: event.kind,
    fromStageId: event.fromStageId ?? null,
    toStageId: event.toStageId ?? null,
    fromStatus: event.fromStatus ?? null,
    toStatus: event.toStatus ?? null,
    trigger: event.trigger,
    actorUserId: event.actorUserId ?? null,
    runId: event.runId ?? null,
    detail: event.detail ?? null,
  });
}

/**
 * What a history row triggers, run after commit: a job queued inside a
 * transaction that rolls back would describe nothing.
 */
export async function queueFeatureEventFollowUps(ctx: AppContext, event: FeatureEvent): Promise<void> {
  // Mirror the transition to Linear when the card came from there. Queued, so
  // a slow Linear API never blocks the board.
  await queueLinearOutbound(ctx, {
    featureId: event.featureId,
    toStatus: event.toStatus,
    toStageId: event.toStageId,
  });
}

/** Marks a card done and gives its sandbox back. Returns null when it already was. */
export async function finishFeature(
  ctx: AppContext,
  featureId: string,
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature) return null;

  /** Guarded on the stage and on not being done, so a double click finishes once. */
  const events: FeatureEvent[] = [
    {
      featureId: feature.id,
      kind: "stage_moved",
      fromStageId: feature.currentStageId,
      // Null, as at the end of the pipeline.
      toStageId: null,
      trigger: "manual",
      actorUserId: actorUserId ?? null,
    },
    {
      featureId: feature.id,
      kind: "status_changed",
      fromStatus: feature.status,
      toStatus: "done",
      trigger: "manual",
      actorUserId: actorUserId ?? null,
    },
  ];

  // Both history rows commit with the finish, so a crash cannot leave a done
  // card with half its history.
  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(features)
      .set({ status: "done", updatedAt: new Date() })
      .where(
        and(
          eq(features.id, feature.id),
          feature.currentStageId
            ? eq(features.currentStageId, feature.currentStageId)
            : isNull(features.currentStageId),
          ne(features.status, "done"),
        ),
      )
      .returning();
    if (!row) return null;
    for (const event of events) await insertFeatureEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  for (const event of events) await queueFeatureEventFollowUps(ctx, event);
  await queueSandboxReap(ctx, feature.id);

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: "done",
    currentStageId: feature.currentStageId,
  });

  return { status: "done", currentStageId: feature.currentStageId };
}

/** Reopens a finished card. Nothing starts. */
export async function reopenFeature(
  ctx: AppContext,
  featureId: string,
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature || feature.status !== "done") return null;

  const event: FeatureEvent = {
    featureId: feature.id,
    kind: "status_changed",
    fromStatus: "done",
    toStatus: "active",
    trigger: "manual_back",
    actorUserId: actorUserId ?? null,
  };

  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(features)
      .set({ status: "active", updatedAt: new Date() })
      .where(and(eq(features.id, feature.id), eq(features.status, "done")))
      .returning();
    if (!row) return null;
    await insertFeatureEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  await queueFeatureEventFollowUps(ctx, event);

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: "active",
    currentStageId: feature.currentStageId,
  });

  return { status: "active", currentStageId: feature.currentStageId };
}

export function defaultFeatureBranch(feature: { title: string; id: string }): string {
  return `feature/${slugify(feature.title)}-${feature.id.slice(0, 8)}`;
}

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "feature"
  );
}

/** Gives back the machine of a card that is done or cancelled. */
export async function reapIfFinished(ctx: AppContext, featureId: string): Promise<void> {
  const [feature] = await ctx.db.select({ status: features.status }).from(features).where(eq(features.id, featureId));
  if (feature?.status === "done" || feature?.status === "cancelled") await queueSandboxReap(ctx, featureId);
}
