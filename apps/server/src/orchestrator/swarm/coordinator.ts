import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  agentRuns,
  repositories,
  runArtifacts,
  runEvents,
  sandboxes,
  swarmLandings,
  swarmMessages,
  swarmTaskEvents,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import type { AppContext, LiveInput } from "../../context.js";
import { driverForSandbox } from "../sandbox-driver.js";
import type { BoardEvent } from "../../events.js";
import { captureJobErrors } from "../../analytics.js";
import { infraFailureReason } from "../../infra-failures.js";
import { enqueueRun, INTERACTIVE_POLL_SECONDS } from "../queue.js";
import { queueSwarmSandboxReap, swarmPublished } from "../reap-sandbox.js";
import { swarmHasActiveRun } from "./reopen.js";
import { ACTIVE_RUN_STATUSES, projectHasRepositories, SWARM_FULL, startRunIfIdle, swarmComputeRefusal, type NewRun, type OutOfCompute } from "../start-run.js";
import { plannerWakeMessage, quoteUntrusted, type PlannerWakeItem } from "./planner-prompt.js";
import { enqueueLanding, MAX_LANDING_ATTEMPTS } from "./landing.js";
import { enqueueSwarmPush } from "./remote-branches.js";
import { resumeStartOvers } from "./start-over.js";
import { retryLeaf } from "./task-actions.js";
import { ensureFinalCheck, isFinalCheck } from "./final-check.js";
import {
  assembleSwarmDocumentInSandbox,
  DOCUMENT_ASSEMBLY_FLAG,
  documentAssemblyPass,
  isDocumentAssembly,
  isDocumentSwarm,
} from "./deliverable.js";
import { SWARM_DESIGN_PATH } from "./design-document.js";
import {
  handLeafToPlanner,
  MAX_PLANNER_RETELLS,
  PLANNER_NOT_TOLD,
  PLANNER_RETELLS_EXHAUSTED,
  withoutAcceptance,
} from "./planner-news.js";
import { observedAverageRunCost, budgetIsLow, enforcedSpend, money, spendOf } from "./ledger.js";
import { ensureSwarmWatchdog, hasWatchedSwarms, stopSwarmWatchdog, WATCHED_SWARMS } from "./watchdog.js";
import { captureSwarmSpend, type SwarmSpendOutcome } from "./spend.js";
import { queueSwarmSlackNotify } from "../slack-notify.js";
import { ownershipOf, RUN_LEASE_MS } from "../run-ownership.js";
import { isUsageLimitError, MAX_USAGE_LIMIT_WAITS, usageLimitResetsAt } from "../usage-limit.js";

/**
 * The swarm's reconciler. Every event enqueues a tick, and one tick takes the
 * swarm from its rows to the state they imply, in one transaction: roll
 * status and cost up the tree, wake the planner with unheard news, spawn
 * workers on ready leaves, advance the landing queue, recompute the swarm's
 * status. The order matters, and every step is idempotent.
 */

export const SWARM_TICK_QUEUE = "swarm.tick";

/** The statuses with something in flight for a tick to reconcile. */
const ACTIVE_SWARM_STATUSES = ["planning", "running", "blocked"] as const;

/** The states a swarm is not working in, the two ceilings included. */
function swarmIsOver(status: (typeof swarms.$inferSelect)["status"]): boolean {
  return (
    status === "done" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "budget_exhausted" ||
    status === "timed_out"
  );
}

/**
 * Only "done" and "cancelled" release the machine. Every other ending can be
 * resumed from the same branch, which the machine may hold the only copy of.
 */
export function swarmReleasesMachine(status: (typeof swarms.$inferSelect)["status"]): boolean {
  return swarmIsOver(status) && (status === "done" || status === "cancelled");
}

export async function hasActiveSwarms(ctx: Pick<AppContext, "db">): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: swarms.id })
    .from(swarms)
    .where(inArray(swarms.status, [...ACTIVE_SWARM_STATUSES]))
    .limit(1);
  return Boolean(row);
}

/** Keyed by the boss, because tests run many contexts in one process. */
const tickWorkers = new WeakSet<object>();

/**
 * Serializes starting and stopping the tick worker per boss; interleaved,
 * they lose ticks.
 */
const workerLifecycle = new WeakMap<object, Promise<unknown>>();

function inTurn<T>(boss: object, step: () => Promise<T>): Promise<T> {
  const previous = workerLifecycle.get(boss) ?? Promise.resolve();
  // The next step runs even if the previous one threw.
  const next = previous.then(step, step);
  workerLifecycle.set(
    boss,
    next.then(
      () => {},
      () => {},
    ),
  );
  return next;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

type Task = typeof swarmTasks.$inferSelect;
type TaskStatus = Task["status"];

/** Injected so the steps can be driven directly in tests. */
export interface SwarmTickDeps {
  /** Always startRunIfIdle, which holds the per role concurrency rules. */
  startRun(
    tx: Tx,
    values: NewRun,
  ): Promise<typeof agentRuns.$inferSelect | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute>;
  /**
   * Performs a landing that reached the front of the queue. Absent, the step
   * only reconciles the queue.
   */
  startLanding?(tx: Tx, landingId: string): Promise<void>;
  now?(): Date;
  /**
   * The live sessions this process holds, by run id. A wake for a planner
   * held here is written into its session instead of starting a run.
   */
  liveInputs?: Map<string, LiveInput>;
  /**
   * This process's id in run-ownership.ts, to tell a planner held by another
   * live process from one driven here.
   */
  instanceId?: string;
  /**
   * Asked before a wake is written into a held planner: that turn is paid for
   * like a new run's.
   */
  checkCompute?(tx: Tx, swarmId: string): Promise<OutOfCompute | null>;
}

/**
 * A wake for a held planner, recorded in the tick's transaction and written
 * only after it commits. `undo` puts the bookkeeping back if the session can
 * no longer take it.
 */
interface LiveWake {
  runId: string;
  text: string;
  undo: {
    messages: { id: string; runId: string | null }[];
    tasks: { id: string; flags: Task["flags"] }[];
    eventIds: string[];
  };
}

export interface SwarmTickResult {
  changedTasks: number;
  plannerRunId: string | null;
  /**
   * The held planner a wake was written into. Not plannerRunId: enqueueing a
   * run that is already executing would start a second agent.
   */
  plannerToldLiveId: string | null;
  /** Internal to tickSwarm. */
  liveWake?: LiveWake | null;
  /** A held planner refused another turn for plan or budget, closed after the commit. */
  closePlannerId?: string | null;
  /**
   * A planner with news waiting that another live process holds; tickSwarm
   * asks that process to tick.
   */
  plannerHeldElsewhereId?: string | null;
  workerRunIds: string[];
  resolverRunIds: string[];
  spawnRefusal: string | null;
  landingId: string | null;
  /** Whether this tick promoted it. */
  landingPromoted: boolean;
  documentAssemblyTaskId: string | null;
  status: (typeof swarms.$inferSelect)["status"];
  /**
   * Whether this tick finished the swarm. Keyed on the transition, so
   * repeated ticks do not repeat what follows.
   */
  becameDone: boolean;
  /** The ending this tick gave the swarm, for the ledger. */
  becameFinal: SwarmSpendOutcome | null;
}

const FINAL_SWARM_STATUSES = ["done", "failed", "cancelled", "budget_exhausted", "timed_out"] as const;

/**
 * How many times a node's agent is restarted after a sandbox failure before
 * the planner is told. The same bound covers the planner's own run.
 */
export const MAX_SANDBOX_RESTARTS = 3;

/** Where a leaf counts its restarts. */
const SANDBOX_RESTARTS_FLAG = "sandboxRestarts";

function sandboxRestarts(flags: unknown): number {
  const value = typeof flags === "object" && flags !== null ? (flags as Record<string, unknown>)[SANDBOX_RESTARTS_FLAG] : 0;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

type RunOutcome = { status: string; error: string | null };

function limitedRun(run: RunOutcome): boolean {
  return run.status === "failed" && isUsageLimitError(run.error);
}

function trailingCount(runs: RunOutcome[], matches: (run: RunOutcome) => boolean): number {
  const at = runs.findIndex((run) => !matches(run));
  return at === -1 ? runs.length : at;
}

async function limitWaitsSpent(tx: Tx, taskId: string, resolvers: boolean): Promise<boolean> {
  const runs = await tx
    .select({ status: agentRuns.status, error: agentRuns.error })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmTaskId, taskId), resolvers ? eq(agentRuns.role, "resolver") : sql`${agentRuns.role} <> 'resolver'`))
    .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id))
    .limit(MAX_USAGE_LIMIT_WAITS + 1);
  return trailingCount(runs, limitedRun) > MAX_USAGE_LIMIT_WAITS;
}

/**
 * A run that failed on its sandbox rather than its work, read from the infra
 * failure rules. Billing does not read that list.
 */
function failedBeforeAgentStarted(run: { status: string; error: string | null }): boolean {
  if (run.status !== "failed") return false;
  const reason = infraFailureReason(run.error);
  // A lost branch is not restarted: another start finds the same nothing.
  return reason !== null && reason.id !== "swarm-branch-lost";
}

/**
 * Reconciles one swarm. Board events are emitted and runs enqueued after the
 * transaction commits, so a viewer refetching on an event finds the state it
 * describes. A run startRunIfIdle inserted only happens once enqueueRun sends
 * it.
 */
