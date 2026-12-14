import { and, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { agentProfiles, agentRuns, features, projects, sandboxes, stages, type Db } from "@bento/db";
import { forgetsBetweenRuns } from "@bento/core";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES, projectHasRepositories, startRunIfIdle } from "./start-run.js";
import { requestRunAbort } from "./run-ownership.js";
import { enqueueRun } from "./queue.js";
import { requeueUndelivered } from "./messages.js";
import { followUpSource, type FollowUpWorkRun } from "./follow-up-source.js";
import { asPipelineRun, type PipelineRun } from "./pipeline-run.js";
import { afterRelease, releaseHeldRuns } from "./held-run.js";

export { followUpSource, type FollowUpWorkRun };

/**
 * The card's newest run someone can continue: any but a judge's. Every
 * follow-up door asks here.
 */
export async function latestConversationRun(db: Db, featureId: string): Promise<PipelineRun | null> {
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.featureId, featureId),
        eq(agentRuns.type, "pipeline"),
        ne(agentRuns.role, "judge"),
      ),
    )
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  // The query already decided this is a card's run.
  return run ? asPipelineRun(run) : null;
}

/** Loads the current stage's assigned agent and decides who a follow-up continues. */
export async function resolveFollowUpRun(
  db: Db,
  feature: { currentStageId: string | null },
  lastWorkRun: FollowUpWorkRun,
): Promise<FollowUpWorkRun> {
  let assignedAgentProfileId: string | null = null;
  if (feature.currentStageId) {
    const [stage] = await db
      .select({ defaultAgentProfileId: stages.defaultAgentProfileId })
      .from(stages)
      .where(eq(stages.id, feature.currentStageId))
      .limit(1);
    assignedAgentProfileId = stage?.defaultAgentProfileId ?? null;
  }
  const stageChanged = Boolean(feature.currentStageId) && lastWorkRun.stageId !== feature.currentStageId;
  return followUpSource({
    currentStageId: feature.currentStageId,
    assignedAgentProfileId,
    lastWorkRun,
    carriedSessionId: stageChanged
      ? await sessionToCarry(db, lastWorkRun, {
          agentProfileId: assignedAgentProfileId ?? lastWorkRun.agentProfileId,
          executor: lastWorkRun.executor,
        })
      : null,
  });
}

/**
 * The CLI session a run on another stage may continue, or null. Carried only
 * for the same agent profile, a tool that keeps sessions, the server's
 * executor, and a machine that still holds the session file. Callers pass the
 * run latestConversationRun picked.
 */
export async function sessionToCarry(
  db: Db,
  lastWorkRun: {
    agentProfileId: string;
    cliSessionId: string | null;
    executor: "server" | "runner";
    sandboxId?: string | null;
  },
  next: { agentProfileId: string; executor: string },
): Promise<string | null> {
  if (!lastWorkRun.cliSessionId) return null;
  if (lastWorkRun.executor !== "server" || next.executor !== "server") return null;
  if (lastWorkRun.agentProfileId !== next.agentProfileId) return null;
  const [profile] = await db
    .select({ cli: agentProfiles.cli })
    .from(agentProfiles)
    .where(eq(agentProfiles.id, next.agentProfileId))
    .limit(1);
  if (!profile || forgetsBetweenRuns(profile.cli)) return null;
  if (lastWorkRun.sandboxId) {
    const [box] = await db
      .select({ status: sandboxes.status })
      .from(sandboxes)
      .where(eq(sandboxes.id, lastWorkRun.sandboxId))
      .limit(1);
    if (!box || box.status === "destroyed") return null;
  }
  return lastWorkRun.cliSessionId;
}

/**
 * How long a move waits for the agent it released. Short: the request holds a
 * pooled connection.
 */
const STAGE_START_RELEASE_MS = 4_000;

/**
 * Starts the agent assigned to this stage. No agent, a looping stage, or a
 * busy card starts nothing.
 */
