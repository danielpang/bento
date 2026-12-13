import { and, asc, eq, sql } from "drizzle-orm";
import {
  repositories,
  sandboxes,
  swarmLandings,
  swarmTaskEvents,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import { resolveRepositoryCommands } from "@bento/core";
import {
  collectExec,
  repositoryPathIn,
  type RepositoryBundle,
  type SandboxDriver,
  type SandboxHandle,
} from "@bento/sandbox";
import { captureJobErrors } from "../../analytics.js";
import type { AppContext } from "../../context.js";
import { QUEUE_POLL_SECONDS } from "../queue.js";
import { landingPolicyFor, landingMergeMessage, workerBranchName } from "./branches.js";
import { handLeafToPlanner, withoutAcceptance } from "./planner-news.js";
import { landWorkerBranch, landWorkerBundles, type LandOutcome } from "./landing-git.js";

/** "empty" is not a failure: a repository this leaf did not touch is normal. */
type LandFailure = Exclude<Extract<LandOutcome, { ok: false }>, { reason: "empty" }>;
import { SWARM_TICK_QUEUE, enqueueSwarmTick } from "./coordinator.js";
import { queueSwarmTaskSandboxReap } from "../reap-sandbox.js";
import { queueSwarmSlackNotify } from "../slack-notify.js";
import { swarmBranchName, swarmWorkspaceKey } from "./sandbox.js";
import { driverForSandbox } from "../sandbox-driver.js";
import { SandboxGone, wakeSwarmSandbox } from "../hibernate-sandbox.js";
import { enqueueSwarmPush, remoteBranchBundles } from "./remote-branches.js";
import { enqueueTaskStartOver } from "./start-over.js";
import { retryLeaf } from "./task-actions.js";

/**
 * Performs a landing that reached the front of the queue. Running it twice
 * must equal running it once, because the job is retried: the branch moves
 * first (a fast forward that finds repeated work already there), and the row
 * is written second.
 */

/**
 * Stable failure codes for the console and analytics; the row's error
 * sentence is for people.
 */
export const LANDING_FAILURE_CODES = [
  "no_repositories",
  "driver_unavailable",
  "checkout_failed",
  "swarm_sandbox_gone",
  "task_sandbox_gone",
  "transfer_unsupported",
  "wake_failed",
  "attempts_exhausted",
  "conflict_unresolved",
  "checks_failed",
  "checks_unavailable",
  "landing_error",
] as const;
export type LandingFailureCode = (typeof LANDING_FAILURE_CODES)[number];

/** Failures about a machine, not the work. */
export const SANDBOX_LANDING_FAILURES: ReadonlySet<LandingFailureCode> = new Set([
  "driver_unavailable",
  "swarm_sandbox_gone",
  "task_sandbox_gone",
  "transfer_unsupported",
  "wake_failed",
]);

const AUTO_START_OVER_LANDING_FAILURES: ReadonlySet<LandingFailureCode> = new Set(["task_sandbox_gone", "wake_failed"]);

/** Thirty seconds, doubling, at most eight minutes. */
export function landingBackoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 8 * 60_000);
}

export const SWARM_LAND_QUEUE = "swarm.land";

/**
 * How many times a landing is tried before it goes to the planner. Without a
 * count, a refused fast forward retries forever.
 */
export const MAX_LANDING_ATTEMPTS = 5;

/** Keyed by the boss, because tests run many contexts in one process. */
const landWorkers = new WeakSet<object>();

export interface LandingResult {
  landingId: string;
  status: (typeof swarmLandings.$inferSelect)["status"];
  landed: string[];
  resolverRunId: string | null;
  reason: string | null;
}

/**
 * Starts the landing worker on first use. The ordinary poll interval: the
 * coordinator enqueues promptly, and the poll is only the backstop.
 */
export async function ensureLandingWorker(ctx: AppContext): Promise<void> {
  if (landWorkers.has(ctx.boss)) return;
  landWorkers.add(ctx.boss);
  try {
    await ctx.boss.work<{ landingId: string }>(
      SWARM_LAND_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: QUEUE_POLL_SECONDS },
      captureJobErrors(ctx.analytics, SWARM_LAND_QUEUE, async (jobs) => {
        for (const job of jobs) await performLanding(ctx, job.data.landingId);
      }),
    );
  } catch (err) {
    landWorkers.delete(ctx.boss);
    throw err;
  }
}