export async function tickSwarm(
  ctx: AppContext,
  swarmId: string,
  deps: SwarmTickDeps = {
    startRun: (tx, values) => startRunIfIdle(tx as unknown as Db, values, ctx.entitlements, ctx.analytics),
    /**
     * Present so step four knows this deployment performs landings; empty
     * because the job must not be sent inside the transaction.
     */
    startLanding: async () => {},
    liveInputs: ctx.liveInputs,
    instanceId: ownershipOf(ctx).instanceId,
    checkCompute: (tx, id) => swarmComputeRefusal(tx as unknown as Db, id, ctx.entitlements),
  },
): Promise<SwarmTickResult | null> {
  const events: BoardEvent[] = [];
  const result = await ctx.db.transaction(async (tx) => runTick(tx, swarmId, deps, events));
  for (const event of events) ctx.bus.emitBoardEvent(event);
  if (result) {
    /*
     * The held planner hears its wake once the rows saying so are committed.
     * If the session cannot take it, the rows go back.
     */
    if (result.liveWake) {
      const wake = result.liveWake;
      const held = deps.liveInputs?.get(wake.runId);
      let accepted = false;
      try {
        accepted = held ? await held.deliver(wake.text) : false;
      } catch (err) {
        console.warn(`could not write the wake into held planner ${wake.runId}:`, err);
      }
      if (accepted) {
        result.plannerToldLiveId = wake.runId;
      } else {
        await undoLiveWake(ctx, wake).catch((err: unknown) => {
          console.warn(`could not put back the wake held planner ${wake.runId} did not hear:`, err);
          ctx.analytics?.captureException(err, null, null, { swarm_id: swarmId, source: "planner_live_wake" });
        });
      }
    }
    // Refused another turn: close stdin so the run finishes. A planner
    // another process holds is told over the bus.
    if (result.closePlannerId) {
      const local = deps.liveInputs?.get(result.closePlannerId);
      if (local) local.close?.();
      else ctx.bus.emitRunControl({ runId: result.closePlannerId, action: "close" });
    }
    /*
     * News for a planner held on another process: ask that process to run the
     * tick, where the session is.
     */
    if (result.plannerHeldElsewhereId) ctx.bus.emitRunControl({ runId: result.plannerHeldElsewhereId, action: "tick" });
    for (const runId of [
      ...(result.plannerRunId ? [result.plannerRunId] : []),
      ...result.workerRunIds,
      ...result.resolverRunIds,
    ]) {
      await enqueueRun(ctx, runId);
    }
    /**
     * Only when this tick promoted the landing, so one in flight is not
     * enqueued every tick.
     */
    if (result.landingId && result.landingPromoted) {
      try {
        await enqueueLanding(ctx, result.landingId);
      } catch (err) {
        /**
         * The claim goes back if the job could not be sent, or a row stuck in
         * "landing" would block the swarm's queue until a restart.
         */
        await ctx.db
          .update(swarmLandings)
          .set({
            status: "queued",
            startedAt: null,
            // The attempt never happened, so it is not counted.
            attempt: sql`greatest(${swarmLandings.attempt} - 1, 0)`,
            updatedAt: new Date(),
          })
          .where(and(eq(swarmLandings.id, result.landingId), eq(swarmLandings.status, "landing")))
          .catch(() => {});
        throw err;
      }
    }
    await resumeStartOvers(ctx, swarmId);
    /*
     * Assembly touches git and maybe a remote sandbox, so it runs outside the
     * transaction. Its assigned task is the durable claim.
     */
    if (result.documentAssemblyTaskId) {
      const executed = await executeDocumentAssembly(ctx, result.documentAssemblyTaskId);
      return executed ? tickSwarm(ctx, swarmId, deps) : result;
    }
    /**
     * A swarm that just finished has its branch pushed once more, on the push
     * queue. Pull requests are a person's choice.
     */
    if (result.becameDone) {
      await enqueueSwarmPush(ctx, { kind: "swarm", swarmId });
      await queueSwarmSlackNotify(ctx, { type: "swarm_completed", swarmId });
    }
    /* Reported once, on the transition. */
    if (result.becameFinal) await captureSwarmSpend(ctx, swarmId, result.becameFinal);
    /*
     * A swarm that is over gives its machine back, through the queue because
     * the provider is a network call away. Safe to queue twice. Not while a
     * run is still in flight: that run's settlement ticks again.
     */
    if (swarmReleasesMachine(result.status) && !(await swarmHasActiveRun(ctx.db, swarmId))) {
      await queueSwarmSandboxReap(ctx, swarmId);
    } else if (result.becameFinal && (await swarmPublished(ctx.db, swarmId))) {
      /*
       * A published swarm that ended resumably: its branch is on GitHub, so
       * the machine can go. On the transition, so it is asked once.
       */
      await queueSwarmSandboxReap(ctx, swarmId);
    }
  }
  return result;
}

async function runTick(
  tx: Tx,
  swarmId: string,
  deps: SwarmTickDeps,
  events: BoardEvent[],
): Promise<SwarmTickResult | null> {
  const now = deps.now?.() ?? new Date();
  /** The swarm row is locked first, so two ticks for one swarm serialize. */
  const [swarm] = await tx.select().from(swarms).where(eq(swarms.id, swarmId)).for("update");
  if (!swarm) return null;

  const tasks = await tx
    .select()
    .from(swarmTasks)
    .where(eq(swarmTasks.swarmId, swarmId))
    .orderBy(asc(swarmTasks.position), asc(swarmTasks.createdAt));

  await settleWorkedLeaves(tx, swarm, tasks, events, now);
  /*
   * Roll plan nodes up before asking for the final check: a leaf can be done
   * while its parent still reads working.
   */
  const changed = await rollUp(tx, swarm, tasks, events);
  const assembly = await ensureDocumentAssembly(tx, swarm, changed.tasks, events, now);
  if (assembly.created) changed.tasks.push(assembly.created);

  const check = await ensureFinalCheck(tx, swarm, changed.tasks, now);
  if (check.created) {
    changed.tasks.push(check.created);
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: check.created.id,
      status: check.created.status,
    });
  }

  await warnLowBudget(tx, swarm, now);
  /**
   * With no checkout every new run would cancel into another tick, so nothing
   * is started.
   */
  const canStartAgents = await projectHasRepositories(tx as unknown as Db, swarm.projectId);
  /* A planner whose sandbox failed is restarted before any new wake is considered. */
  await flagUndecidedLeaves(tx, swarm, changed.tasks, events, now);
  await holdForUsageLimit(tx, swarm, events, now);
  /*
   * Collected so a planner or resolver refusal pauses or ends the swarm the
   * way a worker's does.
   */
  const refusals: ComputeRefusal[] = [];
  let plannerRunId: string | null = null;
  let liveWake: LiveWake | null = null;
  let closePlannerId: string | null = null;
  let plannerHeldElsewhereId: string | null = null;
  if (canStartAgents) {
    plannerRunId = await restartInterruptedPlanner(tx, swarm, deps, refusals, events, now);
    if (!plannerRunId) {
      await noticeIdleOpenLeaves(tx, swarm, changed.tasks, now);
      const woken = await deliverPlannerWake(tx, swarm, deps, now, refusals, events);
      if (woken?.kind === "started") plannerRunId = woken.runId;
      else if (woken?.kind === "live") liveWake = woken.wake;
      else if (woken?.kind === "close") closePlannerId = woken.runId;
      else if (woken?.kind === "elsewhere") plannerHeldElsewhereId = woken.runId;
    }
  }
  const spawned = canStartAgents
    ? await spawnWorkers(tx, swarm, changed.tasks, deps, events, now)
    : { runIds: [], refusal: null, cap: null };
  const landing = await advanceLandingQueue(tx, swarm, changed.tasks, deps, events, now, canStartAgents, refusals);
  const status = await recomputeSwarmStatus(tx, swarm, changed.tasks, events, withRefusals(swarm, spawned, refusals));

  return {
    changedTasks: changed.changedCount,
    plannerRunId,
    // Set by tickSwarm once the wake is written, after commit.
    plannerToldLiveId: null,
    liveWake,
    closePlannerId,
    plannerHeldElsewhereId,
    workerRunIds: spawned.runIds,
    resolverRunIds: landing.resolverRunIds,
    spawnRefusal: spawned.refusal,
    landingId: landing.landing?.id ?? null,
    landingPromoted: landing.landing?.promoted ?? false,
    documentAssemblyTaskId: assembly.ready?.id ?? null,
    status,
    becameDone: status === "done" && swarm.status !== "done",
    /**
     * Reported on the first ending only: a swarm stopped on a ceiling still
     * finishes its tree, and the dashboard sums cost_usd.
     */
    becameFinal:
      status !== swarm.status &&
      (FINAL_SWARM_STATUSES as readonly string[]).includes(status) &&
      !(FINAL_SWARM_STATUSES as readonly string[]).includes(swarm.status)
        ? (status as SwarmSpendOutcome)
        : null,
  };
}

/* Step 1a: assemble a document before anything judges or publishes it. */

interface DocumentAssemblyStep {
  created: Task | null;
  ready: Task | null;
}

const DOCUMENT_ASSEMBLY_LEASE_MS = 5 * 60 * 1000;

/**
 * Adds one server-owned assembly node per pass through the swarm. It is never
 * given an agent: assigned means the server should run it, blocked carries a
 * failure, done lets the final check start.
 */
async function ensureDocumentAssembly(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  events: BoardEvent[],
  now: Date,
): Promise<DocumentAssemblyStep> {
  if (!isDocumentSwarm(swarm)) return { created: null, ready: null };
  const ordinary = tasks.filter(
    (task) => task.status !== "cancelled" && !isFinalCheck(task) && !isDocumentAssembly(task),
  );
  if (ordinary.length === 0 || !ordinary.every((task) => task.status === "done")) {
    return { created: null, ready: null };
  }

  const matching = tasks.filter((task) => documentAssemblyPass(task) === swarm.reopenCount);
  const complete = matching.find(
    (task) => task.status === "done" && task.flags.documentAssemblyComplete === true,
  );
  if (complete) return { created: null, ready: null };
  const assigned = matching.find((task) => task.status === "assigned");
  if (assigned) return { created: null, ready: assigned };
  const staleWorking = matching.find(
    (task) =>
      task.status === "working"
      && task.updatedAt.getTime() <= now.getTime() - DOCUMENT_ASSEMBLY_LEASE_MS,
  );
  if (staleWorking) return { created: null, ready: staleWorking };
  // A working row is the lease on the git work that runs after commit.
  if (matching.some((task) => task.status === "working")) return { created: null, ready: null };
  // A failure waits for an explicit Retry rather than looping.
  if (matching.some((task) => task.status === "blocked")) return { created: null, ready: null };

  const [{ next } = { next: 0 }] = await tx
    .select({ next: sql<number>`coalesce(max(${swarmTasks.position}), -1) + 1` })
    .from(swarmTasks)
    .where(and(eq(swarmTasks.swarmId, swarm.id), sql`${swarmTasks.parentId} is null`));
  const [created] = await tx
    .insert(swarmTasks)
    .values({
      swarmId: swarm.id,
      parentId: null,
      position: next,
      nodeType: "leaf",
      status: "assigned",
      title: "Assemble document",
      description: "Assemble the finished sections into the document this swarm delivers.",
      flags: { [DOCUMENT_ASSEMBLY_FLAG]: true, reopenCount: swarm.reopenCount },
      updatedAt: now,
    })
    .returning();
  if (!created) throw new Error("the document assembly step inserted no row");
  await tx.insert(swarmTaskEvents).values({
    taskId: created.id,
    kind: "created",
    toStatus: "assigned",
    detail: { documentAssembly: true, reopenCount: swarm.reopenCount },
  });
  events.push({
    type: "swarm_task_updated",
    projectId: swarm.projectId,
    swarmId: swarm.id,
    taskId: created.id,
    status: "assigned",
  });
  return { created, ready: created };
}