export async function startAssignedStageAgent(
  ctx: AppContext,
  feature: { id: string; projectId: string },
  stage: { id: string; defaultAgentProfileId: string | null },
  { released = false }: { released?: boolean } = {},
): Promise<void> {
  if (!stage.defaultAgentProfileId) {
    // Nobody starts here, but the stage the card left may still hold its
    // agent open, and the next message would go to it.
    await releaseHeldRuns(ctx, feature.id, { waitMs: 0, keepStageId: stage.id });
    return;
  }
  if (await stageIsLooping(ctx, feature.id, stage.id)) return;
  // Nowhere to check the code out, so a run would only be cancelled.
  if (!(await projectHasRepositories(ctx.db, feature.projectId))) return;

  /**
   * The stage the card left may hold its agent open. It is released first,
   * and this stage's agent starts on its session. One still settling after
   * the wait is followed up, not skipped.
   */
  if (
    !released &&
    (await releaseHeldRuns(ctx, feature.id, { waitMs: STAGE_START_RELEASE_MS, keepStageId: stage.id })) === "releasing"
  ) {
    afterRelease(ctx, feature.id, async () => {
      const [current] = await ctx.db
        .select({ currentStageId: features.currentStageId, status: features.status })
        .from(features)
        .where(eq(features.id, feature.id))
        .limit(1);
      // Only if the card is still on this stage.
      if (current?.currentStageId !== stage.id || current.status !== "active") return;
      await startAssignedStageAgent(ctx, feature, stage, { released: true });
    });
    return;
  }

  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, feature.projectId));
  const executor = project?.executor ?? "server";
  const previous = await latestConversationRun(ctx.db, feature.id);
  const cliSessionId = previous
    ? await sessionToCarry(ctx.db, previous, { agentProfileId: stage.defaultAgentProfileId, executor })
    : null;
  const run = await startRunIfIdle(
    ctx.db,
    {
      type: "pipeline" as const,
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: stage.defaultAgentProfileId,
      prompt: "",
      cliSessionId,
      executor,
    },
    ctx.entitlements,
    ctx.analytics,
  );
  if (run !== "busy" && run !== "gone" && !("outOfCompute" in run) && executor === "server") {
    await enqueueRun(ctx, run.id);
  }
}

/**
 * Stops agents still working a different stage of this card. Keep-stage null
 * (the backlog) stops every run. Parked messages wait for the destination
 * conversation.
 */
export async function stopRunsOutsideStage(
  ctx: AppContext,
  feature: { id: string; projectId: string },
  keepStageId: string | null,
): Promise<void> {
  const active = await ctx.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, feature.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
  /** Imported here so this file does not close a cycle with run-executor. */
  const { captureRunFinished } = active.length > 0 ? await import("./run-executor.js") : { captureRunFinished: null };
  for (const run of active) {
    if (keepStageId && run.stageId === keepStageId) continue;
    requestRunAbort(ctx, run.id);
    const [closed] = await ctx.db
      .update(agentRuns)
      .set({ status: "cancelled", endedAt: new Date(), error: null })
      .where(and(eq(agentRuns.id, run.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
      .returning({ id: agentRuns.id });
    if (!closed) continue;
    const announce = ctx.entitlements?.onRunFinished;
    if (announce) {
      void announce(run.id).catch((err: unknown) => {
        console.warn(`could not record what run ${run.id} cost:`, err);
      });
    }
    if (captureRunFinished) await captureRunFinished(ctx, run.id, "cancelled");
    ctx.bus.emitRunDone(run.id, "cancelled");
    ctx.bus.emitBoardEvent({
      type: "run_updated",
      projectId: feature.projectId,
      featureId: feature.id,
      runId: run.id,
      status: "cancelled",
    });
    await requeueUndelivered(ctx.db, run.id);
  }
}

/**
 * True when automatic hand-off into this stage has run often enough this
 * period to be a loop. A person starting a run by hand is unaffected.
 */
export async function stageIsLooping(ctx: AppContext, featureId: string, stageId: string): Promise<boolean> {
  const since = new Date(Date.now() - LOOP_WINDOW_MS);
  /**
   * Only the runs the evaluator started: they carry no started_by, and the
   * judge is excluded by its prompt prefix.
   */
  const [row] = await ctx.db
    .select({ count: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.featureId, featureId),
        eq(agentRuns.stageId, stageId),
        gte(agentRuns.queuedAt, since),
        isNull(agentRuns.startedBy),
        ne(agentRuns.role, "judge"),
      ),
    );
  const started = row?.count ?? 0;
  if (started < MAX_AUTO_STARTS_PER_STAGE) return false;
  console.warn(
    `feature ${featureId} has been handed to stage ${stageId} ${started} times in the last day; not starting it again automatically`,
  );
  return true;
}

/** Automatic starts allowed on one stage per period. */
const MAX_AUTO_STARTS_PER_STAGE = 3;
const LOOP_WINDOW_MS = 24 * 60 * 60 * 1000;