/**
 * Called after the tick's transaction commits, so the worker reads the row as
 * "landing".
 */
export async function enqueueLanding(ctx: AppContext, landingId: string): Promise<void> {
  await ensureLandingWorker(ctx);
  await ctx.boss.send(SWARM_LAND_QUEUE, { landingId }, { singletonKey: landingId });
}

function worktreeFor(ctx: AppContext, workspaceKey: string, repoName: string): string {
  return ctx.worktrees.worktreePath(workspaceKey, repoName);
}

export async function performLanding(ctx: AppContext, landingId: string): Promise<LandingResult | null> {
  const [landing] = await ctx.db.select().from(swarmLandings).where(eq(swarmLandings.id, landingId)).limit(1);
  if (!landing) return null;
  /**
   * "landing" is the claim, but not an exclusive one: two jobs can carry one
   * row. Every outcome below writes with the expected status in its WHERE
   * clause.
   */
  if (landing.status !== "landing") return null;

  const [task] = await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, landing.taskId)).limit(1);
  const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, landing.swarmId)).limit(1);
  if (!task || !swarm || task.swarmId !== swarm.id) {
    return finish(ctx, landing, "cancelled", "the task this landing was for is gone.");
  }
  if (task.status === "cancelled") {
    return finish(ctx, landing, "cancelled", "the task was withdrawn while its branch waited to land.");
  }

  const repoRows = await ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, swarm.projectId))
    .orderBy(asc(repositories.position));
  if (repoRows.length === 0) {
    return finish(ctx, landing, "failed", "this project spans no repositories, so there is nothing to land.", task, "no_repositories");
  }
  const swarmBranch = swarm.branchName ?? swarmBranchName(swarm.slug);
  const workerBranch = landing.branchName ?? task.branchName ?? workerBranchName(swarmBranch, task.id);
  const policy = landingPolicyFor(task);
  const swarmWorkspace = swarmWorkspaceKey(swarm.id);

  let landingDriver: SandboxDriver | null;
  try {
    landingDriver = await landingDriverFor(ctx, swarm.sandboxId);
  } catch (err) {
    return finish(
      ctx,
      landing,
      "failed",
      err instanceof Error ? err.message : "no driver configured on this server",
      task,
      "driver_unavailable",
    );
  }
  const clone = (landingDriver ?? ctx.drivers.default).workspace === "clone";
  if (!clone) {
    try {
      await ctx.worktrees.ensureAll(
        repoRows.map((repo) => ({ name: repo.name, localPath: repo.localPath, defaultBranch: repo.defaultBranch })),
        swarmWorkspace,
        swarmBranch,
      );
    } catch (error) {
      return finish(ctx, landing, "failed", `the swarm checkout could not be prepared: ${String(error)}`, task, "checkout_failed");
    }
  }

  const landed: string[] = [];
  /** The swarm's head after this landing, per repository it changed. */
  const landedHeads: Record<string, string> = {};
  const problems: { repo: string; outcome: LandFailure }[] = [];
  let remoteHandles: RemoteHandles | null = null;
  if (clone) {
    let found: Awaited<ReturnType<typeof landingSandboxHandles>>;
    try {
      found = await landingSandboxHandles(ctx, swarm, task);
    } catch (err) {
      if (err instanceof LandingWakeFailed) return wakeFailed(ctx, landing, task, err);
      return finish(
        ctx,
        landing,
        "failed",
        err instanceof Error ? err.message : "no driver configured on this server",
        task,
        "driver_unavailable",
      );
    }
    if ("missing" in found) {
      return finish(
        ctx,
        landing,
        "failed",
        found.missing === "swarm"
          ? "the swarm's sandbox is gone, so Bento has no copy of the swarm's branch to land this onto."
          : "this task's sandbox is gone, so Bento cannot read the branch that is waiting to land.",
        task,
        found.missing === "swarm" ? "swarm_sandbox_gone" : "task_sandbox_gone",
      );
    }
    if (!landingDriver?.exportRepository || !landingDriver.importRepository || !found.exportWorker) {
      return finish(
        ctx,
        landing,
        "failed",
        "this sandbox driver cannot transfer a reconciled branch back into the swarm sandbox.",
        task,
        "transfer_unsupported",
      );
    }
    remoteHandles = found;
  }
  for (const repo of repoRows) {
    /**
     * One repository at a time, and the first failure ends the attempt. On
     * retry the ones that landed read as already an ancestor.
     */
    const outcome = remoteHandles
      ? await landSandboxBranch(landingDriver!, remoteHandles.exportWorker!, {
          repoName: repo.name,
          baseBranch: repo.defaultBranch,
          swarmBranch,
          policy,
          mergeMessage: landingMergeMessage(task),
          swarmHandle: remoteHandles.swarm,
        })
      : await landWorkerBranch({
          repoPath: repo.localPath,
          swarmWorktree: worktreeFor(ctx, swarmWorkspace, repo.name),
          swarmBranch,
          workerBranch,
          policy,
          mergeMessage: landingMergeMessage(task),
          landingId: landing.id,
        });
    if (outcome.ok) {
      if (outcome.commits > 0) {
        landed.push(repo.name);
        landedHeads[repo.name] = outcome.head;
      }
      continue;
    }
    // Not a failure: the worker did not touch this repository.
    if (outcome.reason === "empty") continue;
    problems.push({ repo: repo.name, outcome });
    break;
  }

  const problem = problems[0];
  if (!problem) {
    /**
     * Tests run after the fast forward, on the swarm's branch with this leaf
     * on it, and inside the swarm's sandbox.
     */
    const check = await runLandingTests(ctx, swarm, repoRows, task);
    if (check.kind === "failed") return failTests(ctx, landing, task, swarm, check.detail);
    if (check.kind === "unavailable") return finish(ctx, landing, "failed", check.detail, task, "checks_unavailable");
    return succeed(ctx, landing, task, swarm, landed, landedHeads);
  }

  if (problem.outcome.reason === "moved") {
    /**
     * The branch moved or the checkout was locked: back to the queue, until
     * the attempts are spent.
     */
    if (landing.attempt >= MAX_LANDING_ATTEMPTS) {
      return finish(
        ctx,
        landing,
        "failed",
        [
          `${problem.repo}: this branch has been tried ${landing.attempt} times and the swarm's branch would not take it.`,
          "",
          problem.outcome.detail,
        ].join("\n"),
        task,
        "attempts_exhausted",
      );
    }
    return requeue(ctx, landing, problem.outcome.detail, landingBackoffMs(landing.attempt));
  }
  if (problem.outcome.reason === "conflict") {
    return conflicted(ctx, landing, task, swarm, `${problem.repo}: ${problem.outcome.detail}`);
  }
  return finish(ctx, landing, "failed", `${problem.repo}: ${problem.outcome.detail}`, task, "landing_error");
}