async function executeDocumentAssembly(ctx: AppContext, taskId: string): Promise<boolean> {
  const [task] = await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, taskId)).limit(1);
  if (!task || !isDocumentAssembly(task) || (task.status !== "assigned" && task.status !== "working")) return false;
  const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, task.swarmId)).limit(1);
  if (!swarm || documentAssemblyPass(task) !== swarm.reopenCount) return false;

  const claimedAt = new Date();
  const [claimed] = await ctx.db
    .update(swarmTasks)
    .set({ status: "working", startedAt: task.startedAt ?? claimedAt, updatedAt: claimedAt })
    .where(
      and(
        eq(swarmTasks.id, task.id),
        or(
          eq(swarmTasks.status, "assigned"),
          and(
            eq(swarmTasks.status, "working"),
            lt(swarmTasks.updatedAt, new Date(claimedAt.getTime() - DOCUMENT_ASSEMBLY_LEASE_MS)),
          ),
        ),
      ),
    )
    .returning({ id: swarmTasks.id });
  if (!claimed) return false;

  try {
    if (!swarm.branchName) throw new Error("the swarm has no branch to assemble the document on");
    if (!swarm.sandboxId) throw new Error("the swarm workspace is not available");
    const [[sandbox], [repository], [design]] = await Promise.all([
      ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1),
      ctx.db
        .select({ name: repositories.name })
        .from(repositories)
        .where(eq(repositories.projectId, swarm.projectId))
        .orderBy(asc(repositories.position))
        .limit(1),
      ctx.db
        .select({ content: runArtifacts.content })
        .from(runArtifacts)
        .where(and(eq(runArtifacts.swarmId, swarm.id), eq(runArtifacts.path, SWARM_DESIGN_PATH)))
        .orderBy(desc(runArtifacts.createdAt))
        .limit(1),
    ]);
    if (!sandbox || sandbox.status === "destroyed") throw new Error("the swarm workspace is not available");
    if (!repository) throw new Error("the project has no repository for the document");
    const assembled = await assembleSwarmDocumentInSandbox(ctx.db, {
      swarm,
      driver: driverForSandbox(ctx.drivers, sandbox, ctx),
      handle: { externalId: sandbox.externalId, provider: sandbox.provider, workdir: sandbox.workdir },
      repositoryName: repository.name,
      branch: swarm.branchName,
      preamble: design?.content ?? null,
    });
    if (!assembled) throw new Error("the finished plan had no sections to assemble");
    const recorded = await ctx.db.transaction(async (tx) => {
      const [finished] = await tx
        .update(swarmTasks)
        .set({
          status: "done",
          attention: null,
          report: `Assembled ${assembled.sections} sections at ${assembled.path}.`,
          endedAt: new Date(),
          flags: { ...task.flags, documentAssemblyComplete: true, assemblyError: undefined },
          updatedAt: new Date(),
        })
        .where(and(eq(swarmTasks.id, task.id), eq(swarmTasks.status, "working")))
        .returning({ id: swarmTasks.id });
      if (!finished) return false;
      await tx.insert(swarmTaskEvents).values({
        taskId: task.id,
        kind: "status_changed",
        fromStatus: "working",
        toStatus: "done",
        detail: { path: assembled.path, sections: assembled.sections, written: assembled.written },
      });
      return true;
    });
    if (!recorded) return true;
    ctx.bus.emitBoardEvent({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "done",
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const recorded = await ctx.db.transaction(async (tx) => {
      const [blocked] = await tx
        .update(swarmTasks)
        .set({
          status: "blocked",
          attention: "failed",
          report: `Document assembly failed: ${reason}`,
          flags: { ...task.flags, assemblyError: reason, plannerToldAt: undefined, plannerToldBy: undefined, plannerRetells: undefined },
          updatedAt: new Date(),
        })
        .where(and(eq(swarmTasks.id, task.id), eq(swarmTasks.status, "working")))
        .returning({ id: swarmTasks.id });
      if (!blocked) return false;
      await tx.insert(swarmTaskEvents).values({
        taskId: task.id,
        kind: "status_changed",
        fromStatus: "working",
        toStatus: "blocked",
        detail: { documentAssembly: true, reason },
      });
      await tx.insert(swarmMessages).values({
        swarmId: swarm.id,
        source: "system",
        status: "queued",
        text: `Document assembly for task ${task.id} failed: ${reason}. Inspect the workspace, then retry that task.`,
      });
      return true;
    });
    if (!recorded) return true;
    ctx.bus.emitBoardEvent({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "blocked",
    });
  }
  return true;
}

/* Step 0: close leaves whose worker has stopped. */

/**
 * Closes a leaf whose run stopped without calling report, which nothing else
 * notices. A successful run's final message is recovered as its report;
 * otherwise the leaf fails with the reason. A leaf with no run has not
 * started and is left alone.
 */
async function settleWorkedLeaves(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  /*
   * A childless plan node whose sub planner stopped without writing children
   * is stuck the same way.
   */
  const childless = new Set(tasks.map((task) => task.parentId).filter((id): id is string => id !== null));
  const working = tasks.filter(
    (task) =>
      task.status === "working" &&
      task.assignedRunId &&
      (task.nodeType === "leaf" ? !task.report : !childless.has(task.id)),
  );
  if (working.length === 0) return;

  const runs = await tx
    .select({ id: agentRuns.id, status: agentRuns.status, error: agentRuns.error })
    .from(agentRuns)
    .where(inArray(agentRuns.id, working.map((task) => task.assignedRunId!)));
  const byRun = new Map(runs.map((run) => [run.id, run]));

  for (const task of working) {
    const run = byRun.get(task.assignedRunId!);
    // A run row that is gone counts as stopped.
    if (run && (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status)) continue;
    // An agent out of usage waits for the reset (holdForUsageLimit).
    if (run && limitedRun(run) && !(await limitWaitsSpent(tx, task.id, false))) {
      await returnToQueue(tx, swarm, task, run, { flags: task.flags, detail: { reason: "usage_limit", error: run.error } }, events, now);
      continue;
    }
    /* A sandbox failure puts the node back in the queue, up to MAX_SANDBOX_RESTARTS. */
    const restarts = run && failedBeforeAgentStarted(run) ? sandboxRestarts(task.flags) : null;
    if (run && restarts !== null && restarts < MAX_SANDBOX_RESTARTS) {
      await returnToQueue(
        tx,
        swarm,
        task,
        run,
        {
          flags: { ...task.flags, [SANDBOX_RESTARTS_FLAG]: restarts + 1 },
          detail: { reason: "sandbox", restart: restarts + 1, of: MAX_SANDBOX_RESTARTS, error: run.error },
        },
        events,
        now,
      );
      continue;
    }
    /*
     * Past its restarts, the task starts over once in a new machine before
     * the planner or a person is asked.
     */
    if (
      run &&
      restarts !== null &&
      task.nodeType === "leaf" &&
      !(task.flags as { autoStartedOver?: boolean }).autoStartedOver
    ) {
      // A task started over is work nobody has accepted yet.
      const restarted = await retryLeaf(tx as unknown as Parameters<typeof retryLeaf>[0], {
        task: withoutAcceptance(task),
        fresh: true,
        auto: true,
        now,
      });
      if (!("refused" in restarted)) {
        Object.assign(task, restarted);
        events.push({ type: "swarm_task_updated", projectId: swarm.projectId, swarmId: swarm.id, taskId: task.id, status: task.status });
        continue;
      }
    }
    if (task.nodeType === "leaf" && run?.status === "succeeded") {
      const [lastMessage] = await tx
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, "message"), sql`${runEvents.payload} ->> 'role' = 'assistant'`))
        .orderBy(desc(runEvents.seq))
        .limit(1);
      const text = (lastMessage?.payload as { text?: unknown } | undefined)?.text;
      const report = typeof text === "string" ? text.trim() : "";
      if (report) {
        await tx.update(swarmTasks).set({ report, attention: null, endedAt: task.endedAt ?? now, updatedAt: now })
          .where(eq(swarmTasks.id, task.id));
        await tx.insert(swarmTaskEvents).values({
          taskId: task.id,
          kind: "reported",
          runId: run.id,
          detail: { source: "final_message", reportToolMissing: true },
        });
        task.report = report;
        task.attention = null;
        events.push({ type: "swarm_task_updated", projectId: swarm.projectId, swarmId: swarm.id, taskId: task.id, status: task.status });
        continue;
      }
    }
    const reason =
      restarts !== null
        ? `its sandbox could not be made, ${restarts + 1} times in a row: ${run?.error?.trim() ?? "unknown error"}`
        : run?.error?.trim()
          ? `the agent working it stopped: ${run.error.trim()}`
          : task.nodeType === "plan"
            ? "the planner given this part of the plan stopped without writing any tasks under it."
            : "the agent working it stopped without reporting.";
    // Through handLeafToPlanner, which clears the latch.
    await handLeafToPlanner(tx, {
      task,
      status: "failed",
      attention: "failed",
      // The restart count ends with the series it counted.
      flags: { workerStopped: reason, [SANDBOX_RESTARTS_FLAG]: undefined },
      set: { endedAt: task.endedAt ?? now },
      runId: task.assignedRunId,
      detail: { reason },
      now,
    });
    task.status = "failed";
    task.attention = "failed";
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "failed",
    });
  }
}

/**
 * Puts a node whose sandbox failed, or whose agent ran out of usage, back to
 * "assigned" with the dead run taken off it. Not through handLeafToPlanner:
 * the planner is deliberately not told.
 */
async function returnToQueue(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  task: Task,
  run: { id: string },
  { flags, detail }: { flags: Record<string, unknown>; detail: Record<string, unknown> },
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  await tx
    .update(swarmTasks)
    .set({ status: "assigned", assignedRunId: null, flags, updatedAt: now })
    .where(eq(swarmTasks.id, task.id));
  await tx.insert(swarmTaskEvents).values({
    taskId: task.id,
    kind: "status_changed",
    fromStatus: task.status,
    toStatus: "assigned",
    runId: run.id,
    detail,
  });
  task.status = "assigned";
  task.assignedRunId = null;
  task.flags = flags;
  events.push({
    type: "swarm_task_updated",
    projectId: swarm.projectId,
    swarmId: swarm.id,
    taskId: task.id,
    status: "assigned",
  });
}

/* Step 1: roll status and cost up the tree. */

interface Cost {
  measured: number;
  estimated: number;
  assumed: number;
}

function addCost(a: Cost, b: Cost): Cost {
  return {
    measured: a.measured + b.measured,
    estimated: a.estimated + b.estimated,
    assumed: a.assumed + b.assumed,
  };
}

function leafCost(task: Task): Cost {
  return {
    measured: Number(task.costMeasuredUsd),
    estimated: Number(task.costEstimatedUsd),
    assumed: Number(task.costAssumedUsd),
  };
}

/**
 * A plan node's status, summarized from its children. Cancelled children are
 * left out.
 */
export function rollUpStatus(current: TaskStatus, children: TaskStatus[]): TaskStatus {
  if (children.length === 0) return current;
  const live = children.filter((s) => s !== "cancelled");
  if (live.length === 0) return "cancelled";
  // Work in flight wins. A landed child counts as in flight until the planner
  // accepts it.
  if (live.some((s) => s === "working" || s === "landed")) return "working";
  if (live.some((s) => s === "blocked")) return "blocked";
  if (live.every((s) => s === "done")) return "done";
  // Nothing is moving or blocked, so a failure below is the node's outcome.
  if (live.some((s) => s === "failed")) return "failed";
  // "open" only while nothing has begun.
  if (live.every((s) => s === "open")) return "open";
  return "working";
}

/**
 * A leaf waiting to start over counts as in flight; read as "assigned" beside
 * a failed sibling it made the swarm failed, and a failed swarm spawns
 * nothing.
 */
function rollupStatusOf(task: Task, status: TaskStatus = task.status): TaskStatus {
  if (status === "assigned" && (task.flags as { startingOver?: boolean }).startingOver === true) return "working";
  return status;
}

