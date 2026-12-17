import { and, asc, desc, eq, isNull, ne } from "drizzle-orm";
import { moveRefusal } from "../handoff/lock.js";
import { gateCriteria, type GateCriterion } from "@bento/core";
import { agentProfiles, agentRuns, featureEvents, features, gateChecks, projects, repositories, runEvents, sandboxes, stages } from "@bento/db";
import type { Db } from "@bento/db";
import { evaluateGate, type GateContext, type GateResult } from "@bento/gates";
import { parseRepoUrl } from "@bento/github";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { featurePullRequestTargets } from "../feature-prs.js";
import { ACTIVE_RUN_STATUSES, NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "./start-run.js";
import { enqueueRun } from "./queue.js";
import { queueLinearOutbound } from "./linear-sync.js";
import { gatedReasonJob, queueSlackNotify } from "./slack-notify.js";
import { queueSandboxReap } from "./reap-sandbox.js";
import { captureStageSpend } from "./stage-spend.js";
import { driverForSandbox, SandboxDriverUnavailable } from "./sandbox-driver.js";
import { startAssignedStageAgent, stopRunsOutsideStage } from "./stage-agent.js";

type Feature = typeof features.$inferSelect;
type Stage = typeof stages.$inferSelect;

/**
 * Evaluates the current stage's gate and advances the card when every
 * criterion passes. Manual approval is a gate_check row like the automated
 * ones.
 */
export async function evaluateFeatureGate(ctx: AppContext, featureId: string): Promise<void> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature) return;
  // Its gate is the other machine's to evaluate now.
  if (moveRefusal(feature)) return;
  if (feature.status === "done" || feature.status === "cancelled") {
    // Run settlement arrives here even when a person finished the card during
    // provisioning, and the earlier reap could not target the new machine.
    await queueSandboxReap(ctx, featureId);
    return;
  }
  if (!feature.currentStageId) return;

  const [stage] = await ctx.db.select().from(stages).where(eq(stages.id, feature.currentStageId));
  if (!stage) return;

  /**
   * A manual stage moves only on a person's decision. The legacy `manual`
   * criterion makes a stage manual whatever its mode says.
   */
  const declared = parseCriteria(stage.gateCriteria);
  if (stage.gateType === "manual" || declared.some((c) => c.type === "manual")) {
    await markWaitingForApproval(ctx, feature, stage);
    return;
  }

  /** An automatic stage with no criteria still waits for its agent's run. */
  const criteria: GateCriterion[] = declared.length > 0 ? declared : [{ type: "run_succeeded" }];

  /** Rebase runs are excluded: they maintain the pull request, not the stage's work. */
  const [lastRun] = await ctx.db
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.featureId, feature.id),
        eq(agentRuns.stageId, stage.id),
        ne(agentRuns.role, "rebase"),
      ),
    )
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);

  // A stage whose agent has not finished successfully is not ready to be judged.
  if (lastRun && (lastRun.status === "queued" || lastRun.status === "starting" || lastRun.status === "running")) {
    return;
  }

  /**
   * Waiting on a run no agent will start. Nothing would evaluate again (runs
   * queue evaluations, the sweep revisits only gated cards), so the reason is
   * recorded.
   */
  const needsRun = criteria.some((criterion) => criterion.type === "run_succeeded");
  if (needsRun && !lastRun && !stage.defaultAgentProfileId) {
    await holdFeature(ctx, feature, stage.id, [
      {
        criterion: { type: "run_succeeded" },
        status: "failed",
        message: "No agent is assigned to this stage, so nothing can run",
      },
    ]);
    return;
  }

  /** Always false here: manual stages took the branch above. */
  const gateCtx: GateContext = { manuallyApproved: false };

  if (lastRun?.status === "succeeded" || lastRun?.status === "failed" || lastRun?.status === "cancelled") {
    gateCtx.lastRunStatus = lastRun.status;
  }

  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, feature.projectId));
  const github = await githubConnectionFor(ctx, project?.organizationId ?? null);
  if (github) {
    // The same list the merge-status and resolve-conflicts routes read; see
    // featurePullRequestTargets.
    const targets = await featurePullRequestTargets(ctx.db, feature);
    const refs = targets.flatMap((target) => {
      const parsed = parseRepoUrl(target.repoUrl);
      return parsed ? [{ owner: parsed.owner, repo: parsed.repo, prNumber: target.number }] : [];
    });

    if (refs.length > 0) {
      gateCtx.github = github;
      gateCtx.prs = refs;
    }
  }

  if (criteria.some((c) => c.type === "agent_judge")) {
    gateCtx.judge = (criterion) => judgeStageWork(ctx, feature, stage, criterion, project?.executor ?? "server");
  }

  // Set when the command's sandbox names a driver this process does not have.
  // That criterion is recorded failed: a throw here would leave the card
  // active with no check and nothing to schedule the gate again.
  let unconfiguredSandbox: string | null = null;
  if (criteria.some((c) => c.type === "command")) {
    const [sandbox] = await ctx.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.featureId, feature.id))
      .orderBy(desc(sandboxes.createdAt))
      .limit(1);
    if (sandbox && sandbox.status !== "destroyed") {
      // Match the agent's working directory so a command means the same in a
      // gate as in a run. An unconfigured provider fails the evaluation; the
      // command never runs on a different machine.
      try {
        const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
        const repoRows = await ctx.db.select().from(repositories).where(eq(repositories.projectId, feature.projectId));
        const workdir = repoRows.length === 1 ? `${sandbox.workdir}/${repoRows[0]!.name}` : sandbox.workdir;
        gateCtx.sandbox = {
          handle: {
            externalId: sandbox.externalId,
            provider: driver.provider,
            workdir,
          },
          exec: (handle, argv, opts) => driver.exec(handle, argv, opts),
        };
      } catch (err) {
        if (!(err instanceof SandboxDriverUnavailable)) throw err;
        unconfiguredSandbox = err.message;
      }
    }
  }

  const existingChecks = await ctx.db
    .select()
    .from(gateChecks)
    .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
  const existingSig = checkSignature(
    existingChecks.map((row) => ({
      status: row.status,
      message: (row.detail as { message?: string } | null)?.message ?? "",
    })),
  );

  const outcome = await evaluateGate(criteria, gateCtx);
  if (unconfiguredSandbox) {
    for (const item of outcome.outcomes) {
      if (item.criterion.type !== "command") continue;
      item.result = { status: "failed", detail: unconfiguredSandbox };
    }
    outcome.passed = outcome.outcomes.length > 0 && outcome.outcomes.every((item) => item.result.status === "passed");
  }

  const checkRows = outcome.outcomes.map((o) => ({
    featureId: feature.id,
    stageId: stage.id,
    criterion: o.criterion as unknown as Record<string, unknown>,
    status: o.result.status,
    detail: { message: o.result.detail, ...(o.result.data ?? {}) },
    lastEvaluatedAt: new Date(),
  }));

  if (!outcome.passed) {
    if (feature.status !== "gated") {
      const event: FeatureEvent = {
        featureId: feature.id,
        kind: "status_changed",
        fromStatus: feature.status,
        toStatus: "gated",
        trigger: "gate_auto",
        ...(lastRun ? { runId: lastRun.id } : {}),
        detail: {
          failedCriteria: outcome.outcomes.filter((o) => o.result.status !== "passed").map((o) => o.criterion.type),
        },
      };
      /**
       * Hold, reason rows and history commit together, and only if the card
       * is still in this status and stage.
       */
      const held = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .update(features)
          .set({ status: "gated", updatedAt: new Date() })
          .where(
            and(
              eq(features.id, feature.id),
              eq(features.status, feature.status),
              eq(features.currentStageId, stage.id),
            ),
          )
          .returning();
        if (!row) return false;
        await tx.delete(gateChecks).where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
        if (checkRows.length > 0) await tx.insert(gateChecks).values(checkRows);
        await insertFeatureEvent(tx, event);
        return true;
      });
      if (!held) return;
      await queueFeatureEventFollowUps(ctx, event);
      ctx.bus.emitBoardEvent({
        type: "feature_updated",
        projectId: feature.projectId,
        featureId: feature.id,
        status: "gated",
        currentStageId: stage.id,
      });
    } else {
      await ctx.db.delete(gateChecks).where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
      if (checkRows.length > 0) await ctx.db.insert(gateChecks).values(checkRows);
      const nextSig = checkSignature(
        outcome.outcomes.map((o) => ({ status: o.result.status, message: o.result.detail ?? "" })),
      );
      if (nextSig !== existingSig) {
        await queueSlackNotify(ctx, gatedReasonJob(feature.id, stage.id));
      }
    }
    return;
  }

  await ctx.db.delete(gateChecks).where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
  if (checkRows.length > 0) await ctx.db.insert(gateChecks).values(checkRows);

  // Pass the stage this decision was about, so concurrent evaluations cannot
  // each advance the card.
  await advanceFeature(ctx, feature.id, "gate_auto", undefined, stage.id);
}