/**
 * The swarm's machine, and where the worker's branch is read from: the
 * worker's machine, or GitHub when it is gone. "empty" is a repository the
 * worker did not change.
 */
interface RemoteHandles {
  swarm: SandboxHandle;
  exportWorker?: (repoName: string, baseBranch: string) => Promise<RepositoryBundle | null | "empty">;
}

class LandingWakeFailed extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LandingWakeFailed";
  }
}

/**
 * A machine that could not be started sends the landing back to the queue,
 * counted as an attempt.
 */
async function wakeFailed(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
  err: LandingWakeFailed,
): Promise<LandingResult | null> {
  console.warn(`landing ${landing.id} could not start a sandbox:`, err.cause ?? err);
  ctx.analytics?.captureException(err.cause ?? err, null, null, {
    source: "swarm_landing_wake",
    landing_id: landing.id,
    swarm_id: landing.swarmId,
  });
  if (landing.attempt < MAX_LANDING_ATTEMPTS) {
    return requeue(
      ctx,
      landing,
      "a sandbox holding this branch could not be started, so the landing will try again.",
      landingBackoffMs(landing.attempt),
    );
  }
  return finish(
    ctx,
    landing,
    "failed",
    `a sandbox holding this branch could not be started after ${landing.attempt} attempts.`,
    task,
    "wake_failed",
  );
}

async function landingDriverFor(ctx: AppContext, swarmSandboxId: string | null): Promise<SandboxDriver | null> {
  if (!swarmSandboxId) return null;
  const [row] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarmSandboxId)).limit(1);
  if (!row || row.status === "destroyed") return null;
  return driverForSandbox(ctx.drivers, row, ctx);
}