function statusWithDependents(
  task: Task,
  children: Task[],
  subtreeStatus: ReadonlyMap<string, TaskStatus>,
): { own: TaskStatus; subtree: TaskStatus } {
  const contained = children
    .filter((child) => child.parentRelation === "contains")
    .map((child) => subtreeStatus.get(child.id)!);
  const dependent = children
    .filter((child) => child.parentRelation === "depends_on")
    .map((child) => subtreeStatus.get(child.id)!);
  // A prerequisite stays done so its dependent can start.
  const own = task.nodeType === "plan" ? rollUpStatus(task.status, contained) : task.status;
  return {
    own,
    subtree: own === "done" && dependent.length > 0
      ? rollUpStatus(own, [own, ...dependent])
      : rollupStatusOf(task, own),
  };
}

function currentRootStatuses(tasks: Task[]): TaskStatus[] {
  const byParent = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const siblings = byParent.get(task.parentId) ?? [];
    siblings.push(task);
    byParent.set(task.parentId, siblings);
  }
  const subtreeStatus = new Map<string, TaskStatus>();
  const visit = (task: Task): TaskStatus => {
    const children = byParent.get(task.id) ?? [];
    for (const child of children) visit(child);
    const status = statusWithDependents(task, children, subtreeStatus).subtree;
    subtreeStatus.set(task.id, status);
    return status;
  };
  return (byParent.get(null) ?? []).map(visit);
}

interface RolledTasks {
  tasks: Task[];
  changedCount: number;
}

/**
 * Rewrites every group's status from its children, deepest first. Only rows
 * that change are written, so a second tick is a no-op.
 */
async function rollUp(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  events: BoardEvent[],
): Promise<RolledTasks> {
  const byParent = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const siblings = byParent.get(task.parentId) ?? [];
    siblings.push(task);
    byParent.set(task.parentId, siblings);
  }

  const next = new Map<string, { status: TaskStatus; cost: Cost }>();
  const subtreeStatus = new Map<string, TaskStatus>();
  let changedCount = 0;

  const visit = (task: Task): Cost => {
    const children = byParent.get(task.id) ?? [];
    if (children.length === 0) {
      const cost = leafCost(task);
      next.set(task.id, { status: task.status, cost });
      subtreeStatus.set(task.id, rollupStatusOf(task));
      return cost;
    }
    /*
     * Only the status is rewritten. A row's cost columns are that task's own
     * charges; readers sum subtrees.
     */
    const own = leafCost(task);
    let cost = own;
    for (const child of children) cost = addCost(cost, visit(child));
    const status = statusWithDependents(task, children, subtreeStatus);
    subtreeStatus.set(task.id, status.subtree);
    next.set(task.id, {
      status: status.own,
      cost: own,
    });
    return cost;
  };

  /* Walked for its writes, not for a total. */
  for (const root of byParent.get(null) ?? []) visit(root);

  const updated: Task[] = [];
  for (const task of tasks) {
    const computed = next.get(task.id);
    if (!computed) {
      updated.push(task);
      continue;
    }
    const statusChanged = computed.status !== task.status;
    const costChanged =
      computed.cost.measured !== Number(task.costMeasuredUsd)
      || computed.cost.estimated !== Number(task.costEstimatedUsd)
      || computed.cost.assumed !== Number(task.costAssumedUsd);
    if (!statusChanged && !costChanged) {
      updated.push(task);
      continue;
    }
    const [row] = await tx
      .update(swarmTasks)
      .set({
        status: computed.status,
        costMeasuredUsd: String(computed.cost.measured),
        costEstimatedUsd: String(computed.cost.estimated),
        costAssumedUsd: String(computed.cost.assumed),
        updatedAt: new Date(),
      })
      .where(eq(swarmTasks.id, task.id))
      .returning();
    updated.push(row ?? task);
    if (statusChanged) {
      changedCount += 1;
      await tx.insert(swarmTaskEvents).values({
        taskId: task.id,
        kind: "status_changed",
        fromStatus: task.status,
        toStatus: computed.status,
      });
      events.push({
        type: "swarm_task_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        taskId: task.id,
        status: computed.status,
      });
    }
  }

  /**
   * The swarm's spend is not written here: the ledger adds each run's charge
   * as it ends, including planner and resolver turns that belong to no node.
   */
  return { tasks: updated, changedCount };
}

/* Step 1b: tell the planner when the money is nearly gone. */

/**
 * Queues one notice when less than one more run is left of the budget, so the
 * planner can choose what to spend it on. Once per budget; raising the budget
 * clears the latch.
 */
async function warnLowBudget(tx: Tx, swarm: typeof swarms.$inferSelect, now: Date): Promise<void> {
  if (swarm.budgetWarnedAt) return;
  if (swarm.status === "cancelled" || swarm.status === "done" || swarm.status === "draft") return;
  const perRun = await observedAverageRunCost(tx as unknown as Db, swarm);
  if (!budgetIsLow(swarm, perRun)) return;

  const cap = Number(swarm.budgetUsd);
  const spent = enforcedSpend(spendOf(swarm));
  await tx.insert(swarmMessages).values({
    swarmId: swarm.id,
    source: "system",
    text: [
      `This swarm has spent ${money(spent)} of its ${money(cap)} budget, which leaves less than one more run.`,
      "Decide what the rest is worth spending on: finish what is closest to done, cancel what no longer matters, and say what is left undone in your write-up.",
      "Nothing running is stopped. When the budget is gone the swarm stops starting new work, and a person can raise it.",
    ].join(" "),
  });
  await tx.update(swarms).set({ budgetWarnedAt: now, updatedAt: now }).where(eq(swarms.id, swarm.id));
  swarm.budgetWarnedAt = now;
}

/* Step 2: fold what the planner has not heard into one wake message. */

/**
 * Restarts the planner when its last run died before its agent started or hit
 * a usage limit, with the failed run's own prompt, so the latches on the
 * leaves it was told about stay true. Bounded by MAX_SANDBOX_RESTARTS, and
 * only while the swarm is being worked.
 */
async function restartInterruptedPlanner(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  deps: SwarmTickDeps,
  refusals: ComputeRefusal[],
  events: BoardEvent[],
  now: Date,
): Promise<string | null> {
  /*
   * A restart carries no news, so it never puts a planner on an ended swarm.
   * A swarm paused on plan hours counts as being worked.
   */
  if (
    swarm.status !== "planning" &&
    swarm.status !== "running" &&
    swarm.status !== "blocked" &&
    !pausedOnPlanLimit(swarm)
  ) {
    return null;
  }

  const recent = await tx
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      error: agentRuns.error,
      prompt: agentRuns.prompt,
      agentProfileId: agentRuns.agentProfileId,
      startedBy: agentRuns.startedBy,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner")))
    .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id))
    .limit(Math.max(MAX_SANDBOX_RESTARTS, MAX_USAGE_LIMIT_WAITS) + 1);
  const latest = recent[0];
  if (!latest) return null;
  const limited = limitedRun(latest);
  if (limited) {
    // A plan limit pause is lifted by the spawn door.
    if (pausedOnPlanLimit(swarm)) return null;
    if (trailingCount(recent, limitedRun) > MAX_USAGE_LIMIT_WAITS) return null;
  } else {
    if (!failedBeforeAgentStarted(latest)) return null;
    if (trailingCount(recent, failedBeforeAgentStarted) > MAX_SANDBOX_RESTARTS) return null;
  }

  /* A wake replayed after a limit also carries what people sent during the pause. */
  const waiting =
    limited && latest.prompt
      ? await tx
          .select({ id: swarmMessages.id, text: swarmMessages.text, source: swarmMessages.source })
          .from(swarmMessages)
          .where(and(eq(swarmMessages.swarmId, swarm.id), isNull(swarmMessages.taskId), eq(swarmMessages.status, "queued")))
          .orderBy(asc(swarmMessages.createdAt))
      : [];
  const prompt =
    waiting.length > 0
      ? `${latest.prompt}\n\n${plannerWakeMessage(
          waiting.map((message) =>
            message.source === "system" ? { kind: "notice" as const, text: message.text } : { kind: "message" as const, text: message.text },
          ),
        )}`
      : latest.prompt;

  const profileId = (await plannerProfileFor(tx, swarm)) ?? latest.agentProfileId;
  if (!profileId) return null;
  const started = await deps.startRun(tx, {
    type: "swarm",
    swarmId: swarm.id,
    role: "planner",
    agentProfileId: profileId,
    prompt,
    executor: "server",
    startedBy: latest.startedBy,
  });
  if (started !== "busy" && started !== "gone" && started !== SWARM_FULL && "outOfCompute" in started) {
    refusals.push({ refusal: started.outOfCompute, cap: started.cap ?? "plan" });
    return null;
  }
  if (started === "busy" || started === "gone" || started === SWARM_FULL) return null;
  await resumeFromPlanLimit(tx, swarm, events, now);
  /*
   * The messages the failed run carried become this run's, or the wake would
   * hand them over twice.
   */
  await tx
    .update(swarmMessages)
    .set({ runId: started.id })
    .where(and(eq(swarmMessages.runId, latest.id), eq(swarmMessages.status, "sent")));
  if (waiting.length > 0) {
    await tx
      .update(swarmMessages)
      .set({ status: "sent", runId: started.id, sentAt: now })
      .where(inArray(swarmMessages.id, waiting.map((message) => message.id)));
  }
  /*
   * So do the leaves it was told about, or PLANNER_NOT_TOLD would read them
   * as lost. Not counted as a re-tell.
   */
  const moved = await tx
    .update(swarmTasks)
    .set({ flags: sql`${swarmTasks.flags} || jsonb_build_object('plannerToldBy', ${started.id}::text)` })
    .where(and(eq(swarmTasks.swarmId, swarm.id), sql`${swarmTasks.flags} ->> 'plannerToldBy' = ${latest.id}::text`))
    .returning({ id: swarmTasks.id });
  for (const task of moved) {
    await tx.insert(swarmTaskEvents).values([
      {
        taskId: task.id,
        kind: "review_interrupted",
        runId: latest.id,
        detail: { note: "The planner reviewing this could not start, so it is being started again." },
      },
      {
        taskId: task.id,
        kind: "review_requested",
        runId: started.id,
        detail: { note: "The planner was started again with this to decide." },
      },
    ]);
  }
  return started.id;
}

function isTold(flags: Record<string, unknown>): boolean {
  return typeof flags.plannerToldAt === "string" && flags.plannerToldAt !== "";
}