export type FeatureEvent = {
  featureId: string;
  kind: "stage_moved" | "status_changed";
  fromStageId?: string | null;
  toStageId?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  trigger: "manual" | "manual_back" | "gate_auto" | "gate_auto_back" | "agent_run" | "linear_auto" | "system";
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
  await queueSlackNotify(ctx, {
    type: "feature_event",
    featureId: event.featureId,
    kind: event.kind,
    trigger: event.trigger,
    fromStageId: event.fromStageId ?? null,
    toStageId: event.toStageId ?? null,
    fromStatus: event.fromStatus ?? null,
    toStatus: event.toStatus ?? null,
  });
}

/** Plan limits count live cards, so only transitions into being live are asked. */
export async function activationRefusal(
  ctx: AppContext,
  feature: { organizationId: string | null },
): Promise<string | null> {
  if (!ctx.entitlements || !feature.organizationId) return null;
  const refusal = await ctx.entitlements.canActivateFeature(feature.organizationId);
  return refusal ? refusal.reason : null;
}

/** The one builder of the "feature completed" event, for both writers of "done". */
function captureFeatureCompleted(
  ctx: AppContext,
  feature: { id: string; projectId: string; organizationId: string | null },
  trigger: "manual" | "gate_auto" | "linear_auto",
  actorUserId?: string,
): void {
  ctx.analytics?.capture({
    event: "feature completed",
    userId: actorUserId ?? null,
    organizationId: feature.organizationId,
    properties: { feature_id: feature.id, project_id: feature.projectId, trigger },
  });
}

