import { zValidator } from "@hono/zod-validator";
import { and, asc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { agentEvent, forgetsBetweenRuns, trustedCostUsd, withTrustedCost } from "@bento/core";
import { agentProfiles, agentRuns, features, projects, repositories, runEvents, stages } from "@bento/db";
import { canAccessProject, visibleProjectFilter } from "../access.js";
import type { AppContext } from "../context.js";
import { tenantDb as db } from "../middleware/tenant.js";
import { buildSessionPrompt, buildStagePrompt } from "../orchestrator/prompt.js";
import { isSessionCard } from "../orchestrator/session-card.js";
import { compactedConversation } from "../orchestrator/conversation-history.js";
import { customProviderRunEnv } from "../orchestrator/custom-provider.js";
import { isBetaRun } from "../feature-flags.js";
import { appendRunEvent, isUniqueViolation } from "../orchestrator/transcript.js";
import { captureRunFinished, deliverQueuedMessage, runnerReportedError } from "../orchestrator/run-executor.js";
import { runOutputPreview } from "../orchestrator/run-executor.js";
import { queueRunFinishedSlack } from "../orchestrator/slack-notify.js";
import { ACTIVE_RUN_STATUSES } from "../orchestrator/start-run.js";
import { reportSandboxReady, sandboxOrigin } from "../orchestrator/sandbox-metrics.js";
import { asPipelineRun, isPipelineRun } from "../orchestrator/pipeline-run.js";
import { branchForRun, cardBranch } from "../orchestrator/branch-rotation.js";
import { githubConnectionFor } from "../github.js";

const claimInput = z.object({
  /** Identifies the machine claiming work, for display and debugging. */
  runnerId: z.string().min(1).max(128),
});

const eventsInput = z.object({
  /** Must match the runner that claimed the run. */
  runnerId: z.string().min(1).max(128),
  events: z.array(agentEvent).max(500),
  /**
   * The runner's sandbox, sent with its first batch so the wait can be
   * counted. An older runner sends nothing, and `provision_ms` is then left
   * out.
   */
  sandbox: z
    .object({
      provider: z.string().min(1).max(32),
      createdSandbox: z.boolean().optional(),
      provisionMs: z.number().nonnegative().optional(),
    })
    .optional(),
});

const completeInput = z.object({
  runnerId: z.string().min(1).max(128),
  ok: z.boolean(),
  sessionId: z.string().optional(),
  costUsd: z.number().optional(),
  numTurns: z.number().int().optional(),
  exitCode: z.number().int().optional(),
  error: z.string().optional(),
});

/**
 * Endpoints for a machine that runs agents locally while the server holds the
 * board. Its checkouts and built-in provider credentials never reach the
 * server; organization custom provider keys travel with the claimed run.
 */
/**
 * Authorizes a report, which can write transcripts and advance a card: the
 * caller must see the project, and be the runner that claimed this
 * runner-executed run. Anything else is not found.
 */
async function authorizeReport(
  ctx: AppContext,
  c: Context,
  runId: string,
  runnerId: string,
) {
  const [run] = await db(c, ctx).select().from(agentRuns).where(eq(agentRuns.id, runId));
  // Runners execute pipeline runs only. A swarm run is not found.
  if (!run || !isPipelineRun(run)) return { error: "not found" as const, status: 404 as const };

  const [feature] = await db(c, ctx).select().from(features).where(eq(features.id, run.featureId));
  if (!feature) return { error: "not found" as const, status: 404 as const };
  if (!(await canAccessProject(ctx, c, feature.projectId))) {
    return { error: "not found" as const, status: 404 as const };
  }
  if (run.executor !== "runner") {
    return { error: "this run is executed by the server" as const, status: 409 as const };
  }
  if (run.claimedBy !== runnerId) {
    return { error: "this run was claimed by a different machine" as const, status: 409 as const };
  }
  return { run, feature };
}

export function runnerRoutes(ctx: AppContext) {
  return new Hono()
    /** Claims the oldest queued runner run the caller may see, with all it needs. */
    .post("/claim", zValidator("json", claimInput), async (c) => {
      const { runnerId } = c.req.valid("json");

      const visible = await db(c, ctx).select({ id: projects.id }).from(projects).where(await visibleProjectFilter(ctx, c));
      const projectIds = visible.map((p) => p.id);
      if (projectIds.length === 0) return c.json({ run: null });

      const candidates = await db(c, ctx)
        .select({ run: agentRuns, feature: features })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(
          and(
            eq(agentRuns.status, "queued"),
            eq(agentRuns.type, "pipeline"),
            eq(agentRuns.executor, "runner"),
            isNull(agentRuns.claimedBy),
            inArray(features.projectId, projectIds),
          ),
        )
        .orderBy(asc(agentRuns.queuedAt))
        .limit(1);

      const found = candidates[0];
      if (!found) return c.json({ run: null });
      // The query asked for pipeline runs. This narrows the type.
      const candidate = { ...found, run: asPipelineRun(found.run) };

      // The conditional update is the lock: a second runner racing for the
      // row updates zero rows and polls again.
      const claimed = await db(c, ctx)
        .update(agentRuns)
        // Stamped by the database's clock: the first report measures the
        // sandbox wait against queued_at and now(), and a host stamp would
        // add clock skew.
        .set({ status: "starting", claimedBy: runnerId, claimedAt: sql`now()`, startedAt: sql`now()` })
        .where(and(eq(agentRuns.id, candidate.run.id), isNull(agentRuns.claimedBy)))
        .returning();
      if (claimed.length === 0) return c.json({ run: null });

      const [profile] = await db(c, ctx)
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.id, candidate.run.agentProfileId));
      const [stage] = await db(c, ctx).select().from(stages).where(eq(stages.id, candidate.run.stageId));
      const allStages = await db(c, ctx)
        .select()
        .from(stages)
        .where(eq(stages.pipelineId, candidate.feature.pipelineId))
        .orderBy(asc(stages.position));
      const repoRows = await db(c, ctx)
        .select()
        .from(repositories)
        .where(eq(repositories.projectId, candidate.feature.projectId))
        .orderBy(asc(repositories.position));

      if (!profile || !stage) return c.json({ error: "run has dangling references" }, 500);
      const customProvider = await customProviderRunEnv(ctx, candidate.feature.organizationId, profile.cli, profile.model);
      const [providerProject] = customProvider
        ? await db(c, ctx).select({ ownerId: projects.ownerId }).from(projects).where(eq(projects.id, candidate.feature.projectId))
        : [];
      const customProviderAllowed = !customProvider || (providerProject && await isBetaRun(ctx, {
        actingUserId: candidate.run.startedBy,
        projectOwnerId: providerProject.ownerId,
        organizationId: candidate.feature.organizationId,
      }));

      ctx.bus.emitBoardEvent({
        type: "run_updated",
        projectId: candidate.feature.projectId,
        featureId: candidate.feature.id,
        runId: candidate.run.id,
        status: "starting",
      });

      /**
       * As in the server executor, a card whose pull request merged continues
       * on a new branch off the base. Decided here so both executors agree.
       */
      const { branch, replaced } =
        candidate.run.role === "stage"
          ? await branchForRun(
              db(c, ctx),
              await githubConnectionFor(ctx, candidate.feature.organizationId, db(c, ctx)),
              { featureId: candidate.feature.id, branch: cardBranch(candidate.feature) },
            )
          : { branch: cardBranch(candidate.feature), replaced: [] };
      /** Said here: the runner does not know why its branch changed. */
      if (replaced.length > 0) {
        const numbers = replaced.map((pr) => `#${pr.number}`);
        const landed =
          numbers.length === 1
            ? `Pull request ${numbers[0]} merged`
            : `Pull requests ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)} merged`;
        await appendRunEvent(ctx, candidate.run.id, {
          type: "message",
          role: "system",
          text: `${landed}, so this card continues on a new branch, ${branch}, started from the base branch. The next publish opens a new pull request.`,
        });
      }

      const resume = Boolean(candidate.run.cliSessionId) && !forgetsBetweenRuns(profile.cli);
      /**
       * Only a stage run takes the stage prompt: a judge or rebase run
       * carries its own. Resolved here from the run row, because an older
       * runner does not read `role` (renamed from `kind`).
       */
      const takesStagePrompt = candidate.run.role === "stage";
      // Same gate: judge and rebase prompts take no compacted history either.
      const compacted =
        candidate.run.prompt && takesStagePrompt && !resume
          ? await compactedConversation(db(c, ctx), candidate.feature.id, candidate.run.id)
          : "";

      return c.json({
        run: {
          id: candidate.run.id,
          featureId: candidate.feature.id,
          stageId: stage.id,
          prompt: candidate.run.prompt,
          resumeSessionId: candidate.run.cliSessionId,
          role: candidate.run.role,
        },
        feature: {
          id: candidate.feature.id,
          title: candidate.feature.title,
          branchName: branch,
          /**
           * True for a branch just started, which the runner cuts from the
           * base branch.
           */
          startFromBase: replaced.length > 0,
        },
        agent: { cli: profile.cli, model: profile.model, extraArgs: profile.extraArgs },
        customProvider: customProviderAllowed ? (customProvider ?? undefined) : { env: {}, missingKey: false, disabled: true },
        repositories: repoRows.map((r) => ({
          name: r.name,
          localPath: r.localPath,
          defaultBranch: r.defaultBranch,
        })),
        /** For a run with no explicit prompt. Empty unless takesStagePrompt. */
        stagePrompt: !takesStagePrompt
          ? ""
          : isSessionCard(candidate.feature)
            ? buildSessionPrompt([], { name: profile.name, skill: profile.skill })
            : buildStagePrompt(candidate.feature, stage, allStages, [], { name: profile.name, skill: profile.skill }),
        /** Prior turns, compacted, for a follow-up that cannot resume a CLI session. */
        compactedConversation: compacted,
      });
    })

    .post("/runs/:id/events", zValidator("json", eventsInput), async (c) => {
      const runId = c.req.param("id");
      const authorized = await authorizeReport(ctx, c, runId, c.req.valid("json").runnerId);
      if ("error" in authorized) return c.json({ error: authorized.error }, authorized.status);
      const { run } = authorized;
      // A cost Claude Code reports for an Ollama run is made up and never
      // reaches the transcript. See withTrustedCost.
      const [profile] = await db(c, ctx)
        .select({ cli: agentProfiles.cli, model: agentProfiles.model })
        .from(agentProfiles)
        .where(eq(agentProfiles.id, run.agentProfileId));
      // Resolved once per report batch, for the board's output line.
      const [owner] = await db(c, ctx)
        .select({ featureId: features.id, projectId: features.projectId })
        .from(features)
        .where(eq(features.id, run.featureId));

      if (run.status === "starting") {
        /**
         * The runner's first batch is where the sandbox wait is reported,
         * from the database's own stamps. The provider is what the runner
         * said, recorded on the run. An older runner says nothing, and no
         * provider is guessed.
         */
        const sandbox = c.req.valid("json").sandbox;
        const [timing] = await db(c, ctx)
          .update(agentRuns)
          .set({
            status: "running",
            agentStartedAt: sql`now()`,
            ...(sandbox ? { sandboxProvider: sandbox.provider } : {}),
          })
          .where(eq(agentRuns.id, runId))
          .returning({
            queueWaitMs: sql<number>`(extract(epoch from (${agentRuns.startedAt} - ${agentRuns.queuedAt})) * 1000)::float8`,
            sinceClaimMs: sql<number>`(extract(epoch from (now() - ${agentRuns.startedAt})) * 1000)::float8`,
          });
        if (timing && owner) {
          reportSandboxReady(ctx.analytics, {
            run: { id: runId, role: run.role, type: run.type },
            provider: sandbox?.provider ?? "runner",
            origin: sandboxOrigin({ createdSandbox: sandbox?.createdSandbox }),
            queueWaitMs: timing.queueWaitMs,
            sinceClaimMs: timing.sinceClaimMs,
            ...(sandbox?.provisionMs !== undefined ? { provisionMs: sandbox.provisionMs } : {}),
            projectId: owner.projectId,
            organizationId: run.organizationId,
            userId: run.startedBy,
            owner: { featureId: run.featureId },
            stageId: run.stageId,
          });
        }
      }

      /**
       * One transaction around the counter read and the inserts, retried
       * whole on a (runId, seq) collision: concurrent batches and the
       * server's own writes can compute the same max(seq).
       */
      const events = c.req
        .valid("json")
        .events.map((event) => withTrustedCost(profile?.cli ?? "", profile?.model ?? "", event));
      const writeBatch = () =>
        db(c, ctx).transaction(async (tx) => {
          // max() in SQL: loading every row grew with transcript length.
          const [highest] = await tx
            .select({ seq: max(runEvents.seq) })
            .from(runEvents)
            .where(eq(runEvents.runId, runId));
          let next = highest?.seq ?? 0;
          for (const event of events) {
            next += 1;
            await tx.insert(runEvents).values({ runId, seq: next, type: event.type, payload: event });
            /**
             * The session id is stored as soon as the CLI announces it, so a
             * runner that dies mid-run does not take the conversation's only
             * key with it.
             */
            const announced = (event as { type?: string; sessionId?: string }).sessionId;
            if (event.type === "init" && typeof announced === "string" && announced) {
              await tx.update(agentRuns).set({ cliSessionId: announced }).where(eq(agentRuns.id, runId));
            }
          }
          return next;
        });
      let seq: number;
      for (let attempt = 0; ; attempt++) {
        try {
          seq = await writeBatch();
          break;
        } catch (err) {
          if (!isUniqueViolation(err) || attempt >= 5) throw err;
        }
      }

      let emitted = seq - events.length;
      for (const event of events) {
        emitted += 1;
        ctx.bus.emitRunEvent({ runId, seq: emitted, event });
        // Runner-executed agents reach the board the same way.
        const spoken = runOutputPreview(event as { type: string; role?: string; text?: string });
        if (spoken && owner) {
          ctx.bus.emitBoardEvent({
            type: "run_output",
            projectId: owner.projectId,
            featureId: owner.featureId,
            runId,
            text: spoken,
          });
        }
      }
      return c.json({ ok: true, seq });
    })

    /** Reports a runner-executed run as finished, and re-checks the gate. */
    .post("/runs/:id/complete", zValidator("json", completeInput), async (c) => {
      const runId = c.req.param("id");
      const body = c.req.valid("json");
      const authorized = await authorizeReport(ctx, c, runId, body.runnerId);
      if ("error" in authorized) return c.json({ error: authorized.error }, authorized.status);
      const { feature, run } = authorized;
      const [profile] = await db(c, ctx)
        .select({ cli: agentProfiles.cli, model: agentProfiles.model })
        .from(agentProfiles)
        .where(eq(agentProfiles.id, run.agentProfileId));

      /**
       * Compare-and-set, as every terminal writer: a retried report or one
       * after a cancel must not overwrite the status or count twice. The
       * loser is told ok.
       */
      const [closed] = await db(c, ctx)
        .update(agentRuns)
        .set({
          status: body.ok ? "succeeded" : "failed",
          endedAt: new Date(),
          exitCode: body.exitCode ?? null,
          // Only when the runner said: a report without a session id must not
          // erase one already recorded.
          ...(body.sessionId !== undefined ? { cliSessionId: body.sessionId } : {}),
          costUsd: trustedCostUsd(profile?.cli ?? "", profile?.model ?? "", body.costUsd)?.toString() ?? null,
          numTurns: body.numTurns ?? null,
          error: body.ok ? (body.error ?? null) : runnerReportedError(profile?.cli, body.error, profile?.model),
        })
        .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .returning({ id: agentRuns.id });
      if (!closed) return c.json({ ok: true });
      await deliverQueuedMessage(ctx, runId);
      await queueRunFinishedSlack(ctx, runId);

      // Runner runs end here, not in finishRun, so the same event is emitted.
      // Only the capture: onRunFinished meters the deployment's compute, not
      // the runner's.
      await captureRunFinished(ctx, runId, body.ok ? "succeeded" : "failed");

      {
        ctx.bus.emitRunDone(runId, body.ok ? "succeeded" : "failed");
        ctx.bus.emitBoardEvent({
          type: "run_updated",
          projectId: feature.projectId,
          featureId: feature.id,
          runId,
          status: body.ok ? "succeeded" : "failed",
        });
        await ctx.boss.send("gate.evaluate", { featureId: feature.id });
      }
      return c.json({ ok: true });
    });
}