function retellCount(flags: Record<string, unknown>): number {
  const value = flags.plannerRetells;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * The wake started a planner run, recorded news for a held planner, or
 * refused a held planner another turn.
 */
type PlannerWoken =
  | { kind: "started"; runId: string }
  | { kind: "live"; runId: string; wake: LiveWake }
  | { kind: "close"; runId: string }
  | { kind: "elsewhere"; runId: string };

/**
 * Everything waiting for the planner becomes one message and one turn. Held
 * while a planner is mid turn; the turn's end enqueues the tick that
 * delivers.
 */
async function deliverPlannerWake(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  deps: SwarmTickDeps,
  now: Date,
  refusals: ComputeRefusal[],
  events: BoardEvent[],
): Promise<PlannerWoken | null> {
  /*
   * A swarm paused on plan hours still gets its wake: asking again is how it
   * notices the hours came back.
   */
  if ((swarm.status === "paused" && !pausedOnPlanLimit(swarm)) || swarm.status === "cancelled" || swarm.status === "draft") {
    return null;
  }

  const [activePlanner] = await tx
    .select({ id: agentRuns.id, ownerId: agentRuns.ownerId, ownerHeartbeatAt: agentRuns.ownerHeartbeatAt })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.swarmId, swarm.id),
        eq(agentRuns.role, "planner"),
        inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
      ),
    )
    .limit(1);
  /*
   * A planner held between turns in this process hears the wake in its
   * session. One held by another live server is reported for tickSwarm to
   * hand over.
   */
  const held = activePlanner ? deps.liveInputs?.get(activePlanner.id) : undefined;
  const hearsLive = activePlanner !== undefined && held !== undefined && held.waiting?.() === true;
  if (activePlanner && !hearsLive) {
    const heldElsewhere =
      held === undefined
      && activePlanner.ownerId !== null
      && activePlanner.ownerId !== deps.instanceId
      && activePlanner.ownerHeartbeatAt !== null
      && activePlanner.ownerHeartbeatAt.getTime() > Date.now() - RUN_LEASE_MS;
    return heldElsewhere ? { kind: "elsewhere", runId: activePlanner.id } : null;
  }

  /*
   * Messages handed to a planner that failed or was stopped go back in the
   * queue. Done here because every terminal path passes through a tick.
   */
  await tx
    .update(swarmMessages)
    .set({ status: "queued", sentAt: null })
    .where(
      and(
        eq(swarmMessages.swarmId, swarm.id),
        isNull(swarmMessages.taskId),
        eq(swarmMessages.status, "sent"),
        sql`exists (
          select 1 from ${agentRuns}
          where ${agentRuns.id} = ${swarmMessages.runId}
            and ${agentRuns.role} = 'planner'
            and ${agentRuns.status} in ('failed', 'cancelled')
        )`,
      ),
    );

  const pending = await tx
    .select()
    .from(swarmMessages)
    .where(
      and(
        eq(swarmMessages.swarmId, swarm.id),
        isNull(swarmMessages.taskId),
        eq(swarmMessages.status, "queued"),
      ),
    )
    .orderBy(asc(swarmMessages.createdAt));

  /**
   * News is a leaf that reported (still "working" until the planner decides,
   * so status alone cannot find it) or a leaf that failed. Leaves only: a
   * group's status is this tick's own rollup.
   */
  const reported = await tx
    .select()
    .from(swarmTasks)
    .where(
      and(
        eq(swarmTasks.swarmId, swarm.id),
        eq(swarmTasks.nodeType, "leaf"),
        sql`(${swarmTasks.report} is not null or ${swarmTasks.status} = 'failed')`,
        sql`${swarmTasks.status} <> 'cancelled'`,
        PLANNER_NOT_TOLD,
      ),
    )
    .orderBy(asc(swarmTasks.position));

  /**
   * Not while the agent that reported is still running: report is a tool
   * call, and the worker may go on committing.
   */
  const stillWorking = new Set(
    (
      await tx
        .select({ taskId: agentRuns.swarmTaskId })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    )
      .map((row) => row.taskId)
      .filter((id): id is string => id !== null),
  );
  const news = reported.filter((task) => !stillWorking.has(task.id));

  /*
   * How each earlier reviewer ended: stopped by a person, failed, or finished
   * without deciding.
   */
  const toldBy = news
    .map((task) => (isTold(task.flags) && typeof task.flags.plannerToldBy === "string" ? task.flags.plannerToldBy : null))
    .filter((id): id is string => id !== null);
  const earlierRuns = [...toldBy, ...pending.map((message) => message.runId).filter((id): id is string => id !== null)];
  const endedAs = new Map(
    earlierRuns.length === 0
      ? []
      : (
          await tx
            .select({ id: agentRuns.id, status: agentRuns.status })
            .from(agentRuns)
            .where(inArray(agentRuns.id, [...new Set(earlierRuns)]))
        ).map((row) => [row.id, row.status] as const),
  );

  /*
   * News whose planner a person stopped never wakes a planner by itself, or
   * the planner could not be stopped. It rides along with the next wake.
   */
  const stoppedBy = (runId: unknown) => typeof runId === "string" && endedAs.get(runId) === "cancelled";
  const wakes = news.some((task) => !(isTold(task.flags) && stoppedBy(task.flags.plannerToldBy)));

  /*
   * A message back from a failed planner wakes the next one only a bounded
   * number of times.
   */
  const failedStreak = pending.some((message) => message.runId !== null && endedAs.get(message.runId) === "failed")
    ? await failedPlannerStreak(tx, swarm.id)
    : 0;
  const messageWakes = pending.some((message) => {
    if (message.runId === null) return true;
    const ended = endedAs.get(message.runId);
    if (ended === "cancelled") return false;
    if (ended === "failed") return failedStreak < MAX_PLANNER_RETELLS;
    return true;
  });

  if (!messageWakes && !wakes) return null;

  const profileId = await plannerProfileFor(tx, swarm);
  // No planner agent set: the messages stay queued until one is.
  if (!profileId) return null;

  /* A leaf the last planner turn left undecided is said so in Bento's own words. */
  const undecided = news.filter(
    (task) =>
      isTold(task.flags) &&
      typeof task.flags.plannerToldBy === "string" &&
      endedAs.get(task.flags.plannerToldBy) === "succeeded",
  );

  const items: PlannerWakeItem[] = [
    ...news.map((task) => ({
      kind: "task" as const,
      taskId: task.id,
      title: task.title,
      status: task.status,
      report: task.report,
    })),
    ...pending.map((message) =>
      message.source === "system"
        ? ({ kind: "notice" as const, text: message.text })
        : ({ kind: "message" as const, text: message.text }),
    ),
    ...undecided.map((task) => ({
      kind: "notice" as const,
      text: `Your last turn ended without accepting or rejecting task ${task.id}, so it is still waiting on your decision. Accept it, reject it with a reason, cancel it, or ask a person about it with ask_user.`,
    })),
  ];

  let runId: string;
  if (hearsLive && activePlanner) {
    /*
     * Another turn of a held planner is paid for like a new run, so it is
     * refused for the same reasons. Its news stays for whatever starts next.
     */
    const refused = await deps.checkCompute?.(tx, swarm.id);
    if (refused) {
      refusals.push({ refusal: refused.outOfCompute, cap: refused.cap ?? "plan" });
      return { kind: "close", runId: activePlanner.id };
    }
    await resumeFromPlanLimit(tx, swarm, events, now);
    runId = activePlanner.id;
  } else {
    const started = await deps.startRun(tx, {
      type: "swarm",
      swarmId: swarm.id,
      role: "planner",
      agentProfileId: profileId,
      prompt: plannerWakeMessage(items),
      // A project on a runner cannot have swarms.
      executor: "server",
      // The person whose message woke it, so their MCP connections apply.
      // Null when the tree woke it.
      startedBy: pending[0]?.userId ?? null,
    });
    // SWARM_FULL is folded in so the wake stays held instead of being stamped
    // as delivered.
    if (started !== "busy" && started !== "gone" && started !== SWARM_FULL && "outOfCompute" in started) {
      refusals.push({ refusal: started.outOfCompute, cap: started.cap ?? "plan" });
      return null;
    }
    if (started === "busy" || started === "gone" || started === SWARM_FULL) return null;
    await resumeFromPlanLimit(tx, swarm, events, now);
    runId = started.id;
  }

  const undo: LiveWake["undo"] = {
    messages: pending.map((message) => ({ id: message.id, runId: message.runId })),
    tasks: news.map((task) => ({ id: task.id, flags: task.flags })),
    eventIds: [],
  };
  for (const message of pending) {
    await tx
      .update(swarmMessages)
      .set({ status: "sent", runId, sentAt: now })
      .where(eq(swarmMessages.id, message.id));
  }
  for (const task of news) {
    /*
     * A leaf that already carries a latch is being handed over again, which
     * its log says first.
     */
    const previousReviewer = typeof task.flags.plannerToldBy === "string" ? task.flags.plannerToldBy : null;
    const retold = previousReviewer !== null && isTold(task.flags);
    if (retold) {
      const [interrupted] = await tx
        .insert(swarmTaskEvents)
        .values({
          taskId: task.id,
          kind: "review_interrupted",
          runId: previousReviewer,
          detail: {
            note:
              endedAs.get(previousReviewer) === "succeeded"
                ? "The planner reviewing this finished its turn without deciding, so it is being handed over again."
                : "The planner reviewing this ended before it decided, so a new planner is reviewing it.",
          },
        })
        .returning({ id: swarmTaskEvents.id });
      if (interrupted) undo.eventIds.push(interrupted.id);
    }
    await tx
      .update(swarmTasks)
      // Which run was told as well as when, for PLANNER_NOT_TOLD. A re-tell
      // is counted.
      .set({
        flags: {
          ...task.flags,
          plannerToldAt: now.toISOString(),
          plannerToldBy: runId,
          ...(retold ? { plannerRetells: retellCount(task.flags) + 1 } : {}),
        },
      })
      .where(eq(swarmTasks.id, task.id));
    /*
     * The handover on the node's own log, so a worker waiting on a planner
     * does not look abandoned.
     */
    const [requested] = await tx
      .insert(swarmTaskEvents)
      .values({
        taskId: task.id,
        kind: "review_requested",
        runId,
        detail: {
          note:
            task.status === "failed"
              ? "The planner was handed this failure to decide what happens next."
              : "The planner was handed this report to accept or send back.",
        },
      })
      .returning({ id: swarmTaskEvents.id });
    if (requested) undo.eventIds.push(requested.id);
  }
  if (hearsLive) return { kind: "live", runId, wake: { runId, text: plannerWakeMessage(items), undo } };
  return { kind: "started", runId };
}

/**
 * Undoes a live wake the held planner could not take: messages back to
 * queued, latches and handover lines removed. Each write is guarded on the
 * run this wake named.
 */
async function undoLiveWake(ctx: AppContext, wake: LiveWake): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    for (const message of wake.undo.messages) {
      await tx
        .update(swarmMessages)
        .set({ status: "queued", runId: message.runId, sentAt: null })
        .where(and(eq(swarmMessages.id, message.id), eq(swarmMessages.runId, wake.runId), eq(swarmMessages.status, "sent")));
    }
    for (const task of wake.undo.tasks) {
      await tx
        .update(swarmTasks)
        .set({ flags: task.flags })
        .where(and(eq(swarmTasks.id, task.id), sql`${swarmTasks.flags}->>'plannerToldBy' = ${wake.runId}`));
    }
    if (wake.undo.eventIds.length > 0) {
      await tx.delete(swarmTaskEvents).where(inArray(swarmTaskEvents.id, wake.undo.eventIds));
    }
  });
}

async function failedPlannerStreak(tx: Tx, swarmId: string): Promise<number> {
  const recent = await tx
    .select({ status: agentRuns.status })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmId, swarmId), eq(agentRuns.role, "planner")))
    .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id))
    .limit(MAX_PLANNER_RETELLS + 1);
  let streak = 0;
  for (const run of recent) {
    if (run.status !== "failed") break;
    streak += 1;
  }
  return streak;
}