/**
 * Moves a feature to the next stage (or done) and queues that stage's run
 * when it has a default agent profile.
 */
export async function advanceFeature(
  ctx: AppContext,
  featureId: string,
  trigger: "manual" | "gate_auto" | "linear_auto",
  actorUserId?: string,
  /**
   * The stage the caller believes the card is on (null for the backlog). The
   * move happens only if it still is, so concurrent advances move it once.
   */
  expectedStageId?: string | null,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature) return null;
  if (expectedStageId !== undefined && feature.currentStageId !== expectedStageId) return null;

  const stageRows = await ctx.db
    .select()
    .from(stages)
    .where(eq(stages.pipelineId, feature.pipelineId))
    .orderBy(asc(stages.position));
  if (stageRows.length === 0) return null;

  const currentIndex = feature.currentStageId ? stageRows.findIndex((s) => s.id === feature.currentStageId) : -1;
  const nextStage = stageRows[currentIndex + 1];
  const branchName = feature.branchName ?? `feature/${slugify(feature.title)}-${feature.id.slice(0, 8)}`;

  // The stage guard is in the update, so check and move are atomic. Done is
  // excluded too: the done-update leaves currentStageId unchanged, so two
  // evaluations could both complete the card.
  const notDone = ne(features.status, "done");
  const guard =
    expectedStageId === undefined
      ? and(eq(features.id, feature.id), notDone)
      : expectedStageId === null
        ? and(eq(features.id, feature.id), isNull(features.currentStageId), notDone)
        : and(eq(features.id, feature.id), eq(features.currentStageId, expectedStageId), notDone);

  const events: FeatureEvent[] = [
    {
      featureId: feature.id,
      kind: "stage_moved",
      fromStageId: feature.currentStageId,
      toStageId: nextStage ? nextStage.id : null,
      trigger,
      actorUserId: actorUserId ?? null,
    },
  ];
  if (!nextStage) {
    events.push({
      featureId: feature.id,
      kind: "status_changed",
      fromStatus: feature.status,
      toStatus: "done",
      trigger,
      actorUserId: actorUserId ?? null,
    });
  }

  // The move and its history commit together.
  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(features)
      .set(
        nextStage
          ? { status: "active", currentStageId: nextStage.id, branchName, updatedAt: new Date() }
          : { status: "done", updatedAt: new Date() },
      )
      .where(guard)
      .returning();
    if (!row) return null;
    for (const event of events) await insertFeatureEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  for (const event of events) await queueFeatureEventFollowUps(ctx, event);
  // Spend is per visit, not per run: the dashboard sums these.
  if (feature.currentStageId) {
    await captureStageSpend(ctx, {
      feature,
      stageId: feature.currentStageId,
      trigger,
      actorUserId: actorUserId ?? null,
      toStageId: nextStage ? nextStage.id : null,
    });
  }
  if (!nextStage) {
    // The card is over, so its machine goes: it costs money for as long as it
    // exists.
    await queueSandboxReap(ctx, feature.id);
    captureFeatureCompleted(ctx, feature, trigger, actorUserId);
  }

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    ...(updated?.status ? { status: updated.status } : {}),
    currentStageId: updated?.currentStageId ?? null,
  });

  /** A stage with no agent is judged now: no run will come to queue an evaluation. */
  if (nextStage && !nextStage.defaultAgentProfileId) {
    await ctx.boss.send("gate.evaluate", { featureId: feature.id });
  }

  // Hand off to the next stage's agent. If a run is still working this card,
  // nothing starts: that run's finish queues the evaluation.
  if (nextStage) await startAssignedStageAgent(ctx, feature, nextStage);

  return { status: updated?.status ?? "unknown", currentStageId: updated?.currentStageId ?? null };
}

