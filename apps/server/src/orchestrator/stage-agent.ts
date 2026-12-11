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
 * The card's newest run that is a conversation someone can continue:
 * everything except a judge run, whose session belongs to the gate.
 * Every follow-up door (the message route, resolve-conflicts, queued
 * message delivery) asks this same question; copying the query let the
 * copies drift.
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
  // Narrowed where the query already decided it: everything downstream
  // takes a card's run and none of it re-checks the columns.
  return run ? asPipelineRun(run) : null;
}

/**
 * Loads the current stage's assigned agent and decides who a follow-up
 * continues. Callers already have the last work run; this is the stage
 * lookup they would otherwise copy.
 */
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
 * The CLI session a run on another stage may continue, or null when it
 * has to start its own.
 *
 * A card is one conversation. Each stage used to start its agent on a
 * fresh session, so the agent of the second stage knew nothing the
 * first one had read, tried or been told, and a person who answered
 * the card after it advanced was talking to somebody new. The session
 * now follows the card from stage to stage, and each stage's prompt
 * arrives in it as the next message.
 *
 * Only where the session can actually be opened:
 *
 * - The same agent. A session id means something to the CLI that wrote
 *   it and to no other, and a stage given a different agent on the
 *   same tool (a reviewer, say) was given it to look with fresh eyes,
 *   its own model and its own skill. That stage starts fresh, with the
 *   compacted history a cold follow-up gets.
 * - A tool that keeps sessions at all (not pool or dsh).
 * - The server's executor. A runner builds its prompt on its own
 *   machine, and one running an older build would resume the session
 *   without this stage's instructions.
 * - A machine that still holds it. The session is a file in the
 *   sandbox: a run whose machine was destroyed since (an idle card
 *   reaped, a reopened card) has nothing to resume, and every tool but
 *   Claude Code fails such a resume outright. A run with no sandbox
 *   row ran on this host (the local process driver), where the file
 *   outlives everything.
 *
 * A judge's session is never the card's conversation; callers pass the
 * run latestConversationRun picked, which already leaves judges out.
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
 * How long a move waits, in the request that made it, for the agent it
 * released. Short, because the request holds a pooled connection while
 * it waits; a release that takes longer is followed up after it.
 */
const STAGE_START_RELEASE_MS = 4_000;

/**
 * Starts the agent assigned to this stage, the same way arriving by
 * advance or by a forward drag does.
 *
 * No agent, or a stage already looping, starts nothing: the card still
 * moved, and a person can run an agent by hand. Busy is the working
 * run's problem; its finish queues the evaluation that will look here.
 */
export async function startAssignedStageAgent(
  ctx: AppContext,
  feature: { id: string; projectId: string },
  stage: { id: string; defaultAgentProfileId: string | null },
  /** Set by the retry below, which has already waited for the held agent. */
  { released = false }: { released?: boolean } = {},
): Promise<void> {
  if (!stage.defaultAgentProfileId) {
    // Nobody starts here, but the stage the card left may still hold
    // its agent open. Left alone it would keep the card busy on a stage
    // it is no longer in, and the next message would go to it.
    await releaseHeldRuns(ctx, feature.id, { waitMs: 0, keepStageId: stage.id });
    return;
  }
  if (await stageIsLooping(ctx, feature.id, stage.id)) return;
  // Nowhere to check the code out. Starting a run would only cancel
  // it a moment later. The board says how to add a repository.
  if (!(await projectHasRepositories(ctx.db, feature.projectId))) return;

  /**
   * The stage the card just left may still have its agent held open,
   * waiting for a message (an approval given while it waits is the
   * ordinary case). That agent has nothing to do, so it is let go
   * first, and the stage's own agent starts on the session it leaves
   * behind. One still settling after the wait is followed up here
   * rather than skipped: a skipped start left the card on a stage
   * whose agent nobody had asked for.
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
      // Only if the card is still where this start was meant for it.
      if (current?.currentStageId !== stage.id || current.status !== "active") return;
      await startAssignedStageAgent(ctx, feature, stage, { released: true });
    });
    return;
  }

  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, feature.projectId));
  const executor = project?.executor ?? "server";
  // The card's conversation so far, for the stage's agent to continue.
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
 * Stops agents still working a different stage of this card.
 *
 * Send-back has to actually switch: leaving the previous stage's agent
 * running keeps the card busy, so a follow-up still lands in the old
 * conversation and the person cannot start the destination one. Runs
 * already on the stage being entered are left alone. Keep-stage null
 * means the backlog, so every working run stops.
 *
 * Does not deliver parked messages as a resume of the stopped agent.
 * Those wait for the person to start the destination conversation,
 * which is how they say why the card came back.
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
  /**
   * Billing and analytics: the same announcement a person-stopped run
   * gets. Imported here so this file does not close a cycle with
   * run-executor, which already imports resolveFollowUpRun from here.
   */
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
 * True when automatic hand-off into this stage has already run enough
 * times recently that another start would be a loop.
 *
 * The specific runaway: a gate that never passes sends the card back,
 * the evaluator hands it to the same agent, the agent fails the same
 * way, and nobody is in the loop while the meter runs. A person
 * starting a run by hand is unaffected, which is the point: the guard
 * is on the automatic door, not on the card.
 *
 * Counted within the current period rather than for all time, so a
 * long lived card that legitimately revisits a stage over months is
 * not held against its own history.
 */
export async function stageIsLooping(ctx: AppContext, featureId: string, stageId: string): Promise<boolean> {
  const since = new Date(Date.now() - LOOP_WINDOW_MS);
  /**
   * Only the runs the evaluator itself started. The count used to take
   * every run on the stage, so three chat messages in an afternoon,
   * each of which resumes as its own run, silently disabled automatic
   * hand-off into that stage, the exact opposite of the promise below
   * that a person is unaffected. Evaluator starts carry no started_by,
   * and the judge, which also carries none, is excluded by its prompt
   * prefix: judging is the gate examining work, not the loop this
   * guard exists to catch.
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

/**
 * Three automatic starts on one stage. Enough for a stage that
 * legitimately retries, few enough that a loop is caught in hours
 * rather than in an invoice.
 */
const MAX_AUTO_STARTS_PER_STAGE = 3;
const LOOP_WINDOW_MS = 24 * 60 * 60 * 1000;