/**
 * Raises attention on a leaf whose report has been handed over as often as
 * allowed and is still undecided, so the board says a person has to act. Once
 * per leaf.
 */
async function flagUndecidedLeaves(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  if (swarmIsOver(swarm.status) || swarm.status === "draft") return;
  const stuck = await tx
    .update(swarmTasks)
    .set({ attention: "failed", updatedAt: now })
    .where(and(eq(swarmTasks.swarmId, swarm.id), PLANNER_RETELLS_EXHAUSTED))
    .returning({ id: swarmTasks.id, flags: swarmTasks.flags });
  for (const row of stuck) {
    await tx.insert(swarmTaskEvents).values({
      taskId: row.id,
      kind: "attention_raised",
      detail: {
        reason: "planner_undecided",
        retells: retellCount(row.flags),
        note: "The planner was handed this report several times and never accepted or rejected it. Accept, retry, or cancel it.",
      },
    });
    const task = tasks.find((candidate) => candidate.id === row.id);
    if (task) task.attention = "failed";
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: row.id,
      status: "working",
    });
  }
}

/** A weekly limit resets within seven days. */
const USAGE_LIMIT_LOOKBACK_MS = 8 * 86_400_000;

function pausedOnUsageLimit(swarm: typeof swarms.$inferSelect): boolean {
  return swarm.status === "paused" && swarm.pausedReason === "usage_limit";
}

/**
 * Pauses the swarm until the reset its agents' limit printed, and restores
 * the interrupted status once it has passed. Only failures after pausedUntil
 * count.
 */
async function holdForUsageLimit(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  if (pausedOnUsageLimit(swarm)) {
    if (swarm.pausedUntil && swarm.pausedUntil.getTime() > now.getTime()) return;
    const status = swarm.pausedFrom ?? "running";
    await tx
      .update(swarms)
      .set({ status, pausedReason: null, pausedFrom: null, updatedAt: now })
      .where(and(eq(swarms.id, swarm.id), eq(swarms.status, "paused"), eq(swarms.pausedReason, "usage_limit")));
    swarm.status = status;
    swarm.pausedReason = null;
    swarm.pausedFrom = null;
    events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status });
    return;
  }
  if (swarm.status !== "planning" && swarm.status !== "running" && swarm.status !== "blocked") return;
  const from = swarm.status;

  const since = Math.max(swarm.pausedUntil?.getTime() ?? 0, now.getTime() - USAGE_LIMIT_LOOKBACK_MS);
  const failures = await tx
    .select({ error: agentRuns.error, endedAt: agentRuns.endedAt })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.swarmId, swarm.id),
        sql`${agentRuns.queuedAt} > ${new Date(now.getTime() - USAGE_LIMIT_LOOKBACK_MS)}`,
        eq(agentRuns.status, "failed"),
        sql`${agentRuns.endedAt} > ${new Date(since)}`,
      ),
    );
  let until: Date | null = null;
  for (const failure of failures) {
    const resetsAt = failure.endedAt ? usageLimitResetsAt(failure.error, failure.endedAt) : null;
    if (resetsAt && resetsAt.getTime() > now.getTime() && (!until || resetsAt > until)) until = resetsAt;
  }
  if (!until) return;

  await tx
    .update(swarms)
    .set({ status: "paused", pausedReason: "usage_limit", pausedUntil: until, pausedFrom: from, updatedAt: now })
    .where(eq(swarms.id, swarm.id));
  swarm.status = "paused";
  swarm.pausedReason = "usage_limit";
  swarm.pausedUntil = until;
  swarm.pausedFrom = from;
  events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status: "paused" });
}

function pausedOnPlanLimit(swarm: typeof swarms.$inferSelect): boolean {
  return swarm.status === "paused" && swarm.pausedReason === "plan_limit";
}

/**
 * Takes a swarm out of a plan limit pause once a planner or resolver started;
 * the spawn step does this for workers.
 */
async function resumeFromPlanLimit(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  if (!pausedOnPlanLimit(swarm)) return;
  await tx
    .update(swarms)
    .set({ status: "running", pausedReason: null, updatedAt: now })
    .where(and(eq(swarms.id, swarm.id), eq(swarms.status, "paused"), eq(swarms.pausedReason, "plan_limit")));
  swarm.status = "running";
  swarm.pausedReason = null;
  events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status: "running" });
}

/**
 * Tells the planner about open leaves once the swarm is otherwise idle. Open
 * means not approved, so the tick never starts one itself. Once per leaf.
 */
async function noticeIdleOpenLeaves(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  now: Date,
): Promise<void> {
  if (swarm.status !== "running" && swarm.status !== "blocked") return;
  const open = tasks.filter(
    (task) =>
      task.nodeType === "leaf" &&
      task.status === "open" &&
      task.attention === null &&
      typeof task.flags[OPEN_NOTICED_FLAG] !== "string",
  );
  if (open.length === 0) return;
  if (
    tasks.some(
      (task) =>
        task.nodeType === "leaf" &&
        (task.status === "assigned" || task.status === "working" || task.status === "landed"),
    )
  ) {
    return;
  }
  if (await swarmHasActiveRun(tx as unknown as Db, swarm.id)) return;
  const [landing] = await tx
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), inArray(swarmLandings.status, ["queued", "landing", "conflicted"])))
    .limit(1);
  if (landing) return;

  await tx.insert(swarmMessages).values({
    swarmId: swarm.id,
    source: "system",
    text: [
      `Nothing in this swarm is running, and ${open.length === 1 ? "this task is" : "these tasks are"} still open, so no agent will start on ${open.length === 1 ? "it" : "them"} until you assign ${open.length === 1 ? "it" : "them"}:`,
      ...open.map((task) => `Task ${task.id}, titled:\n${quoteUntrusted(task.title)}`),
      "Assign the ones that should run now, cancel the ones that should not, or ask_user if a person has to decide. Anything you leave open stays open.",
    ].join("\n"),
  });
  for (const task of open) {
    const flags = { ...task.flags, [OPEN_NOTICED_FLAG]: now.toISOString() };
    await tx.update(swarmTasks).set({ flags }).where(eq(swarmTasks.id, task.id));
    task.flags = flags;
  }
}

const OPEN_NOTICED_FLAG = "openNoticedAt";

async function plannerProfileFor(_tx: Tx, swarm: typeof swarms.$inferSelect): Promise<string | null> {
  return swarm.plannerProfileId;
}

async function workerProfileFor(_tx: Tx, swarm: typeof swarms.$inferSelect): Promise<string | null> {
  return swarm.workerProfileId;
}

/* Step 3: spawn workers on ready leaves. */

interface SpawnResult {
  runIds: string[];
  refusal: string | null;
  cap: "plan" | "budget" | null;
}

interface ComputeRefusal {
  refusal: string;
  cap: "plan" | "budget";
}

/**
 * Folds the other roles' refusals into the spawn step's answer, for a swarm
 * that spawns at all. The worker's own refusal comes first.
 */
function withRefusals(swarm: typeof swarms.$inferSelect, spawned: SpawnResult, refusals: ComputeRefusal[]): SpawnResult {
  if (spawned.refusal || refusals.length === 0 || !spawnsFrom(swarm)) return spawned;
  const first = refusals.find((refusal) => refusal.cap === "budget") ?? refusals[0]!;
  return { ...spawned, refusal: first.refusal, cap: first.cap };
}

/**
 * The states a swarm spawns from. The stalled ones are included because
 * trying the spawn is how a lifted ceiling is noticed; the watchdog re-ticks
 * them.
 */
function spawnsFrom(swarm: typeof swarms.$inferSelect): boolean {
  if (swarm.status === "running" || swarm.status === "blocked") return true;
  /* Both ceiling endings reopen when a person raises the ceiling. */
  if (swarm.status === "budget_exhausted" || swarm.status === "timed_out") return true;
  return swarm.status === "paused" && swarm.pausedReason === "plan_limit";
}

/**
 * The sentence a ceiling wrote on a leaf it refused to start. Removed, not
 * nulled: the drawer lists every flag key.
 */
function hasSpawnRefusal(flags: unknown): boolean {
  return typeof flags === "object" && flags !== null && "spawnRefusal" in flags;
}

function withoutSpawnRefusal(flags: unknown): Record<string, unknown> {
  const { spawnRefusal: _dropped, ...rest } = (flags ?? {}) as Record<string, unknown>;
  return rest;
}

export function leafAncestorsDone(task: Task, byId: Map<string, Task>): boolean {
  const seen = new Set<string>([task.id]);
  let current = task;
  while (current.parentId) {
    const parentId = current.parentId;
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) return false;
    if (current.parentRelation === "depends_on" && parent.status !== "done") return false;
    current = parent;
  }
  return true;
}

/**
 * Puts an agent on every ready leaf. The ceiling is counted by startRunIfIdle
 * under the swarm's lock, not here. A plan limit stops the loop and is
 * written on the leaf rather than failing the tick.
 */
async function spawnWorkers(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  deps: SwarmTickDeps,
  events: BoardEvent[],
  now: Date,
): Promise<SpawnResult> {
  const runIds: string[] = [];
  /** Only a swarm somebody started, or one stalled on a ceiling (see spawnsFrom). */
  if (!spawnsFrom(swarm)) return { runIds, refusal: null, cap: null };

  /*
   * Delegated plan nodes first, so the leaves a sub planner writes are picked
   * up sooner.
   */
  const delegated = await spawnSubPlanners(tx, swarm, tasks, deps, events, now);
  runIds.push(...delegated.runIds);
  /* A sub planner's refusal is reported only when no leaf reports one. */
  const quiet: SpawnResult = delegated.refusal
    ? { runIds, refusal: delegated.refusal.refusal, cap: delegated.refusal.cap }
    : { runIds, refusal: null, cap: null };

  const byId = new Map(tasks.map((task) => [task.id, task]));
  const ready = tasks.filter(
    (task) => task.nodeType === "leaf" && task.status === "assigned" &&
      !(task.flags as { startingOver?: boolean }).startingOver &&
      !isDocumentAssembly(task) && leafAncestorsDone(task, byId),
  );
  if (ready.length === 0) {
    if (runIds.length > 0) await leaveStall(tx, swarm, events, now);
    return quiet;
  }

  const swarmWorker = await workerProfileFor(tx, swarm);

  for (const task of ready) {
    /* The agent a person chose for this leaf, or the swarm's. */
    const profileId = task.agentProfileId ?? swarmWorker;
    /* No agent to run this leaf as: it keeps its place, and its siblings still start. */
    if (!profileId) continue;
    const started = await deps.startRun(tx, {
      type: "swarm",
      swarmId: swarm.id,
      swarmTaskId: task.id,
      /* The final check runs as a judge, which the executor reads to pick its prompt. */
      role: isFinalCheck(task) ? "judge" : "worker",
      agentProfileId: profileId,
      prompt: "",
      executor: "server",
      startedBy: swarm.startedBy,
    });
    /* The swarm is full, so stop. "busy" is about one leaf only. */
    if (started === SWARM_FULL) break;
    // Its siblings are still this tick's to start.
    if (started === "busy") continue;
    // The swarm row is gone.
    if (started === "gone") break;
    if ("outOfCompute" in started) {
      /* Which ceiling it was, said on the leaf. */
      const attention = started.cap === "budget" ? "budget" : "plan_limit";
      await tx
        .update(swarmTasks)
        .set({
          attention,
          flags: { ...task.flags, spawnRefusal: started.outOfCompute },
          updatedAt: now,
        })
        .where(eq(swarmTasks.id, task.id));
      await tx.insert(swarmTaskEvents).values({
        taskId: task.id,
        kind: "attention_raised",
        detail: { reason: started.outOfCompute, cap: started.cap ?? "plan" },
      });
      task.attention = attention;
      events.push({
        type: "swarm_task_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        taskId: task.id,
        status: task.status,
      });
      return { runIds, refusal: started.outOfCompute, cap: started.cap ?? "plan" };
    }

    await tx
      .update(swarmTasks)
      .set({
        status: "working",
        assignedRunId: started.id,
        /*
         * A leaf that just started loses the ceiling's mark and its sentence,
         * and only those.
         */
        ...(task.attention === "budget" || task.attention === "plan_limit" ? { attention: null } : {}),
        ...(hasSpawnRefusal(task.flags) ? { flags: withoutSpawnRefusal(task.flags) } : {}),
        startedAt: task.startedAt ?? now,
        updatedAt: now,
      })
      .where(eq(swarmTasks.id, task.id));
    await tx.insert(swarmTaskEvents).values({
      taskId: task.id,
      kind: "assigned",
      fromStatus: task.status,
      toStatus: "working",
      runId: started.id,
    });
    task.status = "working";
    if (task.attention === "budget" || task.attention === "plan_limit") task.attention = null;
    if (hasSpawnRefusal(task.flags)) task.flags = withoutSpawnRefusal(task.flags);
    runIds.push(started.id);
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "working",
    });
  }

  /**
   * Written here because step five never recomputes a swarm out of a state a
   * person or a ceiling put it in.
   */
  if (runIds.length > 0) await leaveStall(tx, swarm, events, now);
  return quiet;
}