/**
 * Puts a card in any stage of its pipeline or the backlog (a drag). Forward
 * acts as advance: the stage's agent starts or its gate is asked. Backward
 * acts as send-back: checks are discarded, the previous agent is stopped,
 * nothing starts. Returns null when the card moved meanwhile.
 */
export async function moveFeatureTo(
  ctx: AppContext,
  featureId: string,
  targetStageId: string | null,
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature) return null;
  if (feature.currentStageId === targetStageId) {
    return { status: feature.status, currentStageId: feature.currentStageId };
  }

  const stageRows = await ctx.db
    .select()
    .from(stages)
    .where(eq(stages.pipelineId, feature.pipelineId))
    .orderBy(asc(stages.position));
  const target = targetStageId ? stageRows.find((s) => s.id === targetStageId) : null;
  if (targetStageId && !target) return null;

  const fromIndex = feature.currentStageId ? stageRows.findIndex((s) => s.id === feature.currentStageId) : -1;
  const toIndex = target ? stageRows.findIndex((s) => s.id === target.id) : -1;
  const forward = toIndex > fromIndex;
  const branchName = feature.branchName ?? `feature/${slugify(feature.title)}-${feature.id.slice(0, 8)}`;

  const guard = feature.currentStageId
    ? and(eq(features.id, feature.id), eq(features.currentStageId, feature.currentStageId))
    : and(eq(features.id, feature.id), isNull(features.currentStageId));
  const event: FeatureEvent = {
    featureId: feature.id,
    kind: "stage_moved",
    fromStageId: feature.currentStageId,
    toStageId: targetStageId,
    trigger: forward ? "manual" : "manual_back",
    actorUserId: actorUserId ?? null,
  };

  // The move, the verdicts it invalidates and its history commit together.
  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(features)
      .set({ status: "active", currentStageId: targetStageId, branchName, updatedAt: new Date() })
      .where(guard)
      .returning();
    if (!row) return null;

    // The stage being left keeps no verdicts, or an old approval would let
    // the card pass the next evaluation.
    if (feature.currentStageId) {
      await tx
        .delete(gateChecks)
        .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, feature.currentStageId)));
    }
    await insertFeatureEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  await queueFeatureEventFollowUps(ctx, event);
  // Forward is a completion. Backward is a redo and must not recount spend.
  if (forward && feature.currentStageId) {
    await captureStageSpend(ctx, {
      feature,
      stageId: feature.currentStageId,
      trigger: "manual",
      actorUserId: actorUserId ?? null,
      toStageId: targetStageId,
    });
  }

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: "active",
    currentStageId: targetStageId,
  });

  if (target) {
    if (!forward) await stopRunsOutsideStage(ctx, feature, target.id);
    if (forward && !target.defaultAgentProfileId) {
      await ctx.boss.send("gate.evaluate", { featureId: feature.id });
    } else if (forward) {
      // Forward starts the stage's agent, as advance does. Backward stops the
      // previous agent and waits: auto-starting would bounce an automatic
      // destination straight forward again.
      await startAssignedStageAgent(ctx, feature, target);
    }
  } else if (!forward) {
    await stopRunsOutsideStage(ctx, feature, null);
  }

  return { status: "active", currentStageId: targetStageId };
}