/**
 * The two machines a remote landing reconciles. They need not share a
 * provider: bundles move through this server.
 */
async function landingSandboxHandles(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
): Promise<RemoteHandles | { missing: "swarm" | "worker" }> {
  /*
   * Waking finds a machine that is gone and marks its row destroyed; read the
   * rows once more to take the fallback paths.
   */
  try {
    return await landingSandboxHandlesFromRows(ctx, swarm, task);
  } catch (err) {
    if (!(err instanceof LandingWakeFailed) || !(err.cause instanceof SandboxGone)) throw err;
    console.warn(`landing for task ${task.id} found a machine gone; reading its sandboxes again`);
    return landingSandboxHandlesFromRows(ctx, swarm, task);
  }
}

async function landingSandboxHandlesFromRows(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
): Promise<RemoteHandles | { missing: "swarm" | "worker" }> {
  if (!swarm.sandboxId) return { missing: "swarm" };
  const [swarmSandbox] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1);
  const workerRows = await ctx.db.select().from(sandboxes).where(eq(sandboxes.swarmTaskId, task.id));
  const workerSandbox = workerRows.find((row) => row.status !== "destroyed");
  if (!swarmSandbox || swarmSandbox.status === "destroyed") return { missing: "swarm" };
  if (!workerSandbox) {
    /* The worker's machine is gone, so its branch is read from GitHub. */
    const pushed = (task.flags as { pushedHeads?: Record<string, string> }).pushedHeads;
    const repoRows = await ctx.db.select().from(repositories).where(eq(repositories.projectId, swarm.projectId));
    const bundles = await remoteBranchBundles(ctx, {
      organizationId: swarm.organizationId,
      branch: task.branchName ?? workerBranchName(swarm.branchName ?? swarmBranchName(swarm.slug), task.id),
      pushedHeads: pushed,
      repoRows,
      selfContained: true,
    });
    if (bundles.size === 0) return { missing: "worker" };
    try {
      await wakeSwarmSandbox(ctx, swarmSandbox, swarm, swarm.plannerProfileId);
    } catch (err) {
      throw new LandingWakeFailed(err);
    }
    return {
      swarm: { externalId: swarmSandbox.externalId, provider: swarmSandbox.provider, workdir: swarmSandbox.workdir },
      exportWorker: async (repoName) => {
        const bundle = bundles.get(repoName);
        if (!bundle) return "empty";
        return { baseSha: bundle.baseSha, headSha: bundle.headSha, data: bundle.data };
      },
    };
  }
  /** A hibernated machine is woken before it is exec'd into. */
  // Both settle before either failure is read.
  const woken = await Promise.allSettled([
    wakeSwarmSandbox(ctx, swarmSandbox, swarm, swarm.plannerProfileId),
    wakeSwarmSandbox(ctx, workerSandbox, swarm, task.agentProfileId ?? swarm.workerProfileId),
  ]);
  const failures = woken.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (failures.length > 0) {
    throw new LandingWakeFailed(failures.find((reason) => reason instanceof SandboxGone) ?? failures[0]);
  }
  const workerDriver = driverForSandbox(ctx.drivers, workerSandbox, ctx);
  const workerHandle: SandboxHandle = {
    externalId: workerSandbox.externalId,
    provider: workerSandbox.provider,
    workdir: workerSandbox.workdir,
  };
  return {
    swarm: {
      externalId: swarmSandbox.externalId,
      provider: swarmSandbox.provider,
      workdir: swarmSandbox.workdir,
    },
    ...(workerDriver.exportRepository
      ? {
          exportWorker: (repoName: string, baseBranch: string) =>
            workerDriver.exportRepository!(workerHandle, repoName, baseBranch, { selfContained: true }),
        }
      : {}),
  };
}


/**
 * Lands one repository whose object stores live in two sandboxes. Each export
 * goes through the driver that owns that machine; the import is the swarm's
 * and is the one compare-and-swap.
 */