async function leaveStall(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  if (swarm.status === "running" || swarm.status === "blocked") return;
  await tx
    .update(swarms)
    .set({ status: "running", pausedReason: null, updatedAt: now })
    .where(eq(swarms.id, swarm.id));
  swarm.status = "running";
  swarm.pausedReason = null;
  events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status: "running" });
}


/**
 * Puts a planner on every delegated plan node, as the swarm's planner agent.
 * The MCP server scopes its tools to the node. A refusal writes nothing on
 * the node.
 */
async function spawnSubPlanners(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  deps: SwarmTickDeps,
  events: BoardEvent[],
  now: Date,
): Promise<{ runIds: string[]; refusal: ComputeRefusal | null }> {
  const handed = tasks.filter((task) => task.nodeType === "plan" && task.status === "assigned");
  if (handed.length === 0) return { runIds: [], refusal: null };

  const profileId = await plannerProfileFor(tx, swarm);
  // No planner agent set: the node keeps its place.
  if (!profileId) return { runIds: [], refusal: null };

  const runIds: string[] = [];
  for (const task of handed) {
    const started = await deps.startRun(tx, {
      type: "swarm",
      swarmId: swarm.id,
      swarmTaskId: task.id,
      role: "subplanner",
      agentProfileId: profileId,
      prompt: "",
      executor: "server",
      startedBy: swarm.startedBy,
    });
    if (started === SWARM_FULL) break;
    if (started === "busy") continue;
    if (started === "gone") break;
    /* A ceiling refused it; the leaf spawn writes that on a leaf. */
    if ("outOfCompute" in started) {
      return { runIds, refusal: { refusal: started.outOfCompute, cap: started.cap ?? "plan" } };
    }

    await tx
      .update(swarmTasks)
      .set({ status: "working", assignedRunId: started.id, startedAt: task.startedAt ?? now, updatedAt: now })
      .where(eq(swarmTasks.id, task.id));
    await tx.insert(swarmTaskEvents).values({
      taskId: task.id,
      kind: "assigned",
      fromStatus: task.status,
      toStatus: "working",
      runId: started.id,
      detail: { subplanner: true },
    });
    task.status = "working";
    runIds.push(started.id);
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "working",
    });
  }
  return { runIds, refusal: null };
}

/* Step 4: advance the landing queue. */

interface LandingStep {
  landing: { id: string; promoted: boolean } | null;
  resolverRunIds: string[];
}

/**
 * Decides which landing is next and drops rows whose work went away. A
 * conflicted row holds the queue, so every pass puts a resolver on one that
 * has nobody, or fails the leaf when nothing could ever resolve it.
 */
async function advanceLandingQueue(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  deps: SwarmTickDeps,
  events: BoardEvent[],
  now: Date,
  canStartAgents: boolean,
  refusals: ComputeRefusal[],
): Promise<LandingStep> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const resolverRunIds: string[] = [];
  const queue = await tx
    .select()
    .from(swarmLandings)
    .where(eq(swarmLandings.swarmId, swarm.id))
    .orderBy(asc(swarmLandings.position), asc(swarmLandings.createdAt));

  /**
   * A landing stands only while its leaf's acceptance does (see
   * landingStillWanted). Conflicted rows too, since they hold the queue.
   */
  for (const landing of queue) {
    if (landing.status !== "queued" && landing.status !== "conflicted") continue;
    const task = byId.get(landing.taskId);
    if (task && landingStillWanted(task)) continue;
    await tx
      .update(swarmLandings)
      .set({ status: "cancelled", endedAt: now, updatedAt: now })
      .where(eq(swarmLandings.id, landing.id));
    landing.status = "cancelled";
  }

  const inFlight = queue.find((landing) => landing.status === "landing");
  if (inFlight) {
    /*
     * A landing whose job is gone is claimed and sent again past the job's
     * expiry. Running it twice is safe, and it counts as an attempt.
     */
    const stale = inFlight.startedAt !== null && inFlight.startedAt.getTime() <= now.getTime() - LANDING_STALE_MS;
    if (!stale || !deps.startLanding) return { landing: { id: inFlight.id, promoted: false }, resolverRunIds };
    if (inFlight.attempt >= MAX_LANDING_ATTEMPTS) {
      await failStaleLanding(tx, swarm, inFlight, byId.get(inFlight.taskId), events, now);
      return { landing: null, resolverRunIds };
    }
    const [reclaimed] = await tx
      .update(swarmLandings)
      .set({ startedAt: now, attempt: inFlight.attempt + 1, updatedAt: now })
      .where(
        and(
          eq(swarmLandings.id, inFlight.id),
          eq(swarmLandings.status, "landing"),
          eq(swarmLandings.attempt, inFlight.attempt),
        ),
      )
      .returning({ id: swarmLandings.id });
    if (!reclaimed) return { landing: { id: inFlight.id, promoted: false }, resolverRunIds };
    await deps.startLanding(tx, inFlight.id);
    return { landing: { id: inFlight.id, promoted: true }, resolverRunIds };
  }

  const conflicts = queue.filter((landing) => landing.status === "conflicted");
  for (const landing of conflicts) {
    /**
     * A resolver whose sandbox failed before its agent started did not use
     * the conflict's one try.
     */
    if (landing.resolverRunId) {
      const [resolver] = await tx
        .select({ status: agentRuns.status, error: agentRuns.error })
        .from(agentRuns)
        .where(eq(agentRuns.id, landing.resolverRunId))
        .limit(1);
      const task = byId.get(landing.taskId);
      const restarts = resolverRestarts(task?.flags);
      if (resolver && failedBeforeAgentStarted(resolver) && task && restarts < MAX_SANDBOX_RESTARTS) {
        const flags = { ...task.flags, [RESOLVER_RESTARTS_FLAG]: restarts + 1 };
        await tx
          .update(swarmLandings)
          .set({ resolverRunId: null, updatedAt: now })
          .where(and(eq(swarmLandings.id, landing.id), eq(swarmLandings.status, "conflicted")));
        await tx.update(swarmTasks).set({ flags, updatedAt: now }).where(eq(swarmTasks.id, task.id));
        await tx.insert(swarmTaskEvents).values({
          taskId: task.id,
          kind: "note",
          runId: landing.resolverRunId,
          detail: { reason: "sandbox", resolver: "restarting", restart: restarts + 1, of: MAX_SANDBOX_RESTARTS, error: resolver.error },
        });
        task.flags = flags;
        landing.resolverRunId = null;
      } else if (resolver && limitedRun(resolver) && task && !(await limitWaitsSpent(tx, task.id, true))) {
        await tx
          .update(swarmLandings)
          .set({ resolverRunId: null, updatedAt: now })
          .where(and(eq(swarmLandings.id, landing.id), eq(swarmLandings.status, "conflicted")));
        await tx.insert(swarmTaskEvents).values({
          taskId: task.id,
          kind: "note",
          runId: landing.resolverRunId,
          detail: { reason: "usage_limit", resolver: "waiting", error: resolver.error },
        });
        landing.resolverRunId = null;
      }
    }
    /**
     * A conflict with nobody on it must not be left as it is: start a
     * resolver or fail the leaf.
     */
    if (!landing.resolverRunId) {
      // The queue still moves; only starting a resolver waits.
      if (!canStartAgents || pausedOnUsageLimit(swarm)) continue;
      const runId = await startResolver(tx, swarm, landing, byId.get(landing.taskId), deps, events, now, refusals);
      if (runId) resolverRunIds.push(runId);
      continue;
    }
    /**
     * A conflict whose resolver finished is promoted again, or the queue
     * stops for good. The resolver run id stays on the row, so this happens
     * once.
     */
    const [resolver] = await tx
      .select({ status: agentRuns.status })
      .from(agentRuns)
      .where(eq(agentRuns.id, landing.resolverRunId))
      .limit(1);
    if (resolver && (ACTIVE_RUN_STATUSES as readonly string[]).includes(resolver.status)) continue;
    await tx
      .update(swarmLandings)
      .set({ status: "queued", startedAt: null, updatedAt: now })
      .where(eq(swarmLandings.id, landing.id));
    landing.status = "queued";
  }
  /** A conflict still being resolved holds the queue. */
  if (queue.some((landing) => landing.status === "conflicted")) return { landing: null, resolverRunIds };

  /*
   * A landing waiting out a backoff lets the ones behind it go first. The
   * grace covers the two clocks (this host's and the database's).
   */
  const next = queue.find(
    (landing) =>
      landing.status === "queued" &&
      (!landing.notBefore || landing.notBefore.getTime() <= now.getTime() + LANDING_BACKOFF_GRACE_MS),
  );
  // Nothing performs landings in this deployment, so nothing is promoted.
  if (!next || !deps.startLanding) return { landing: null, resolverRunIds };

  await tx
    .update(swarmLandings)
    .set({ status: "landing", startedAt: now, notBefore: null, attempt: next.attempt + 1, updatedAt: now })
    .where(eq(swarmLandings.id, next.id));
  await deps.startLanding(tx, next.id);
  return { landing: { id: next.id, promoted: true }, resolverRunIds };
}

/** The land job's fifteen minute expiry plus five minutes. */
const LANDING_STALE_MS = 20 * 60_000;

const LANDING_BACKOFF_GRACE_MS = 5_000;