/**
 * Marks a card done from wherever it is (a drop on the Done lane), as the end
 * of the pipeline does: the stage is kept for reopening and the sandbox is
 * reaped. No gate is consulted. Returns null when the card moved meanwhile.
 */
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
  if (feature.currentStageId) {
    await captureStageSpend(ctx, {
      feature,
      stageId: feature.currentStageId,
      trigger: "manual",
      actorUserId: actorUserId ?? null,
      toStageId: null,
    });
  }
  await queueSandboxReap(ctx, feature.id);
  captureFeatureCompleted(ctx, feature, "manual", actorUserId);

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: "done",
    currentStageId: feature.currentStageId,
  });

  return { status: "done", currentStageId: feature.currentStageId };
}

/**
 * Reopens a finished card into the stage it finished in. Nothing starts and
 * no gate runs, or an automatic stage would read the old successful run and
 * finish it again. Old check rows are discarded.
 */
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

    /** A card finished from the backlog has no stage, and reopens into the backlog. */
    if (feature.currentStageId) {
      await tx
        .delete(gateChecks)
        .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, feature.currentStageId)));
    }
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

/**
 * Sends a card to the previous stage, or the backlog. The left stage's checks
 * are discarded and other stages' agents stopped. Only a gate's send-back
 * starts the previous stage's agent.
 */