async function landSandboxBranch(
  swarmDriver: SandboxDriver,
  exportWorker: NonNullable<RemoteHandles["exportWorker"]>,
  input: {
    repoName: string;
    baseBranch: string;
    swarmBranch: string;
    policy: ReturnType<typeof landingPolicyFor>;
    mergeMessage: string;
    swarmHandle: SandboxHandle;
  },
): Promise<LandOutcome> {
  let swarmBundle;
  let workerBundle;
  try {
    [swarmBundle, workerBundle] = await Promise.all([
      swarmDriver.exportRepository!(input.swarmHandle, input.repoName, input.baseBranch, { selfContained: true }),
      exportWorker(input.repoName, input.baseBranch),
    ]);
  } catch (err) {
    return { ok: false, reason: "moved", detail: `could not export the sandbox branches: ${String(err)}` };
  }
  if (workerBundle === "empty") return { ok: false, reason: "empty" };
  if (!swarmBundle || !workerBundle) {
    return { ok: false, reason: "error", detail: "a sandbox returned no snapshot for its checked out branch." };
  }

  const reconciled = await landWorkerBundles({
    swarm: swarmBundle,
    worker: workerBundle,
    policy: input.policy,
    mergeMessage: input.mergeMessage,
  });
  if (!reconciled.ok || !reconciled.bundle) return reconciled;

  let imported;
  try {
    imported = await swarmDriver.importRepository!(
      input.swarmHandle,
      input.repoName,
      reconciled.bundle,
      { branch: input.swarmBranch, expectedHeadSha: reconciled.base },
    );
  } catch (err) {
    return { ok: false, reason: "moved", detail: `could not import the reconciled branch: ${String(err)}` };
  }
  if (!imported.ok) return imported;
  if (imported.headSha !== reconciled.head) {
    return {
      ok: false,
      reason: "error",
      detail: `the sandbox reported ${imported.headSha} after importing ${reconciled.head}.`,
    };
  }
  return { ok: true, base: reconciled.base, head: reconciled.head, commits: reconciled.commits };
}

/* Test before landing. */

/** A configured check that could not run is distinct from a pass and from no check. */
type LandingCheckResult =
  | { kind: "passed" | "not_configured" }
  | { kind: "failed" | "unavailable"; detail: string };

