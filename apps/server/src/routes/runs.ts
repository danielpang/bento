import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import { moveRefusal } from "../handoff/lock.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AgentCli, AgentDelta, TurnState } from "@bento/core";
import { agentProfiles, agentRuns, features, projects, runEvents, runQuestions, sandboxes, stages } from "@bento/db";
import type { AppContext } from "../context.js";
import { recordedRunEvent } from "../events.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { markCancelled } from "../orchestrator/run-executor.js";
import { nudgeRun, requestRunAbort, requestRunInterrupt } from "../orchestrator/run-ownership.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";
import { answersFor, openQuestions, storeAnswer } from "../orchestrator/questions.js";
import { getAdapter } from "@bento/agents";
import { modalNetworkForProject } from "../orchestrator/sandbox-network.js";
import { markSandboxAwake } from "../orchestrator/hibernate-sandbox.js";
import { CARD_BUSY, NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { enqueueRun } from "../orchestrator/queue.js";
import type { SandboxDriver } from "@bento/sandbox";
import { driverForSandbox, SandboxDriverUnavailable } from "../orchestrator/sandbox-driver.js";
import { canAccessProject, getAccessibleFeature, getAccessibleRun, getAccessibleRunOutput } from "../access.js";
import { requireSwarms } from "../orchestrator/swarm/gate.js";
import { runsForCaller } from "../feature-flags.js";

const createRun = z.object({
  featureId: z.string().uuid(),
  agentProfileId: z.string().uuid(),
  /** Defaults to the feature's current stage. */
  stageId: z.string().uuid().optional(),
  prompt: z.string().optional(),
  resumeSessionId: z.string().optional(),
});

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export function runRoutes(ctx: AppContext) {
  return new Hono()
    .post("/", zValidator("json", createRun), async (c) => {
      const body = c.req.valid("json");
      const feature = await getAccessibleFeature(ctx, c, body.featureId);
      if (!feature) return c.json({ error: "feature not found" }, 404);
      const moved = moveRefusal(feature);
      if (moved) return c.json(moved, 409);
      const stageId = body.stageId ?? feature.currentStageId;
      if (!stageId) return c.json({ error: "feature has no current stage; advance it first" }, 400);
      // A done card keeps the stage it finished in, so the stage check alone
      // is not enough.
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (!(await projectHasRepositories(db(c, ctx), feature.projectId))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }
      const [[stage], [profile]] = await Promise.all([
        db(c, ctx).select().from(stages).where(eq(stages.id, stageId)).limit(1),
        db(c, ctx).select().from(agentProfiles).where(eq(agentProfiles.id, body.agentProfileId)).limit(1),
      ]);
      if (!stage || stage.pipelineId !== feature.pipelineId) return c.json({ error: "stage not found" }, 404);
      if (!profile) return c.json({ error: "agent profile not found" }, 404);

      const [project] = await db(c, ctx).select().from(projects).where(eq(projects.id, feature.projectId));
      const executor = project?.executor ?? "server";

      // A held agent is released, so a run started by hand never answers
      // "busy" for an agent that is only waiting.
      await releaseHeldRuns(ctx, feature.id);
      const run = await startRunIfIdle(db(c, ctx), {
        type: "pipeline" as const,
        featureId: feature.id,
        stageId,
        agentProfileId: body.agentProfileId,
        prompt: body.prompt ?? "",
        cliSessionId: body.resumeSessionId ?? null,
        executor,
        startedBy: actor(c),
      }, ctx.entitlements, ctx.analytics, (task) => deferAfterCommit(c, async () => task()), ctx.env.BENTO_MODE);
      if (run === "busy") return c.json({ error: CARD_BUSY }, 409);
      if (run === "gone") return c.json({ error: "feature not found" }, 404);
      if ("outOfCompute" in run) return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);

      // Runner-executed runs stay queued until a machine claims them.
      if (executor === "server") await enqueueRun(ctx, run.id);
      return c.json(run, 201);
    })
    .get("/:id", async (c) => {
      const found = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const [run] = await runsForCaller(ctx, c, [found.run]);
      return c.json(run);
    })
    /** Continues a finished run in its CLI session, which must have been captured. */
    .post("/:id/resume", zValidator("json", z.object({ prompt: z.string().min(1) })), async (c) => {
      const accessible = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!accessible) return c.json({ error: "not found" }, 404);
      const previous = accessible.run;
      if (!previous.cliSessionId) return c.json({ error: "this run did not record a session, so it cannot be continued; start a new run instead" }, 400);
      if (!TERMINAL.has(previous.status)) return c.json({ error: "run is still active" }, 409);
      // Same rule as starting a run: not on a card that has already finished.
      const [owner] = await db(c, ctx).select().from(features).where(eq(features.id, previous.featureId));
      const moved = owner ? moveRefusal(owner) : null;
      if (moved) return c.json(moved, 409);
      if (owner && (owner.status === "done" || owner.status === "cancelled")) {
        return c.json({ error: `feature is ${owner.status}; reopen it first` }, 409);
      }
      if (owner && !(await projectHasRepositories(db(c, ctx), owner.projectId))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }

      await releaseHeldRuns(ctx, previous.featureId);
      const run = await startRunIfIdle(db(c, ctx), {
        type: "pipeline" as const,
        featureId: previous.featureId,
        stageId: previous.stageId,
        agentProfileId: previous.agentProfileId,
        prompt: c.req.valid("json").prompt,
        cliSessionId: previous.cliSessionId,
        executor: previous.executor,
        // The person resuming owns the hours, not whoever started the
        // original run.
        startedBy: actor(c),
      }, ctx.entitlements, ctx.analytics, (task) => deferAfterCommit(c, async () => task()), ctx.env.BENTO_MODE);
      if (run === "busy") return c.json({ error: CARD_BUSY }, 409);
      if (run === "gone") return c.json({ error: "not found" }, 404);
      if ("outOfCompute" in run) return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
      if (previous.executor === "server") await enqueueRun(ctx, run.id);
      return c.json(run, 201);
    })
    /**
     * Stops a run: terminal, not a failure, no gate trip. A runner run is
     * only marked.
     */
    .post("/:id/cancel", async (c) => {
      const found = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const run = found.run;
      if (TERMINAL.has(run.status)) return c.json({ error: `run already ${run.status}` }, 409);

      requestRunAbort(ctx, run.id);
      await markCancelled(ctx, run.id);
      ctx.bus.emitBoardEvent({
        type: "run_updated",
        projectId: found.feature.projectId,
        featureId: found.feature.id,
        runId: run.id,
        status: "cancelled",
      });
      const updated = await db(c, ctx).select().from(agentRuns).where(eq(agentRuns.id, run.id));
      const [visible] = await runsForCaller(ctx, c, updated);
      return c.json(visible);
    })
    /**
     * Stops the turn, not the run. 409 unless the run is live on a tool that
     * interrupts.
     */
    .post("/:id/interrupt", async (c) => {
      const found = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const run = found.run;
      if (run.status !== "running" || run.liveSession !== true) {
        return c.json({ error: "Only a running live session can be interrupted." }, 409);
      }
      // Only a stage's agent waits for a person after an interrupt. A judge
      // or a rebase is ended by Stop instead.
      if (run.role !== "stage") {
        return c.json({ error: "Only a stage's agent can be interrupted. Stop ends this run instead." }, 409);
      }
      const [profile] = await db(c, ctx)
        .select({ cli: agentProfiles.cli })
        .from(agentProfiles)
        .where(eq(agentProfiles.id, run.agentProfileId));
      if (!profile || !interrupts(profile.cli)) {
        return c.json({ error: "This agent cannot be interrupted. Stop ends the run instead." }, 409);
      }
      // Held by this process, the answer is what happened; held elsewhere, it
      // is "requested".
      const outcome = requestRunInterrupt(ctx, run.id);
      return c.json({ interrupted: outcome === "sent" || outcome === "stopped" || outcome === "requested", outcome });
    })
    /** The agent's open questions. Empty once the run is no longer running. */
    .get("/:id/questions", async (c) => {
      const found = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      if (found.run.status !== "running") return c.json([]);
      return c.json(await openQuestions(db(c, ctx), found.run.id));
    })
    /** Answers a question: checked against what was asked, stored, then handed over. */
    .post(
      "/:id/questions/:questionId/answer",
      zValidator(
        "json",
        z.object({
          answers: z
            .array(
              z.object({
                question: z.string().min(1).max(2000),
                selected: z.array(z.string().max(500)).max(10),
                other: z.string().max(2000).optional(),
              }),
            )
            .min(1)
            .max(10),
        }),
      ),
      async (c) => {
          const found = await getAccessibleRun(ctx, c, c.req.param("id"));
        if (!found) return c.json({ error: "not found" }, 404);
        const [question] = await db(c, ctx)
          .select()
          .from(runQuestions)
          .where(and(eq(runQuestions.id, c.req.param("questionId")), eq(runQuestions.runId, found.run.id)));
        if (!question) return c.json({ error: "not found" }, 404);
        if (question.status !== "pending" || found.run.status !== "running") {
          return c.json({ error: "This question is no longer waiting for an answer." }, 409);
        }
        const body = c.req.valid("json");
        const result = answersFor(question.questions, body.answers);
        if ("error" in result) return c.json({ error: result.error }, 400);
        if (!(await storeAnswer(db(c, ctx), question.id, result.answers, actor(c)))) {
          return c.json({ error: "This question is no longer waiting for an answer." }, 409);
        }
        const runId = found.run.id;
        deferAfterCommit(c, async () => nudgeRun(ctx, runId));
        return c.json({ answered: true, answers: result.answers });
      },
    )
    /** Restores the pre-run snapshot. Finished runs only: a live agent would race it. */
    .post("/:id/rollback", async (c) => {
      const found = await getAccessibleRun(ctx, c, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const run = found.run;
      if (!TERMINAL.has(run.status)) return c.json({ error: "wait for the run to finish first" }, 409);
      if (!run.checkpointId) return c.json({ error: "this run has no snapshot to roll back to" }, 400);

      const [sandbox] = await db(c, ctx)
        .select()
        .from(sandboxes)
        .where(eq(sandboxes.id, run.sandboxId ?? ""))
        .limit(1);
      const [feature] = await db(c, ctx).select().from(features).where(eq(features.id, run.featureId));
      const moved = feature ? moveRefusal(feature) : null;
      if (moved) return c.json(moved, 409);
      const externalId = sandbox?.externalId ?? (feature ? `bento-${feature.id}` : "");
      if (!externalId) return c.json({ error: "no sandbox to roll back" }, 409);

      let driver: SandboxDriver;
      try {
        driver = sandbox ? driverForSandbox(ctx.drivers, sandbox, ctx) : ctx.drivers.default;
      } catch (err) {
        if (!(err instanceof SandboxDriverUnavailable)) throw err;
        // No driver was asked to restore, so the error names the provider
        // rather than a missing capability.
        return c.json({ error: err.message }, 501);
      }
      if (!driver.restore) {
        return c.json({ error: `${driver.provider} sandboxes do not support rollback` }, 501);
      }

      try {
        const network = driver.provider === "modal"
          ? await (async () => {
              const [profile] = await db(c, ctx)
                .select({ cli: agentProfiles.cli, model: agentProfiles.model })
                .from(agentProfiles)
                .where(eq(agentProfiles.id, run.agentProfileId))
                .limit(1);
              if (!profile || !feature) {
                throw new Error("no sandbox to roll back");
              }
              return modalNetworkForProject(
                ctx,
                feature.projectId,
                feature.organizationId,
                profile.cli,
                profile.model,
                run.startedBy,
                run.personalCredentialIds,
              );
            })()
          : {};
        await driver.restore(
          {
            externalId,
            provider: driver.provider,
            workdir: sandbox?.workdir ?? "/workspace",
            ...network,
          },
          run.checkpointId,
        );
        // Rollback boots a stopped Modal machine while its row still says
        // hibernated, which no job would touch. Ready plus a new hibernation
        // job keeps it from running until the 24 hour cap.
        if (driver.provider === "modal" && sandbox) {
          await markSandboxAwake(db(c, ctx), ctx, sandbox.id);
        }
      } catch (err) {
        ctx.analytics?.captureException(err, actor(c), run.organizationId, {
          run_id: run.id,
          source: "sandbox_rollback",
        });
        return c.json({ error: `the sandbox could not be restored (${String(err)}). The run's work may be partly in place, so check the card's changes before retrying` }, 502);
      }

      // The filesystem went back, so the gate decision made from it is stale.
      await ctx.boss.send("gate.evaluate", { featureId: run.featureId });
      return c.json({ ok: true, restoredTo: run.checkpointId });
    })
    /** Plain-text transcript for the TUI. Line 1 is "cursor|<lastSeq>|<runStatus>". */
    .get("/:id/transcript", async (c) => {
      const runId = c.req.param("id");
      const since = Number(c.req.query("since") ?? 0);
      const found = await getAccessibleRunOutput(ctx, c, runId);
      if (!found) return c.text("cursor|0|not_found", 404);
      if (found.swarm && await requireSwarms(ctx, c, found.swarm.organizationId)) return c.text("cursor|0|not_found", 404);
      const run = found.run;

      const rows = await db(c, ctx)
        .select()
        .from(runEvents)
        .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, since)))
        .orderBy(asc(runEvents.seq));
      const [speakerProfile] = await db(c, ctx)
        .select({ name: agentProfiles.name })
        .from(agentProfiles)
        .where(eq(agentProfiles.id, run.agentProfileId))
        .limit(1);
      // Newlines and pipes would break the line protocol this feeds.
      const agentName = (speakerProfile?.name ?? "agent").replaceAll(/[\r\n|]+/g, " ");

      const lastSeq = rows.length > 0 ? rows[rows.length - 1]!.seq : since;
      const lines = [`cursor|${lastSeq}|${run.status}`];
      for (const row of rows) {
        const ev = row.payload as {
          type: string;
          role?: string;
          text?: string;
          name?: string;
          phase?: string;
          ok?: boolean;
          error?: string;
          costUsd?: number;
          interrupted?: boolean;
        };
        if (ev.type === "message") {
          // The profile's name, not the wire role.
          const speaker = ev.role === "assistant" ? agentName : ev.role === "user" ? "you" : (ev.role ?? "agent");
          for (const line of (ev.text ?? "").split("\n")) lines.push(`${speaker}> ${line}`);
        } else if (ev.type === "tool") {
          lines.push(`[tool ${ev.name ?? "?"} ${ev.phase ?? ""}]`);
        } else if (ev.type === "init") {
          lines.push(`[session started]`);
        } else if (ev.type === "result") {
          lines.push(
            ev.ok
              ? `[done${ev.costUsd !== undefined ? ` cost $${ev.costUsd}` : ""}]`
              : ev.interrupted
                ? "[turn stopped]"
                : `[failed: ${ev.error ?? "no reason reported; see the lines above"}]`,
          );
        }
      }
      return c.text(lines.join("\n"));
    })
    .get("/:id/events/before", async (c) => {
      const runId = c.req.param("id");
      const found = await getAccessibleRunOutput(ctx, c, runId);
      if (!found || (found.swarm && await requireSwarms(ctx, c, found.swarm.organizationId))) return c.json({ error: "not found" }, 404);
      const before = Number(c.req.query("seq"));
      if (!Number.isInteger(before) || before < 1) return c.json({ error: "seq must be a positive integer" }, 400);
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 200) || 200, 1), 500);
      const page = await db(c, ctx)
        .select({ seq: runEvents.seq, payload: runEvents.payload, ts: runEvents.ts })
        .from(runEvents)
        .where(and(eq(runEvents.runId, runId), lt(runEvents.seq, before)))
        .orderBy(desc(runEvents.seq))
        .limit(limit);
      page.reverse();
      const firstSeq = page[0]?.seq ?? null;
      const earlierRows = firstSeq === null || firstSeq <= 1
        ? []
        : await db(c, ctx)
            .select({ earlier: sql<number>`count(*)::int` })
            .from(runEvents)
            .where(and(eq(runEvents.runId, runId), lt(runEvents.seq, firstSeq)));
      const earlier = earlierRows[0]?.earlier ?? 0;
      return c.json({ events: page.map(recordedRunEvent), firstSeq, earlier });
    })
    /**
     * SSE stream of a run's events. Each frame's id is its seq, so a
     * reconnect resumes from Last-Event-ID.
     */
    .get("/:id/events", async (c) => {
      const runId = c.req.param("id");
      const sinceParam = Number(c.req.query("since") ?? 0);
      const lastEventId = Number(c.req.header("Last-Event-ID") ?? 0);
      const since = Math.max(
        Number.isFinite(sinceParam) ? sinceParam : 0,
        Number.isFinite(lastEventId) ? lastEventId : 0,
      );
      const found = await getAccessibleRunOutput(ctx, c, runId);
      if (!found || (found.swarm && await requireSwarms(ctx, c, found.swarm.organizationId))) return c.json({ error: "not found" }, 404);

      return streamSSE(c, async (stream) => {
        let lastSeq = since;
        /** Push based: the database is read only for replay. Never poll here. */
        const queue: ({ seq: number; event: unknown } | { delta: AgentDelta } | { turn: TurnState })[] = [];
        let finished: string | null = null;
        let wake: (() => void) | null = null;
        const nudge = () => {
          wake?.();
          wake = null;
        };

        // Subscribe before replaying so nothing falls between the two.
        const unsubscribeEvents = ctx.bus.onRunEvent(runId, (envelope) => {
          queue.push({ seq: envelope.seq, event: envelope.event });
          nudge();
        });
        // One queue for events and deltas, so a fragment never overtakes the
        // message that finishes it. Deltas are live only, and contiguous
        // fragments merge at the tail.
        const unsubscribeDeltas = ctx.bus.onRunDelta(runId, (delta) => {
          const tail = queue[queue.length - 1];
          if (
            tail
            && "delta" in tail
            && tail.delta.channel === delta.channel
            && delta.offset === tail.delta.offset + tail.delta.text.length
          ) {
            tail.delta = { ...tail.delta, text: tail.delta.text + delta.text };
          } else {
            queue.push({ delta });
          }
          nudge();
        });
        // Turn state is live only, and shares the queue so it never overtakes
        // the result that ended the turn.
        const unsubscribeTurns = ctx.bus.onRunTurn(runId, (turn) => {
          queue.push({ turn });
          nudge();
        });
        const unsubscribeDone = ctx.bus.onRunDone(runId, (status) => {
          finished = status;
          nudge();
        });
        // Set when the replication listener reconnected: events from another
        // machine may have been missed, so the loop reruns the catch-up
        // query. Fires only after a LISTEN outage, never on a timer.
        let needResync = false;
        const unsubscribeResync = ctx.bus.onResync(() => {
          needResync = true;
          nudge();
        });

        try {
          const replay = await db(c, ctx)
            .select()
            .from(runEvents)
            .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, since)))
            .orderBy(asc(runEvents.seq));
          for (const row of replay) {
            await stream.writeSSE({ event: "run_event", id: String(row.seq), data: JSON.stringify(recordedRunEvent(row)) });
            lastSeq = row.seq;
          }

          /**
           * The in-flight message as one offset zero fragment, for a viewer
           * arriving mid message. Read after the replay: an earlier snapshot
           * can go stale and arrive as a duplicate draft.
           */
          const draft = ctx.bus.runDraft(runId);
          if (draft) {
            await stream.writeSSE({
              event: "run_delta",
              data: JSON.stringify({ channel: "text", text: draft, offset: 0 } satisfies AgentDelta),
            });
          }

          const turn = ctx.bus.runTurn(runId);
          if (turn) await stream.writeSSE({ event: "run_turn", data: JSON.stringify({ state: turn }) });

          // A run that ended before the subscription has no further events
          // coming, so check its status once.
          const [current] = await db(c, ctx)
            .select({ status: agentRuns.status })
            .from(agentRuns)
            .where(eq(agentRuns.id, runId));
          if (!current || TERMINAL.has(current.status)) {
            await stream.writeSSE({ event: "done", data: JSON.stringify({ status: current?.status ?? "unknown" }) });
            return;
          }

          while (true) {
            while (queue.length > 0) {
              const item = queue.shift()!;
              if ("delta" in item) {
                await stream.writeSSE({ event: "run_delta", data: JSON.stringify(item.delta) });
                continue;
              }
              if ("turn" in item) {
                await stream.writeSSE({ event: "run_turn", data: JSON.stringify({ state: item.turn }) });
                continue;
              }
              if (item.seq <= lastSeq) continue;
              await stream.writeSSE({ event: "run_event", id: String(item.seq), data: JSON.stringify(item.event) });
              lastSeq = item.seq;
            }
            if (needResync && !finished) {
              needResync = false;
              const missed = await db(c, ctx)
                .select()
                .from(runEvents)
                .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, lastSeq)))
                .orderBy(asc(runEvents.seq));
              for (const row of missed) {
                await stream.writeSSE({ event: "run_event", id: String(row.seq), data: JSON.stringify(recordedRunEvent(row)) });
                lastSeq = row.seq;
              }
              // The run may have ended during the outage, and run_done is not
              // replayable.
              const [now] = await db(c, ctx)
                .select({ status: agentRuns.status })
                .from(agentRuns)
                .where(eq(agentRuns.id, runId));
              if (!now || TERMINAL.has(now.status)) finished = now?.status ?? "unknown";
              // Queued live events may duplicate the replay; the seq guard in
              // the drain discards them.
              continue;
            }
            if (finished) {
              await stream.writeSSE({ event: "done", data: JSON.stringify({ status: finished }) });
              return;
            }
            if (stream.aborted || stream.closed) return;

            // Sleep until something arrives. The timeout is only a keepalive
            // for proxies; it never touches the database.
            await new Promise<void>((resolve) => {
              wake = resolve;
              setTimeout(() => {
                if (wake === resolve) {
                  wake = null;
                  resolve();
                }
              }, 25_000);
            });
            if (!finished && queue.length === 0) {
              await stream.writeSSE({ event: "keepalive", data: "" });
            }
          }
        } finally {
          unsubscribeEvents();
          unsubscribeDeltas();
          unsubscribeTurns();
          unsubscribeDone();
          unsubscribeResync();
        }
      });
    });
}

export function boardEventRoutes(ctx: AppContext) {
  return new Hono().get("/:id/events", async (c) => {
    const projectId = c.req.param("id");
    if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
    // Push based, like the run stream: no database, and a timer only for the
    // keepalive.
    return streamSSE(c, async (stream) => {
      let open = true;
      const queue: unknown[] = [];
      let wake: (() => void) | null = null;
      const nudge = () => {
        wake?.();
        wake = null;
      };

      const unsubscribe = ctx.bus.onBoardEvent(projectId, (event) => {
        queue.push(event);
        nudge();
      });
      stream.onAbort(() => {
        open = false;
        nudge();
      });

      try {
        while (open) {
          while (queue.length > 0) {
            await stream.writeSSE({ event: "board_event", data: JSON.stringify(queue.shift()) });
          }
          if (!open) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(() => {
              if (wake === resolve) {
                wake = null;
                resolve();
              }
            }, 25_000);
          });
          if (open && queue.length === 0) await stream.writeSSE({ event: "keepalive", data: "" });
        }
      } finally {
        unsubscribe();
      }
    });
  });
}

function interrupts(cli: string): boolean {
  try {
    return getAdapter(cli as AgentCli).live?.interrupts === true;
  } catch {
    return false;
  }
}