export async function moveFeatureBack(
  ctx: AppContext,
  featureId: string,
  trigger: "manual" | "gate_auto",
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  if (!feature?.currentStageId) return null;

  const stageRows = await ctx.db
    .select()
    .from(stages)
    .where(eq(stages.pipelineId, feature.pipelineId))
    .orderBy(asc(stages.position));
  const currentIndex = stageRows.findIndex((s) => s.id === feature.currentStageId);
  if (currentIndex < 0) return null;
  const previousStage = currentIndex > 0 ? stageRows[currentIndex - 1] : null;

  const event: FeatureEvent = {
    featureId: feature.id,
    kind: "stage_moved",
    fromStageId: feature.currentStageId,
    toStageId: previousStage ? previousStage.id : null,
    trigger: trigger === "manual" ? "manual_back" : "gate_auto_back",
    actorUserId: actorUserId ?? null,
  };
  const leftStageId = feature.currentStageId;

  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(features)
      .set({
        status: "active",
        currentStageId: previousStage ? previousStage.id : null,
        updatedAt: new Date(),
      })
      .where(and(eq(features.id, feature.id), eq(features.currentStageId, leftStageId)))
      .returning();
    if (!row) return null;

    await tx
      .delete(gateChecks)
      .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, leftStageId)));
    await insertFeatureEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  await queueFeatureEventFollowUps(ctx, event);

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: updated.status,
    currentStageId: updated.currentStageId,
  });

  if (previousStage) {
    await stopRunsOutsideStage(ctx, feature, previousStage.id);
    if (trigger === "gate_auto") await startAssignedStageAgent(ctx, feature, previousStage);
  } else {
    await stopRunsOutsideStage(ctx, feature, null);
  }

  return { status: updated.status, currentStageId: updated.currentStageId };
}

export async function recordManualApproval(ctx: AppContext, featureId: string, stageId: string): Promise<void> {
  await ctx.db.insert(gateChecks).values({
    featureId,
    stageId,
    criterion: { type: "manual" },
    status: "passed",
    detail: { message: "Approved" },
    lastEvaluatedAt: new Date(),
  });
}

/** Records a person's rejection as a failed check, so clients see the reason. */
export async function recordRejection(
  ctx: AppContext,
  featureId: string,
  stageId: string,
  reason?: string,
): Promise<void> {
  await ctx.db.delete(gateChecks).where(and(eq(gateChecks.featureId, featureId), eq(gateChecks.stageId, stageId)));
  await ctx.db.insert(gateChecks).values({
    featureId,
    stageId,
    criterion: { type: "manual" },
    status: "failed",
    detail: { message: reason && reason.length > 0 ? `Rejected: ${reason}` : "Rejected" },
    lastEvaluatedAt: new Date(),
  });
}


/** Marks a manual stage's card as waiting for a person, once nothing is running. */
async function markWaitingForApproval(ctx: AppContext, feature: Feature, stage: Stage): Promise<void> {
  const [lastRun] = await ctx.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, feature.id), eq(agentRuns.stageId, stage.id)))
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);

  const running = lastRun && (lastRun.status === "queued" || lastRun.status === "starting" || lastRun.status === "running");
  if (running) return;
  // Nothing has run here yet and an agent is coming: let it work before
  // asking anyone to judge.
  if (!lastRun && stage.defaultAgentProfileId) return;

  /** Two rows: the agent's work is finished, and a person has not decided. */
  const rows: HoldRow[] = [];
  if (lastRun) {
    rows.push({
      criterion: { type: "run_succeeded" },
      status: lastRun.status === "succeeded" ? "passed" : "failed",
      // The failure reason is shown in the gate panel, where people look
      // first.
      message:
        lastRun.status === "succeeded"
          ? "The agent completed"
          : lastRun.status === "cancelled"
            ? "The agent was stopped"
            : lastRun.error
              ? `The agent failed: ${lastRun.error.slice(0, 160)}`
              : "The agent failed",
    });
  }
  rows.push({ criterion: { type: "manual" }, status: "pending", message: "Waiting for your approval" });

  await holdFeature(ctx, feature, stage.id, rows);
}

/**
 * Holds a card: marks it gated and records the reason as check rows.
 * Idempotent, so the five minute sweep writes nothing new.
 */
interface HoldRow {
  criterion: { type: string };
  status: "pending" | "passed" | "failed";
  message: string;
}

function checkSignature(rows: { status: string; message: string }[]): string {
  return rows.map((row) => `${row.status}:${row.message}`).join("|");
}