async function runLandingTests(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  repoRows: (typeof repositories.$inferSelect)[],
  task: typeof swarmTasks.$inferSelect,
): Promise<LandingCheckResult> {
  const commands = repoRows
    .map((repo) => ({ name: repo.name, command: resolveRepositoryCommands(repo).testCommand?.trim() }))
    .filter((entry): entry is { name: string; command: string } => Boolean(entry.command));
  if (commands.length === 0) return { kind: "not_configured" };
  if (!swarm.sandboxId) {
    return {
      kind: "unavailable",
      detail: "the project has a landing check, but the swarm has no sandbox in which Bento can run it.",
    };
  }

  const [sandbox] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1);
  if (!sandbox || sandbox.status === "destroyed") {
    return {
      kind: "unavailable",
      detail: "the project has a landing check, but the swarm sandbox is unavailable, so Bento did not mark the landing successful.",
    };
  }
  const handle = { externalId: sandbox.externalId, provider: sandbox.provider, workdir: sandbox.workdir };
  let driver: SandboxDriver;
  try {
    driver = driverForSandbox(ctx.drivers, sandbox, ctx);
  } catch (err) {
    return {
      kind: "unavailable",
      detail: `the project has a landing check, but Bento could not run it in the swarm sandbox: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  for (const entry of commands) {
    let result;
    try {
      result = await collectExec(
        driver.exec(handle, ["bash", "-lc", entry.command], {
          cwd: repositoryPathIn(sandbox.workdir, entry.name),
        }),
      );
    } catch (err) {
      return {
        kind: "unavailable",
        detail: `the project has a landing check, but Bento could not run it in the swarm sandbox: ${String(err)}`,
      };
    }
    if (result.exitCode === 0) continue;
    return {
      kind: "failed",
      detail: [
        `The swarm's branch does not pass ${entry.name}'s check with task ${task.id} on it.`,
        `Command: ${entry.command}`,
        "",
        tail(`${result.stdout ?? ""}\n${result.stderr ?? ""}`),
      ].join("\n"),
    };
  }
  return { kind: "passed" };
}

function tail(text: string, limit = 8000): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `... (earlier output trimmed)\n${trimmed.slice(-limit)}`;
}

/* Outcomes. */

/**
 * Writes one landing's outcome if this job still holds the row: the status
 * this attempt read is in the WHERE clause, so a second job's write matches
 * nothing.
 */
async function claimOutcome(
  tx: LandingWriter,
  landing: typeof swarmLandings.$inferSelect,
  set: Partial<typeof swarmLandings.$inferInsert>,
): Promise<boolean> {
  const rows = await tx
    .update(swarmLandings)
    .set(set)
    .where(and(eq(swarmLandings.id, landing.id), eq(swarmLandings.status, landing.status)))
    .returning({ id: swarmLandings.id });
  return rows.length > 0;
}

type LandingWriter = Pick<Db, "update" | "insert">;

/**
 * Whether a person marked the leaf done or cancelled it while its branch was
 * landing. Read under a row lock in the transaction that writes the outcome,
 * so the landing never overrides them.
 */
async function leafSettledMeanwhile(tx: Pick<Db, "select">, taskId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: swarmTasks.status })
    .from(swarmTasks)
    .where(eq(swarmTasks.id, taskId))
    .for("update");
  return !row || row.status === "done" || row.status === "cancelled";
}

async function succeed(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
  swarm: typeof swarms.$inferSelect,
  landed: string[],
  landedHeads: Record<string, string>,
): Promise<LandingResult | null> {
  const now = new Date();
  let claimed = false;
  let settled = false;
  await ctx.db.transaction(async (tx) => {
    settled = await leafSettledMeanwhile(tx, task.id);
    claimed = await claimOutcome(tx, landing, { status: "landed", error: null, endedAt: now, updatedAt: now });
    if (!claimed) return;
    // Merged into the flags, not written over them.
    await tx
      .update(swarmTasks)
      .set({ flags: sql`coalesce(${swarmTasks.flags}, '{}'::jsonb) || ${JSON.stringify({ landedHeads })}::jsonb` })
      .where(eq(swarmTasks.id, task.id));
    if (settled) return;
    /**
     * The leaf is done when its work is on the swarm's branch, not when the
     * planner accepted it.
     */
    await tx
      .update(swarmTasks)
      .set({ status: "done", attention: null, endedAt: task.endedAt ?? now, updatedAt: now })
      .where(eq(swarmTasks.id, task.id));
    await tx.insert(swarmTaskEvents).values({
      taskId: task.id,
      kind: "landed",
      fromStatus: task.status,
      toStatus: "done",
      detail: { repositories: landed, branch: landing.branchName ?? task.branchName },
    });
  });
  if (!claimed) return null;
  if (!settled) {
    ctx.bus.emitBoardEvent({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "done",
    });
  }
  /**
   * The leaf's machine is released now that its branch has landed. Queued, so
   * a slow provider does not fail a landing that succeeded.
   */
  /** The swarm's branch and this task's landed form go to GitHub first. */
  await enqueueSwarmPush(ctx, { kind: "swarm", swarmId: swarm.id, landedTaskId: task.id });
  await queueSwarmTaskSandboxReap(ctx, task.id);
  await queueSwarmSlackNotify(ctx, { type: "swarm_landed", swarmId: swarm.id, taskId: task.id });
  await enqueueSwarmTick(ctx, swarm.id);
  return { landingId: landing.id, status: "landed", landed, resolverRunId: null, reason: null };
}

/**
 * A landing whose tests failed: the leaf goes back to be worked and the
 * landing row is dropped. The swarm's branch is not rolled back, because
 * another landing may have built on it.
 */
async function failTests(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
  swarm: typeof swarms.$inferSelect,
  failure: string,
): Promise<LandingResult | null> {
  const now = new Date();
  let claimed = false;
  let settled = false;
  await ctx.db.transaction(async (tx) => {
    settled = await leafSettledMeanwhile(tx, task.id);
    claimed = await claimOutcome(tx, landing, {
      status: "failed",
      error: failure,
      errorCode: "checks_failed",
      endedAt: now,
      updatedAt: now,
    });
    if (!claimed || settled) return;
    await handLeafToPlanner(tx, {
      task,
      status: "assigned",
      attention: "failed",
      set: { report: null },
      flags: {
        accepted: undefined,
        rejection: [
          "Your branch was accepted and landed onto the swarm's branch, and the swarm's branch then failed its checks.",
          "",
          failure,
        ].join("\n"),
      },
      detail: { landingFailed: failure },
      now,
    });
  });
  if (!claimed) return null;
  reportLandingFailure(ctx, landing, "checks_failed", failure);
  // The fast forward stays, so the moved branch goes to GitHub.
  await enqueueSwarmPush(ctx, { kind: "swarm", swarmId: swarm.id });
  if (!settled) {
    ctx.bus.emitBoardEvent({
      type: "swarm_task_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      taskId: task.id,
      status: "assigned",
    });
  }
  await enqueueSwarmTick(ctx, swarm.id);
  return { landingId: landing.id, status: "failed", landed: [], resolverRunId: null, reason: failure };
}

/**
 * A landing git could not do on its own gets one resolver run, then the leaf
 * fails. The row stays "conflicted" meanwhile, which holds the queue. The
 * tick starts the resolver, on every pass, because a single attempt here
 * could be refused for good.
 */
async function conflicted(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
  swarm: typeof swarms.$inferSelect,
  detail: string,
): Promise<LandingResult | null> {
  const now = new Date();
  const alreadyTried = landing.resolverRunId !== null;
  let claimed = false;
  let settled = false;
  if (alreadyTried) {
    await ctx.db.transaction(async (tx) => {
      settled = await leafSettledMeanwhile(tx, task.id);
      claimed = await claimOutcome(tx, landing, {
        status: "failed",
        error: detail,
        errorCode: "conflict_unresolved",
        endedAt: now,
        updatedAt: now,
      });
      if (!claimed || settled) return;
      /* landingError is what the console offers its merge queue retry on. */
      await handLeafToPlanner(tx, {
        task,
        status: "failed",
        attention: "conflict",
        flags: { conflict: detail, landingError: detail, landingErrorCode: "conflict_unresolved" },
        detail: { conflict: detail, resolverRunId: landing.resolverRunId, landingErrorCode: "conflict_unresolved" },
        now,
      });
    });
    if (!claimed) return null;
    reportLandingFailure(ctx, landing, "conflict_unresolved", detail);
    if (!settled) {
      ctx.bus.emitBoardEvent({
        type: "swarm_task_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        taskId: task.id,
        status: "failed",
      });
    }
    await enqueueSwarmTick(ctx, swarm.id);
    return { landingId: landing.id, status: "failed", landed: [], resolverRunId: landing.resolverRunId, reason: detail };
  }

  await ctx.db.transaction(async (tx) => {
    settled = await leafSettledMeanwhile(tx, task.id);
    /* A leaf a person settled gets no resolver; the row is cancelled. */
    if (settled) {
      claimed = await claimOutcome(tx, landing, { status: "cancelled", error: detail, endedAt: now, updatedAt: now });
      return;
    }
    claimed = await claimOutcome(tx, landing, { status: "conflicted", error: detail, updatedAt: now });
    if (!claimed) return;
    await tx
      .update(swarmTasks)
      .set({
        attention: "conflict",
        /**
         * The next landing of this leaf is a merge: after the resolver, the
         * leaf's branch contains the swarm's head, and a rebase would replay
         * the conflict.
         */
        flags: { ...task.flags, conflict: detail, landPolicy: "merge" },
        updatedAt: now,
      })
      .where(eq(swarmTasks.id, task.id));
    await tx.insert(swarmTaskEvents).values({
      taskId: task.id,
      kind: "attention_raised",
      detail: { conflict: detail },
    });
  });
  if (!claimed) return null;
  if (settled) {
    await enqueueSwarmTick(ctx, swarm.id);
    return { landingId: landing.id, status: "cancelled", landed: [], resolverRunId: null, reason: detail };
  }
  ctx.bus.emitBoardEvent({
    type: "swarm_task_updated",
    projectId: swarm.projectId,
    swarmId: swarm.id,
    taskId: task.id,
    status: task.status,
  });
  await enqueueSwarmTick(ctx, swarm.id);
  return { landingId: landing.id, status: "conflicted", landed: [], resolverRunId: null, reason: detail };
}

async function requeue(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  detail: string,
  delayMs?: number,
): Promise<LandingResult | null> {
  const now = new Date();
  const notBefore = delayMs ? new Date(now.getTime() + delayMs) : null;
  const claimed = await claimOutcome(ctx.db, landing, {
    status: "queued",
    error: detail,
    startedAt: null,
    notBefore,
    updatedAt: now,
  });
  if (!claimed) return null;
  await enqueueSwarmTick(ctx, landing.swarmId);
  /*
   * A tick for when the wait is over, keyed by landing and attempt: the queue
   * is "short", so under the swarm's key it would be dropped while another
   * tick waits.
   */
  if (notBefore) {
    await ctx.boss.send(
      SWARM_TICK_QUEUE,
      { swarmId: landing.swarmId },
      {
        singletonKey: `${landing.swarmId}:landing-backoff:${landing.id}:${landing.attempt}`,
        startAfter: new Date(notBefore.getTime() + 1_000),
      },
    );
  }
  return { landingId: landing.id, status: "queued", landed: [], resolverRunId: null, reason: detail };
}

/**
 * Every failed landing is counted, and machine failures go to error tracking,
 * grouped by code.
 */
function reportLandingFailure(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  code: LandingFailureCode,
  reason: string,
): void {
  const properties = {
    swarm_id: landing.swarmId,
    swarm_task_id: landing.taskId,
    landing_id: landing.id,
    code,
    attempt: landing.attempt,
  };
  ctx.analytics?.capture({
    event: "swarm landing failed",
    organizationId: landing.organizationId,
    properties,
  });
  if (code === "checks_failed" || code === "conflict_unresolved") return;
  ctx.analytics?.captureException(new Error(`swarm landing failed: ${code}`), null, landing.organizationId, {
    ...properties,
    source: "swarm_landing",
    reason,
  });
}

async function finish(
  ctx: AppContext,
  landing: typeof swarmLandings.$inferSelect,
  status: "failed" | "cancelled",
  reason: string,
  task?: typeof swarmTasks.$inferSelect,
  code?: LandingFailureCode,
): Promise<LandingResult | null> {
  const now = new Date();
  const errorCode = status === "failed" ? (code ?? "landing_error") : null;
  let claimed = false;
  /*
   * A landing that failed on a machine starts the task over once in a new
   * machine before anyone is asked.
   */
  const startOver =
    status === "failed" &&
    task !== undefined &&
    errorCode !== null &&
    AUTO_START_OVER_LANDING_FAILURES.has(errorCode) &&
    !(task.flags as { autoStartedOver?: boolean }).autoStartedOver;
  let startedOver = false;
  await ctx.db.transaction(async (tx) => {
    const settled = task !== undefined && status === "failed" && (await leafSettledMeanwhile(tx, task.id));
    claimed = await claimOutcome(tx, landing, { status, error: reason, errorCode, endedAt: now, updatedAt: now });
    if (!claimed) return;
    if (!task || status !== "failed" || settled) return;
    if (startOver) {
      const restarted = await retryLeaf(tx as unknown as Parameters<typeof retryLeaf>[0], {
        task: withoutAcceptance(task),
        fresh: true,
        auto: true,
        now,
      });
      if (!("refused" in restarted)) {
        startedOver = true;
        return;
      }
    }
    await handLeafToPlanner(tx, {
      task,
      status: "failed",
      attention: "failed",
      flags: { landingError: reason, landingErrorCode: errorCode },
      detail: { landingError: reason, landingErrorCode: errorCode },
      now,
    });
  });
  if (!claimed) return null;
  if (errorCode) reportLandingFailure(ctx, landing, errorCode, reason);
  if (startedOver) await enqueueTaskStartOver(ctx, landing.taskId);
  /**
   * A withdrawn leaf's machine is released. A failed leaf's is kept for its
   * next worker.
   */
  if (status === "cancelled") await queueSwarmTaskSandboxReap(ctx, landing.taskId);
  await enqueueSwarmTick(ctx, landing.swarmId);
  return { landingId: landing.id, status, landed: [], resolverRunId: null, reason };
}

/** Every landing a restart left claimed gets one job at boot. Re-running is safe. */
export async function resumeClaimedLandings(ctx: AppContext): Promise<number> {
  const claimed = await ctx.db
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(eq(swarmLandings.status, "landing"));
  for (const row of claimed) await enqueueLanding(ctx, row.id);
  return claimed.length;
}