const RESOLVER_RESTARTS_FLAG = "resolverRestarts";

function resolverRestarts(flags: unknown): number {
  const value = typeof flags === "object" && flags !== null ? (flags as Record<string, unknown>)[RESOLVER_RESTARTS_FLAG] : 0;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * A landing row stands while its leaf is accepted and in flight, or "landed".
 * A leaf that was retried, marked done, cancelled or failed has moved on.
 */
function landingStillWanted(task: Task): boolean {
  if (task.status === "landed") return true;
  return task.status === "working" && task.flags.accepted === true;
}

/** Fails a landing whose job kept dying. */
async function failStaleLanding(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  landing: typeof swarmLandings.$inferSelect,
  task: Task | undefined,
  events: BoardEvent[],
  now: Date,
): Promise<void> {
  const reason = `the merge queue started this landing ${landing.attempt} times and it never finished.`;
  const [failed] = await tx
    .update(swarmLandings)
    .set({ status: "failed", error: reason, errorCode: "attempts_exhausted", endedAt: now, updatedAt: now })
    .where(and(eq(swarmLandings.id, landing.id), eq(swarmLandings.status, "landing")))
    .returning({ id: swarmLandings.id });
  if (!failed || !task || task.status === "done" || task.status === "cancelled") return;
  await handLeafToPlanner(tx, {
    task,
    status: "failed",
    attention: "failed",
    flags: { landingError: reason, landingErrorCode: "attempts_exhausted" },
    detail: { landingError: reason, landingErrorCode: "attempts_exhausted" },
    now,
  });
  task.status = "failed";
  task.attention = "failed";
  events.push({
    type: "swarm_task_updated",
    projectId: swarm.projectId,
    swarmId: swarm.id,
    taskId: task.id,
    status: "failed",
  });
}

/**
 * Puts a resolver on one conflicted landing and returns the run for the
 * caller to enqueue after commit. No worker agent is permanent, so the leaf
 * fails; "busy" and a plan limit are asked again next tick.
 */
async function startResolver(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  landing: typeof swarmLandings.$inferSelect,
  task: Task | undefined,
  deps: SwarmTickDeps,
  events: BoardEvent[],
  now: Date,
  refusals: ComputeRefusal[],
): Promise<string | null> {
  // A row whose leaf is gone is the cancel sweep's.
  if (!task || task.status === "cancelled") return null;

  const profileId = await workerProfileFor(tx, swarm);
  if (!profileId) {
    const reason =
      "this swarm has no worker agent, so nothing can be put on the conflict. Choose one in the swarm's settings, and the planner can hand this work out again.";
    await tx
      .update(swarmLandings)
      .set({
        status: "failed",
        error: [landing.error, "", reason].filter((line) => line !== null).join("\n"),
        errorCode: "conflict_unresolved",
        endedAt: now,
        updatedAt: now,
      })
      .where(eq(swarmLandings.id, landing.id));
    await handLeafToPlanner(tx, {
      task,
      status: "failed",
      attention: "conflict",
      flags: { landingError: reason, landingErrorCode: "conflict_unresolved" },
      detail: { landingError: reason, landingErrorCode: "conflict_unresolved" },
      now,
    });
    // The in-memory rows too, so this tick's later steps see the conflict
    // gone.
    landing.status = "failed";
    task.status = "failed";
    task.attention = "conflict";
    events.push({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "failed",
    });
    return null;
  }

  const started = await deps.startRun(tx, {
    type: "swarm",
    swarmId: swarm.id,
    swarmTaskId: task.id,
    role: "resolver",
    agentProfileId: profileId,
    prompt: "",
    executor: "server",
    startedBy: swarm.startedBy,
  });
  // SWARM_FULL is asked again next tick, like the rest.
  if (started !== "busy" && started !== "gone" && started !== SWARM_FULL && "outOfCompute" in started) {
    // Asked again next pass, and said on the swarm meanwhile.
    refusals.push({ refusal: started.outOfCompute, cap: started.cap ?? "plan" });
    return null;
  }
  if (started === "busy" || started === "gone" || started === SWARM_FULL) return null;
  await resumeFromPlanLimit(tx, swarm, events, now);

  await tx
    .update(swarmLandings)
    .set({ resolverRunId: started.id, updatedAt: now })
    .where(eq(swarmLandings.id, landing.id));
  await tx.insert(swarmTaskEvents).values({
    taskId: task.id,
    kind: "attention_raised",
    runId: started.id,
    detail: { conflict: landing.error, resolver: "started" },
  });
  landing.resolverRunId = started.id;
  return started.id;
}

/* Step 5: recompute the swarm's own status. */

/**
 * The swarm's status, from its tree. draft, planning, paused and cancelled
 * belong to a person and are never recomputed: a started swarm with only
 * pending leaves looks exactly like one being planned.
 */
export function swarmStatusFrom(
  current: (typeof swarms.$inferSelect)["status"],
  roots: TaskStatus[],
  /** A ceiling's pause may be finished by the tree; a person's may not. */
  pausedReason?: (typeof swarms.$inferSelect)["pausedReason"],
): (typeof swarms.$inferSelect)["status"] {
  if (current === "draft" || current === "planning" || current === "cancelled") {
    return current;
  }
  if (roots.length === 0) return current;
  const rolled = rollUpStatus("open", roots);
  /*
   * A ceiling holds a swarm still, and only a successful spawn takes it out.
   * But nothing is killed for a ceiling, so a tree that finished anyway is
   * done, or its branch would never be pushed.
   */
  if (current === "paused") {
    return pausedReason === "plan_limit" && rolled === "done" ? "done" : current;
  }
  if (current === "budget_exhausted" || current === "timed_out") {
    return rolled === "done" ? "done" : current;
  }
  switch (rolled) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "blocked";
    default:
      return "running";
  }
}

async function recomputeSwarmStatus(
  tx: Tx,
  swarm: typeof swarms.$inferSelect,
  tasks: Task[],
  events: BoardEvent[],
  spawn: SpawnResult,
): Promise<(typeof swarms.$inferSelect)["status"]> {
  /**
   * A ceiling that refused a spawn ends the swarm once nothing is running.
   * Out of plan hours is a pause the watchdog keeps asking about; out of
   * budget is an ending a person reopens.
   */
  if (spawn.refusal) {
    const [active] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
      .limit(1);
    if (!active) {
      const status = spawn.cap === "budget" ? ("budget_exhausted" as const) : ("paused" as const);
      const pausedReason = spawn.cap === "budget" ? ("budget" as const) : ("plan_limit" as const);
      if (swarm.status !== status || swarm.pausedReason !== pausedReason) {
        await tx
          .update(swarms)
          .set({ status, pausedReason, updatedAt: new Date() })
          .where(eq(swarms.id, swarm.id));
        events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status });
      }
      return status;
    }
  }

  // Read the tree as it is now: spawning and the landing queue changed rows
  // since rollUp.
  const roots = currentRootStatuses(tasks);
  const attention = tasks.some((task) => task.attention !== null && task.status !== "cancelled");
  const rolled = swarmStatusFrom(swarm.status, roots, swarm.pausedReason);
  // A leaf waiting on a person turns the whole swarm's headline to blocked.
  const status = attention && rolled === "running" ? "blocked" : rolled;
  if (status === swarm.status) return status;

  await tx
    .update(swarms)
    // A swarm that left a pause carries no pause reason.
    .set({ status, ...(swarm.status === "paused" ? { pausedReason: null } : {}), updatedAt: new Date() })
    .where(eq(swarms.id, swarm.id));
  events.push({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id, status });
  return status;
}

/**
 * Queues a tick for one swarm. Every door uses this: the singleton key makes
 * a burst of events one tick.
 */
export async function enqueueSwarmTick(ctx: AppContext, swarmId: string): Promise<void> {
  // The worker, then the job, in one turn of the lifecycle lock, so a stop
  // cannot land in between.
  await inTurn(ctx.boss, async () => {
    await registerTickWorker(ctx);
    await ctx.boss.send(SWARM_TICK_QUEUE, { swarmId }, { singletonKey: swarmId });
  });
  /**
   * The watchdog is a different worker that outlives the tick worker. Its
   * failure is never this send's.
   */
  await ensureSwarmWatchdog(ctx).catch((err: unknown) => {
    console.warn("could not start the swarm watchdog:", err);
    ctx.analytics?.captureException(err, null, null, { queue: SWARM_TICK_QUEUE });
  });
}

/**
 * Starts the swarm tick worker if this process has not. It polls at the
 * interactive pace, so it runs only while a swarm needs it. One job at a
 * time. Safe to call concurrently.
 */
export async function ensureSwarmTickWorker(ctx: AppContext): Promise<void> {
  await inTurn(ctx.boss, () => registerTickWorker(ctx));
}

async function registerTickWorker(ctx: AppContext): Promise<void> {
  if (tickWorkers.has(ctx.boss)) return;
  tickWorkers.add(ctx.boss);
  try {
    await ctx.boss.work<{ swarmId: string }>(
      SWARM_TICK_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: INTERACTIVE_POLL_SECONDS },
      captureJobErrors(ctx.analytics, SWARM_TICK_QUEUE, async (jobs) => {
        for (const job of jobs) await tickSwarm(ctx, job.data.swarmId);
        // After the tick, which is what settles the last swarm.
        await stopSwarmTickWorkerIfIdle(ctx);
      }),
    );
  } catch (err) {
    tickWorkers.delete(ctx.boss);
    throw err;
  }
}

/**
 * Stops the worker when nothing is left to reconcile. Asked inside the
 * lifecycle turn, so a tick cannot be sent into a queue this is leaving.
 */
export async function stopSwarmTickWorkerIfIdle(ctx: AppContext): Promise<boolean> {
  const stopped = await inTurn(ctx.boss, async () => {
    if (!tickWorkers.has(ctx.boss)) return false;
    if (await hasActiveSwarms(ctx)) return false;
    tickWorkers.delete(ctx.boss);
    await ctx.boss.offWork(SWARM_TICK_QUEUE);
    return true;
  });
  /** A swarm paused on a plan limit keeps the watchdog: it cannot wake itself. */
  if (!(await hasWatchedSwarms(ctx))) {
    await stopSwarmWatchdog(ctx).catch((err: unknown) => {
      console.warn("could not stop the swarm watchdog:", err);
    });
  }
  return stopped;
}

export async function stopSwarmTickWorker(ctx: AppContext): Promise<void> {
  await inTurn(ctx.boss, async () => {
    if (!tickWorkers.has(ctx.boss)) return;
    tickWorkers.delete(ctx.boss);
    await ctx.boss.offWork(SWARM_TICK_QUEUE);
  });
}

/**
 * Every unfinished swarm gets one tick at boot, after run recovery, to put
 * back the jobs that were in flight.
 */
export async function tickAllLiveSwarms(ctx: AppContext): Promise<number> {
  /*
   * The watchdog's list, not the tick worker's: a swarm paused on a plan
   * limit has nothing in flight and still needs the watchdog started.
   */
  const live = await ctx.db.select({ id: swarms.id }).from(swarms).where(WATCHED_SWARMS);
  for (const row of live) await enqueueSwarmTick(ctx, row.id);
  return live.length;
}