async function holdFeature(ctx: AppContext, feature: Feature, stageId: string, rows: HoldRow[]): Promise<void> {
  const existing = await ctx.db
    .select()
    .from(gateChecks)
    .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stageId)));
  const already =
    feature.status === "gated" &&
    checkSignature(
      existing.map((r) => ({ status: r.status, message: (r.detail as { message?: string } | null)?.message ?? "" })),
    ) === checkSignature(rows);
  if (already) return;

  const firstHold = feature.status !== "gated";
  const event: FeatureEvent | null = firstHold
    ? {
        featureId: feature.id,
        kind: "status_changed",
        fromStatus: feature.status,
        toStatus: "gated",
        trigger: "gate_auto",
        detail: { message: rows[rows.length - 1]?.message ?? "" },
      }
    : null;

  /** Hold, reason rows and history commit together: Slack reads the check rows. */
  const held = await ctx.db.transaction(async (tx) => {
    if (firstHold) {
      /**
       * Guarded on the status this evaluation started from, so a card
       * finished or moved meanwhile is not pulled back to gated.
       */
      const [row] = await tx
        .update(features)
        .set({ status: "gated", updatedAt: new Date() })
        .where(and(eq(features.id, feature.id), eq(features.status, feature.status)))
        .returning();
      if (!row) return false;
    }

    await tx.delete(gateChecks).where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stageId)));
    await tx.insert(gateChecks).values(
      rows.map((row) => ({
        featureId: feature.id,
        stageId,
        criterion: row.criterion as unknown as Record<string, unknown>,
        status: row.status,
        detail: { message: row.message },
        lastEvaluatedAt: new Date(),
      })),
    );
    if (event) await insertFeatureEvent(tx, event);
    return true;
  });
  if (!held) return;

  if (event) {
    await queueFeatureEventFollowUps(ctx, event);
  } else {
    // Already waiting, but the reason changed. History was written at the
    // first gating; Slack still needs the new sentence.
    await queueSlackNotify(ctx, gatedReasonJob(feature.id, stageId));
  }

  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: "gated",
    currentStageId: stageId,
  });
}

/**
 * Opens every judge prompt, and identifies judge runs: a profile can be both
 * worker and judge.
 */
const JUDGE_PROMPT_PREFIX = "You are the completion judge";
export { JUDGE_PROMPT_PREFIX };

function buildJudgePrompt(
  stage: Stage,
  profile: { name: string; skill: string | null },
): string {
  const parts = [
    `${JUDGE_PROMPT_PREFIX} for the stage "${stage.name}". Another agent has done the work; your job is to decide whether it is complete, not to finish it.`,
    stage.description ? `What this stage is for: ${stage.description}` : "",
    "Inspect the repository and judge the work against the stage's purpose. Do not change files, do not commit, do not push.",
    profile.skill ? `Your operating instructions:\n${profile.skill}` : "",
    "End your reply with a line reading exactly VERDICT: COMPLETE or VERDICT: INCOMPLETE, followed by one short sentence saying why.",
  ];
  return parts.filter(Boolean).join("\n\n");
}

async function readVerdict(
  ctx: AppContext,
  runId: string,
): Promise<{ verdict: "complete" | "incomplete"; reason: string } | null> {
  const rows = await ctx.db.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.seq));
  let found: { verdict: "complete" | "incomplete"; reason: string } | null = null;
  for (const row of rows) {
    const payload = row.payload as { type?: string; role?: string; text?: string } | null;
    if (payload?.type !== "message" || payload.role !== "assistant" || !payload.text) continue;
    const match = payload.text.match(/VERDICT:\s*(COMPLETE|INCOMPLETE)\b[.,:]?\s*([^\n]*)/i);
    if (match) {
      found = {
        verdict: match[1]!.toLowerCase() as "complete" | "incomplete",
        reason: (match[2] ?? "").trim(),
      };
    }
  }
  return found;
}

/**
 * The agent_judge criterion: a second agent rules on the work in a normal run
 * on the stage. A verdict older than the newest work run is stale. An errored
 * judge run is a failed criterion and is not retried: the five minute sweep
 * would respawn it in a paid loop.
 */
async function judgeStageWork(
  ctx: AppContext,
  feature: Feature,
  stage: Stage,
  criterion: Extract<GateCriterion, { type: "agent_judge" }>,
  executor: string,
): Promise<GateResult> {
  const runs = await ctx.db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, feature.id), eq(agentRuns.stageId, stage.id)))
    .orderBy(desc(agentRuns.queuedAt));
  const isJudgeRun = (run: (typeof runs)[number]) =>
    run.agentProfileId === criterion.agentProfileId && run.role === "judge";
  const latestJudge = runs.find(isJudgeRun);
  // A rebase run is maintenance, not stage work: counting it would make a
  // verdict look stale and spawn a paid judge run over unchanged work.
  const latestWork = runs.find((run) => !isJudgeRun(run) && run.role !== "rebase");

  // The stage's own agent has not run yet and is coming: let it work first.
  if (!latestWork && stage.defaultAgentProfileId) {
    return { status: "pending", detail: "Waiting for the agent to run before judging" };
  }

  const fresh = latestJudge && (!latestWork || latestJudge.queuedAt > latestWork.queuedAt);
  if (fresh) {
    if ((ACTIVE_RUN_STATUSES as readonly string[]).includes(latestJudge.status)) {
      return { status: "pending", detail: "The judge agent is reviewing the work" };
    }
    if (latestJudge.status !== "succeeded") {
      return {
        status: "failed",
        detail:
          latestJudge.status === "cancelled"
            ? "The judge run was stopped. Run the stage's agent again for a fresh judgment."
            : "The judge run failed. Fix its error in the run log, then run the stage's agent again.",
      };
    }
    const ruling = await readVerdict(ctx, latestJudge.id);
    if (!ruling) {
      return {
        status: "failed",
        detail: "The judge finished without a verdict. Its reply must end with VERDICT: COMPLETE or VERDICT: INCOMPLETE.",
      };
    }
    if (ruling.verdict === "complete") {
      return {
        status: "passed",
        detail: ruling.reason ? `The judge ruled the work complete: ${ruling.reason}` : "The judge ruled the work complete",
      };
    }
    return {
      status: "failed",
      detail: ruling.reason ? `The judge ruled the work incomplete: ${ruling.reason}` : "The judge ruled the work incomplete",
    };
  }

  const [judgeProfile] = await ctx.db
    .select()
    .from(agentProfiles)
    .where(eq(agentProfiles.id, criterion.agentProfileId));
  if (!judgeProfile || judgeProfile.organizationId !== feature.organizationId) {
    return { status: "failed", detail: "The judge agent no longer exists. Pick another in the stage settings." };
  }

  if (!(await projectHasRepositories(ctx.db, feature.projectId))) {
    return { status: "pending", detail: NO_REPOSITORIES };
  }

  const run = await startRunIfIdle(ctx.db, {
    type: "pipeline" as const,
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: judgeProfile.id,
    prompt: buildJudgePrompt(stage, judgeProfile),
    role: "judge",
    executor: executor === "runner" ? "runner" : "server",
  }, ctx.entitlements, ctx.analytics);
  if (run === "busy") {
    return { status: "pending", detail: "Waiting for the current run to finish before judging" };
  }
  // The card was deleted while this criterion was being evaluated.
  if (run === "gone") return { status: "pending", detail: "This card is gone" };
  // Pending, not failed: the work is fine and the judge has not looked at it.
  if ("outOfCompute" in run) return { status: "pending", detail: run.outOfCompute };
  if (executor !== "runner") await enqueueRun(ctx, run.id);
  return { status: "pending", detail: `${judgeProfile.name} is reviewing the work` };
}

function parseCriteria(raw: unknown): GateCriterion[] {
  const parsed = gateCriteria.safeParse(raw);
  return parsed.success ? parsed.data : [];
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
