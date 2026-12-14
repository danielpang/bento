import { SandboxInUse } from "./sandbox-usage.js";
import { matchesSandboxGeneration, withSandboxGeneration, type SandboxGeneration } from "./sandbox-generation.js";
import { sandboxOperation } from "./sandbox-operations.js";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { agentRuns, features, repositories, sandboxes, swarmLandings, swarmPullRequests, swarmTasks, swarms } from "@bento/db";
import type { SandboxDriver } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { LANDING_ACTIVITY_MAX_MS, sweepOrphanModalSandboxes } from "./hibernate-sandbox.js";
import { driverForSandbox, SandboxDriverUnavailable } from "./sandbox-driver.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";
import { swarmTaskWorkspaceKey } from "./swarm/sandbox.js";
import { archiveReapsSandboxes } from "./swarm/archive.js";
import { swarmReleasesMachine } from "./swarm/coordinator.js";
import { swarmHasActiveRun } from "./swarm/reopen.js";
import { saveSwarmBranch, saveSwarmTaskBranch, SwarmBranchNotSaved, type PushOptions } from "./swarm/remote-branches.js";
import { hostCheckoutUnsaved } from "./swarm/release-branch.js";

const execFileAsync = promisify(execFile);

export const REAP_SANDBOX_QUEUE = "sandbox.reap";

/** How long a reap waits when an agent is still in the machine. */
export const SANDBOX_REAP_DEFER_MS = 30_000;

/**
 * How many times one reap job waits before it fails: two hours. A run still
 * active then is a stuck row.
 */
export const MAX_SANDBOX_REAP_DEFERRALS = 240;

export interface SandboxReapTarget {
  machines?: SandboxGeneration[];
  featureId?: string;
  swarmId?: string;
  swarmTaskId?: string;
  deferrals?: number;
  /** Stop, archive, or release the branch. The idle window does not apply. */
  immediate?: boolean;
}

/**
 * An agent is still using this machine, so the reap waits. A control path,
 * not a failure: skipping would drop the only reference to the machine. Queue
 * callers reschedule.
 */
export class SandboxReapDeferred extends Error {
  readonly reap: SandboxReapTarget;

  constructor(message: string, reap: SandboxReapTarget) {
    super(message);
    this.name = "SandboxReapDeferred";
    this.reap = reap;
  }
}

export async function rescheduleSandboxReap(
  ctx: AppContext,
  deferred: SandboxReapDeferred,
  deferrals: number,
): Promise<void> {
  console.log(`${deferred.message}; asking again later (${deferrals} of ${MAX_SANDBOX_REAP_DEFERRALS})`);
  await ctx.boss.send(
    REAP_SANDBOX_QUEUE,
    { ...deferred.reap, deferrals },
    { startAfter: new Date(Date.now() + SANDBOX_REAP_DEFER_MS) },
  );
}

/**
 * A card's workspace directory, named by its feature id. Must not match a
 * swarm's `swarm-<id>`: the sweep deletes a directory with no feature row,
 * which would delete a live swarm's workspace.
 */
const FEATURE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Asks for a card's sandbox to be destroyed. Queued, so a slow provider
 * cannot fail the card's finish.
 */
export async function queueSandboxReap(ctx: AppContext, featureId: string): Promise<void> {
  const machines = await ctx.db.select({ id: sandboxes.id, generation: sandboxes.generation }).from(sandboxes).where(eq(sandboxes.featureId, featureId));
  await ctx.boss.send(REAP_SANDBOX_QUEUE, { featureId, machines });
}

export async function queueSwarmSandboxReap(
  ctx: AppContext,
  swarmId: string,
  options?: { immediate?: boolean },
): Promise<void> {
  const machines = await ctx.db.select({ id: sandboxes.id, generation: sandboxes.generation }).from(sandboxes).where(eq(sandboxes.swarmId, swarmId));
  await ctx.boss.send(REAP_SANDBOX_QUEUE, { swarmId, machines, ...(options?.immediate ? { immediate: true } : {}) });
}

const FINISHED_SWARM_STATUSES = ["done", "cancelled"] as const;

/** Endings a person can still resume. */
const RESUMABLE_SWARM_ENDINGS = ["failed", "budget_exhausted", "timed_out"] as const;

/**
 * How long a swarm in a resumable ending keeps its machine untouched. The
 * machine holds the swarm's branch, and a sprite bills storage as long as it
 * exists.
 */
export const FAILED_SWARM_MACHINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a completed swarm worker, or a finished swarm, keeps its machine
 * after its last use.
 */
export const COMPLETED_SWARM_IDLE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Asks for a swarm leaf's machine to be destroyed. Keyed by the task: the
 * swarm's own machine must outlive every leaf.
 */
export async function queueSwarmTaskSandboxReap(ctx: AppContext, swarmTaskId: string): Promise<void> {
  const machines = await ctx.db.select({ id: sandboxes.id, generation: sandboxes.generation }).from(sandboxes).where(eq(sandboxes.swarmTaskId, swarmTaskId));
  await ctx.boss.send(REAP_SANDBOX_QUEUE, { swarmTaskId, machines });
}

/**
 * Destroys the sandbox of a card that is over, and in local mode its host
 * workspace. `destroy` is best effort on every driver, so the row is marked
 * destroyed only once the driver confirms the machine is gone.
 */
export async function reapSandbox(ctx: AppContext, featureId: string, machines?: SandboxGeneration[]): Promise<void> {
  if (machines !== undefined) {
    const [feature] = await ctx.db.select({ status: features.status }).from(features).where(eq(features.id, featureId));
    // A queued completion cleanup must not remove a reopened card's work.
    // Direct deletion and start-over callers omit generation targets.
    if (feature && feature.status !== "done" && feature.status !== "cancelled") return;
  }
  /**
   * Never under a live agent. Throws SandboxReapDeferred so the job comes
   * back: skipping would drop the only reference to the machine. Checked
   * before the sandbox rows, since a card can have worktrees and no machine.
   */
  const [working] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  if (working) {
    throw new SandboxReapDeferred(`a run is still working feature ${featureId}; not reaping its sandbox yet`, {
      featureId,
    });
  }

  const rows = await ctx.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.featureId, featureId), ne(sandboxes.status, "destroyed")));

  /**
   * Every row, not the first: the Docker driver rebuilds a container under a
   * new id when its mounts change.
   */
  if (rows.some((row) => !matchesSandboxGeneration(row, machines))) return;
  for (const row of rows) {
    let driver: SandboxDriver;
    try {
      driver = driverForSandbox(ctx.drivers, row, ctx);
    } catch (err) {
      if (!(err instanceof SandboxDriverUnavailable)) throw err;
      // Permanent: this process cannot delete the machine, so the row stays,
      // since marking it destroyed would hide a machine still billing. Later
      // rows and the host workspace still go.
      console.warn(`not reaping sandbox ${row.externalId} for feature ${featureId}: ${err.message}`);
      continue;
    }
    const handle = {
      externalId: row.externalId,
      provider: driver.provider,
      workdir: row.workdir,
      ...(row.imageRef ? { imageRef: row.imageRef } : {}),
    };
    await withSandboxGeneration(ctx, row, () => sandboxOperation(ctx, { projectId: row.projectId, workspaceKey: row.id, provider: driver.provider, action: "destroy", handle }, async () => {
      await driver.destroy(handle);
      if (driver.exists && await driver.exists(handle)) throw new Error("Sandbox is still there after being destroyed");
    }));

    // A driver that cannot answer `exists` is taken at its word, which is
    // right for the local ones: a laptop container bills nobody.
    if (driver.exists && (await driver.exists(handle))) {
      throw new Error(`sandbox ${row.externalId} is still there after being destroyed; will retry`);
    }

    await ctx.db.update(sandboxes).set({ status: "destroyed" }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.generation, row.generation)));
    console.log(`reaped sandbox ${row.externalId} for finished feature ${featureId}`);
  }

  await removeFeatureWorkspace(ctx, featureId);
}

/**
 * Destroys the swarm's own machine once the swarm is over (reapSwarmSandbox).
 * The swarm is read again under its lock, held until the rows say destroyed,
 * because a reap queued when a swarm ended must not destroy the machine of a
 * swarm that is live again.
 */
function latestStamp(stamps: Array<Date | null | undefined>): Date | null {
  let latest: Date | null = null;
  for (const stamp of stamps) {
    if (!stamp) continue;
    if (!latest || stamp.getTime() > latest.getTime()) latest = stamp;
  }
  return latest;
}

/** When `activity` has been quiet for the idle window, null. Otherwise the moment the window ends. */
function idleUntil(activity: Date | null, now: Date): Date | null {
  if (!activity) return null;
  const until = new Date(activity.getTime() + COMPLETED_SWARM_IDLE_MS);
  return until.getTime() > now.getTime() ? until : null;
}

async function runActivity(db: ReapDb, where: SQL): Promise<Date | null> {
  const rows = await db
    .select({ endedAt: agentRuns.endedAt, agentStartedAt: agentRuns.agentStartedAt, queuedAt: agentRuns.queuedAt })
    .from(agentRuns)
    .where(where);
  return latestStamp(rows.flatMap((row) => [row.endedAt, row.agentStartedAt, row.queuedAt]));
}

/** A completed worker's idle deadline. Null when unfinished or never used. */
async function completedWorkerIdleUntil(db: ReapDb, swarmTaskId: string, now: Date): Promise<Date | null> {
  const [task] = await db
    .select({ status: swarmTasks.status })
    .from(swarmTasks)
    .where(eq(swarmTasks.id, swarmTaskId))
    .limit(1);
  if (!task || !(FINISHED_TASK_STATUSES as readonly string[]).includes(task.status)) return null;
  const boxes = await db
    .select({ lastUsedAt: sandboxes.lastUsedAt })
    .from(sandboxes)
    .where(and(eq(sandboxes.swarmTaskId, swarmTaskId), ne(sandboxes.status, "destroyed")));
  const runs = await runActivity(db, eq(agentRuns.swarmTaskId, swarmTaskId));
  return idleUntil(latestStamp([...boxes.map((box) => box.lastUsedAt), runs]), now);
}

async function swarmMachineIdleUntil(db: ReapDb, swarmId: string, now: Date): Promise<Date | null> {
  const boxes = await db
    .select({ lastUsedAt: sandboxes.lastUsedAt })
    .from(sandboxes)
    .where(and(eq(sandboxes.swarmId, swarmId), isNull(sandboxes.swarmTaskId), ne(sandboxes.status, "destroyed")));
  const runs = await runActivity(db, and(eq(agentRuns.swarmId, swarmId), isNull(agentRuns.swarmTaskId))!);
  return idleUntil(latestStamp([...boxes.map((box) => box.lastUsedAt), runs]), now);
}

export async function reapSwarmSandbox(
  ctx: AppContext,
  swarmId: string,
  options: {
    now?: Date;
    machines?: SandboxGeneration[];
    deferrals?: number;
    push?: PushOptions;
    /**
     * False for a caller holding the swarm's lock (the branch release route),
     * which queues the leaves' reaps itself.
     */
    leaves?: boolean;
    /** Stop, archive, or release. The idle window does not apply. */
    immediate?: boolean;
  } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  /*
   * GitHub must hold the branch before the machine goes: on a clone driver
   * the machine is the only copy of commits since the last push. Read without
   * the lock, since the push can take a minute. The locked checks below still
   * decide.
   */
  const [current] = await ctx.db
    .select({ status: swarms.status, archivedAt: swarms.archivedAt, updatedAt: swarms.updatedAt })
    .from(swarms)
    .where(eq(swarms.id, swarmId))
    .limit(1);
  const publishedAndSettled = await swarmPublishedAndSettled(ctx.db, swarmId);
  const active = await swarmHasActiveRun(ctx.db, swarmId);
  // The idle window is for a machine nobody is using. An agent still in it is
  // the deferral below.
  const holdForIdle =
    !options.immediate &&
    !active &&
    current != null &&
    !current.archivedAt &&
    swarmMachineReleasable(current, now, publishedAndSettled) &&
    (await swarmMachineIdleUntil(ctx.db, swarmId, now)) != null;
  if (holdForIdle) {
    console.log(`swarm ${swarmId} was used within the last 3 days; keeping its sandbox`);
  }
  if (
    current &&
    !holdForIdle &&
    swarmMachineReleasable(current, now, publishedAndSettled) &&
    !active
  ) {
    try {
      await saveSwarmBranch(ctx, swarmId, options.push);
    } catch (err) {
      if (!(err instanceof SwarmBranchNotSaved)) throw err;
      if (!options.deferrals) {
        ctx.analytics?.captureException(err, null, null, { swarm_id: swarmId, source: "swarm_branch_unsaved" });
      }
      throw new SandboxReapDeferred(`${err.message}; keeping its sandbox`, { swarmId });
    }
  }
  await ctx.db.transaction(async (tx) => {
    const swarm = await lockSwarmForReap(tx, swarmId);
    if (holdForIdle) return;
    if (!swarmMachineReleasable(swarm, now, await swarmPublishedAndSettled(tx, swarmId))) {
      console.log(`swarm ${swarmId} is ${swarm?.status} and not archived; keeping its sandbox`);
      return;
    }

    const [working] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.swarmId, swarmId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
      .limit(1);
    if (working) {
      throw new SandboxReapDeferred(`a run is still working swarm ${swarmId}; not reaping its sandbox yet`, {
        swarmId,
      });
    }
    /*
     * A landing in flight imports into this machine and runs checks there.
     * Bounded as hibernation bounds it: a row whose job died says "landing"
     * forever.
     */
    const [landing] = await tx
      .select({ id: swarmLandings.id })
      .from(swarmLandings)
      .where(
        and(
          eq(swarmLandings.swarmId, swarmId),
          eq(swarmLandings.status, "landing"),
          gt(swarmLandings.startedAt, new Date(now.getTime() - LANDING_ACTIVITY_MAX_MS)),
        ),
      )
      .limit(1);
    if (landing) {
      throw new SandboxReapDeferred(`a landing is in progress on swarm ${swarmId}; not reaping its sandbox yet`, {
        swarmId,
      });
    }

    const rows = await tx
      .select()
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.swarmId, swarmId),
          isNull(sandboxes.swarmTaskId),
          ne(sandboxes.status, "destroyed"),
        ),
      );

    for (const row of rows) {
      if (!matchesSandboxGeneration(row, options.machines)) continue;
      if (!(await destroyAndConfirm(ctx, row, `swarm ${swarmId}`))) continue;
      await tx.update(sandboxes).set({ status: "destroyed" }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.generation, row.generation)));
      console.log(`reaped sandbox ${row.externalId} for finished swarm ${swarmId}`);
    }
  });
  /*
   * The leaves are asked even when the swarm kept its own machine. Each
   * decides by its own rule under the swarm's lock, so a live swarm keeps
   * them all.
   */
  if (options.leaves !== false) await reapSwarmWorkerSandboxes(ctx, swarmId, { ...options, now });
}

/**
 * The leaves' machines, once their swarm has let its own go. Each goes
 * through the leaf's own reap. One that must wait does not hold up the rest.
 */
async function reapSwarmWorkerSandboxes(
  ctx: AppContext,
  swarmId: string,
  options: { now: Date; machines?: SandboxGeneration[]; deferrals?: number; push?: PushOptions; immediate?: boolean },
): Promise<void> {
  const leaves = await ctx.db
    .selectDistinct({ swarmTaskId: sandboxes.swarmTaskId })
    .from(sandboxes)
    .where(and(eq(sandboxes.swarmId, swarmId), isNotNull(sandboxes.swarmTaskId), ne(sandboxes.status, "destroyed")));
  let deferred: SandboxReapDeferred | null = null;
  let failure: unknown = null;
  for (const { swarmTaskId } of leaves) {
    if (!swarmTaskId) continue;
    try {
      await reapSwarmTaskSandbox(ctx, swarmTaskId, {
        withSwarm: { now: options.now },
        ...(options.immediate ? { immediate: true } : {}),
        ...(options.machines ? { machines: options.machines } : {}),
        ...(options.deferrals ? { deferrals: options.deferrals } : {}),
        ...(options.push ? { push: options.push } : {}),
      });
    } catch (err) {
      if (err instanceof SandboxReapDeferred || err instanceof SandboxInUse) {
        deferred ??= new SandboxReapDeferred(err.message, { swarmId });
      } else {
        failure ??= err;
      }
    }
  }
  if (failure) throw failure;
  if (deferred) throw deferred;
}

/**
 * Asks the driver to destroy one machine and confirm it is gone. False when
 * no driver is configured, and the row stays. The handle must carry the row's
 * image: Modal deletes a hibernation image only when it is named.
 */
export async function destroyAndConfirm(
  ctx: AppContext,
  row: typeof sandboxes.$inferSelect,
  owner: string,
): Promise<boolean> {
  let driver: SandboxDriver;
  try {
    driver = driverForSandbox(ctx.drivers, row, ctx);
  } catch (err) {
    if (!(err instanceof SandboxDriverUnavailable)) throw err;
    console.warn(`not reaping sandbox ${row.externalId} for ${owner}: ${err.message}`);
    return false;
  }
  const handle = {
    externalId: row.externalId,
    provider: driver.provider,
    workdir: row.workdir,
    ...(row.imageRef ? { imageRef: row.imageRef } : {}),
  };
  await withSandboxGeneration(ctx, row, () => sandboxOperation(ctx, { projectId: row.projectId, workspaceKey: row.id, provider: driver.provider, action: "destroy", handle }, async () => {
      await driver.destroy(handle);
      if (driver.exists && await driver.exists(handle)) throw new Error("Sandbox is still there after being destroyed");
    }));
  if (driver.exists && (await driver.exists(handle))) {
    throw new Error(`sandbox ${row.externalId} is still there after being destroyed; will retry`);
  }
  return true;
}

/** How long a reap waits for the swarm's lock before reading the row as committed. */
const SWARM_REAP_LOCK_TIMEOUT = "5s";

type ReapTx = Parameters<Parameters<AppContext["db"]["transaction"]>[0]>[0];

/**
 * The swarm, locked for the reap's transaction. Undefined when deleted. The
 * wait is bounded, because the branch release route holds this lock while it
 * calls the reap, and is a savepoint, so a timeout does not abort the
 * transaction.
 */
async function lockSwarmForReap(
  tx: ReapTx,
  swarmId: string,
): Promise<Pick<typeof swarms.$inferSelect, "status" | "archivedAt" | "updatedAt"> | undefined> {
  const columns = { status: swarms.status, archivedAt: swarms.archivedAt, updatedAt: swarms.updatedAt };
  try {
    return await tx.transaction(async (savepoint) => {
      await savepoint.execute(sql.raw(`set local lock_timeout = '${SWARM_REAP_LOCK_TIMEOUT}'`));
      const [row] = await savepoint.select(columns).from(swarms).where(eq(swarms.id, swarmId)).for("update");
      await savepoint.execute(sql`set local lock_timeout = 0`);
      return row;
    });
  } catch (err) {
    if (!isLockNotAvailable(err)) throw err;
    console.warn(`swarm ${swarmId} stayed locked; reading it as committed for its reap`);
    const [row] = await tx.select(columns).from(swarms).where(eq(swarms.id, swarmId)).limit(1);
    return row;
  }
}

/** Postgres's lock_not_available, anywhere on the cause chain. */
function isLockNotAvailable(err: unknown): boolean {
  for (let e: unknown = err; typeof e === "object" && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "55P03") return true;
  }
  return false;
}

/**
 * Whether a swarm's own machine may be destroyed: the swarm is deleted, done
 * or cancelled, or in a resumable ending and published, archived, or
 * untouched past FAILED_SWARM_MACHINE_GRACE_MS.
 */
export function swarmMachineReleasable(
  swarm: Pick<typeof swarms.$inferSelect, "status" | "archivedAt" | "updatedAt"> | undefined,
  now: Date = new Date(),
  published = false,
): boolean {
  if (!swarm) return true;
  if (swarmReleasesMachine(swarm.status)) return true;
  if (!(RESUMABLE_SWARM_ENDINGS as readonly string[]).includes(swarm.status)) return false;
  if (published) return true;
  if (swarm.archivedAt && archiveReapsSandboxes(swarm)) return true;
  return swarm.updatedAt.getTime() < now.getTime() - FAILED_SWARM_MACHINE_GRACE_MS;
}

/**
 * Leaves finished with their machines. A failed leaf is not: a plain retry
 * continues in its machine.
 */
const FINISHED_TASK_STATUSES = ["landed", "done", "cancelled"] as const;

/**
 * Whether a leaf's machine may go with its swarm's. When the swarm was
 * released only because it was published, only a finished leaf goes.
 */
export function swarmTaskMachineReleasable(
  swarm: Pick<typeof swarms.$inferSelect, "status" | "archivedAt" | "updatedAt"> | undefined,
  taskStatus: (typeof swarmTasks.$inferSelect)["status"] | undefined,
  now: Date = new Date(),
  published = false,
): boolean {
  if (swarmMachineReleasable(swarm, now)) return true;
  if (!swarmMachineReleasable(swarm, now, published)) return false;
  return taskStatus === undefined || (FINISHED_TASK_STATUSES as readonly string[]).includes(taskStatus);
}

type ReapDb = AppContext["db"] | ReapTx;

/**
 * Whether a person opened a pull request for this swarm, combined or stacked.
 * One condition for the sweep and the reap.
 */
function publishedSwarm(swarmId: SQLWrapper | string): SQL {
  return sql`(
    exists (select 1 from ${swarmPullRequests} where ${swarmPullRequests.swarmId} = ${swarmId})
    or exists (
      select 1 from ${swarmTasks}
      where ${swarmTasks.swarmId} = ${swarmId} and ${swarmTasks.flags} -> 'pullRequests' is not null
    )
  )`;
}

export async function swarmPublished(db: ReapDb, swarmId: string): Promise<boolean> {
  const result = await db.execute<{ published: boolean }>(sql`select ${publishedSwarm(swarmId)} as published`);
  return result.rows[0]?.published === true;
}

/**
 * Landings that still need the swarm's own machine, which a landing cannot
 * make again.
 */
const LANDINGS_NEEDING_SWARM_MACHINE = ["queued", "landing", "conflicted", "failed"] as const;

/** Published, and nothing in the merge queue still lands onto the swarm's machine. */
async function swarmPublishedAndSettled(db: ReapDb, swarmId: string): Promise<boolean> {
  if (!(await swarmPublished(db, swarmId))) return false;
  const [pending] = await db
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarmId), inArray(swarmLandings.status, [...LANDINGS_NEEDING_SWARM_MACHINE])))
    .limit(1);
  return !pending;
}

/**
 * The sweep for swarms, whose machines have no feature_id. Any machine of the
 * swarm nominates it, a leaf's included. The query only nominates:
 * reapSwarmSandbox decides again under the lock.
 */
export async function reapFinishedSwarmSandboxes(ctx: AppContext, now: Date = new Date()): Promise<void> {
  const abandonedBefore = new Date(now.getTime() - FAILED_SWARM_MACHINE_GRACE_MS);
  const staleSwarms = await ctx.db
    .select({ swarmId: sandboxes.swarmId })
    .from(sandboxes)
    .innerJoin(swarms, eq(swarms.id, sandboxes.swarmId))
    .where(
      and(
        ne(sandboxes.status, "destroyed"),
        or(
          inArray(swarms.status, [...FINISHED_SWARM_STATUSES]),
          and(
            inArray(swarms.status, [...RESUMABLE_SWARM_ENDINGS]),
            or(
              lt(swarms.updatedAt, abandonedBefore),
              isNotNull(swarms.archivedAt),
              publishedSwarm(swarms.id),
            ),
          ),
        ),
      ),
    );
  for (const swarmId of new Set(staleSwarms.map((row) => row.swarmId))) {
    if (!swarmId) continue;
    try {
      await sweepReap(ctx, { swarmId }, now);
    } catch (err) {
      console.warn(`could not reap the sandbox for swarm ${swarmId}:`, err);
      ctx.analytics?.captureException(err, null, null, { swarm_id: swarmId, source: "sandbox_reap" });
    }
  }
}

/** Drops the card's host workspace. A no-op on sprite deployments. */
async function removeFeatureWorkspace(ctx: AppContext, featureId: string): Promise<void> {
  const [feature] = await ctx.db
    .select({ projectId: features.projectId })
    .from(features)
    .where(eq(features.id, featureId))
    .limit(1);
  if (!feature) {
    await ctx.worktrees.removeWorkspace([], featureId);
    return;
  }
  const repos = await ctx.db
    .select({ name: repositories.name, localPath: repositories.localPath })
    .from(repositories)
    .where(eq(repositories.projectId, feature.projectId));
  await ctx.worktrees.removeWorkspace(repos, featureId);
}

/**
 * Destroys a swarm leaf's machine and its host workspace, with reapSandbox's
 * care: never under a live agent, every row, and destroyed only once
 * confirmed.
 */
export interface SwarmTaskReapOptions {
  machines?: SandboxGeneration[];
  deferrals?: number;
    push?: PushOptions;
    /** Stop, archive, or release. The idle window does not apply. */
    immediate?: boolean;
    /** The leaf is starting over: nothing is saved and its checkout goes. */
    discard?: boolean;
  /** Reaped with its swarm: the swarm is read again under its lock first. */
  withSwarm?: { now: Date };
}

export async function reapSwarmTaskSandbox(ctx: AppContext, swarmTaskId: string, options: SwarmTaskReapOptions = {}): Promise<void> {
  const { machines } = options;
  /**
   * Never under a live agent (a resolver or a reassigned worker). Throws
   * SandboxReapDeferred so the job comes back.
   */
  const [working] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmTaskId, swarmTaskId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  if (working) {
    throw new SandboxReapDeferred(
      `a run is still working swarm task ${swarmTaskId}; not reaping its sandbox yet`,
      { swarmTaskId },
    );
  }

  const liveRows = () =>
    ctx.db
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.swarmTaskId, swarmTaskId), ne(sandboxes.status, "destroyed")));
  let rows = await liveRows();

  if (rows.some((row) => !matchesSandboxGeneration(row, machines))) return;
  const now = options.withSwarm?.now;
  // Asked before anything is pushed, so a leaf that is staying does not push
  // on every sweep. Asked again under the lock below.
  if (now && !(await swarmTaskReleasable(ctx.db, swarmTaskId, now, false))) return;
  if (!options.discard && !options.immediate && rows.length > 0) {
    const until = await completedWorkerIdleUntil(ctx.db, swarmTaskId, now ?? new Date());
    if (until) {
      console.log(`swarm task ${swarmTaskId} was used recently; keeping its sandbox until ${until.toISOString()}`);
      await ctx.boss
        .send(
          REAP_SANDBOX_QUEUE,
          {
            swarmTaskId,
            machines: rows.map((row) => ({ id: row.id, generation: row.generation })),
          },
          { startAfter: until, singletonKey: `worker-idle:${swarmTaskId}` },
        )
        .catch((err) => console.warn(`could not schedule the idle reap of swarm task ${swarmTaskId}:`, err));
      return;
    }
  }

  /*
   * On a clone driver the machine is the only copy of commits since the last
   * push, so GitHub must hold them before the machine goes.
   */
  if (rows.length > 0 && !options.discard) {
    try {
      await saveSwarmTaskBranch(ctx, swarmTaskId, options.push);
    } catch (err) {
      if (!(err instanceof SwarmBranchNotSaved)) throw err;
      if (!options.deferrals) {
        ctx.analytics?.captureException(err, null, null, { swarm_task_id: swarmTaskId, source: "swarm_branch_unsaved" });
      }
      throw new SandboxReapDeferred(`${err.message}; keeping its sandbox`, { swarmTaskId });
    }
    /*
     * Read again: the push wakes a hibernated machine, which bumps its
     * generation and records a new image, and the old rows would leave that
     * image billing. A row not among those asked about is a machine made
     * since, and stays.
     */
    const asked = new Set(rows.map((row) => row.id));
    rows = (await liveRows()).filter((row) => asked.has(row.id));
  }

  const destroy = async (db: ReapDb): Promise<void> => {
    for (const row of rows) {
      if (!(await destroyAndConfirm(ctx, row, `swarm task ${swarmTaskId}`))) continue;
      await db.update(sandboxes).set({ status: "destroyed" }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.generation, row.generation)));
      console.log(`reaped sandbox ${row.externalId} for finished swarm task ${swarmTaskId}`);
    }
  };
  if (now) {
    const released = await ctx.db.transaction(async (tx) => {
      if (!(await swarmTaskReleasable(tx, swarmTaskId, now, true))) return false;
      const [working] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmTaskId, swarmTaskId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .limit(1);
      if (working) {
        throw new SandboxReapDeferred(`a run is still working swarm task ${swarmTaskId}; not reaping its sandbox yet`, {
          swarmTaskId,
        });
      }
      await destroy(tx);
      return true;
    });
    if (!released) return;
  } else {
    await destroy(ctx.db);
  }

  await removeSwarmTaskWorkspace(ctx, swarmTaskId, { discard: options.discard === true });
}

/**
 * Whether a leaf's machine may go with its swarm's. The read under the
 * swarm's lock decides.
 */
async function swarmTaskReleasable(db: ReapDb, swarmTaskId: string, now: Date, locked: boolean): Promise<boolean> {
  const [task] = await db
    .select({ swarmId: swarmTasks.swarmId, status: swarmTasks.status })
    .from(swarmTasks)
    .where(eq(swarmTasks.id, swarmTaskId))
    .limit(1);
  if (!task) return true;
  const columns = { status: swarms.status, archivedAt: swarms.archivedAt, updatedAt: swarms.updatedAt };
  const swarm = locked
    ? await lockSwarmForReap(db as ReapTx, task.swarmId)
    : (await db.select(columns).from(swarms).where(eq(swarms.id, task.swarmId)).limit(1))[0];
  const releasable = swarmTaskMachineReleasable(swarm, task.status, now, await swarmPublished(db, task.swarmId));
  if (!releasable && locked) console.log(`swarm task ${swarmTaskId} may still be retried; keeping its sandbox`);
  return releasable;
}

/**
 * Throws away a leaf's earlier attempts so the next agent starts from the
 * swarm's branch in a new machine. Stop the runs first. On a host driver the
 * branch is deleted from the project's checkout too.
 */
export async function discardSwarmTaskWork(
  ctx: AppContext,
  input: { swarmTaskId: string; branch: string | null },
): Promise<void> {
  await reapSwarmTaskSandbox(ctx, input.swarmTaskId, { discard: true });
  if (!input.branch) return;
  const [task] = await ctx.db
    .select({ projectId: swarms.projectId })
    .from(swarmTasks)
    .innerJoin(swarms, eq(swarms.id, swarmTasks.swarmId))
    .where(eq(swarmTasks.id, input.swarmTaskId))
    .limit(1);
  if (!task) return;
  const repos = await ctx.db
    .select({ localPath: repositories.localPath })
    .from(repositories)
    .where(eq(repositories.projectId, task.projectId));
  for (const repo of repos) {
    if (!repo.localPath) continue;
    try {
      await execFileAsync("git", ["-C", repo.localPath, "branch", "-D", input.branch]);
    } catch {
    }
  }
}

/**
 * Drops the leaf's host workspace, keyed by the swarm and task ids. Unless
 * the leaf is starting over, a workspace with an uncommitted file or an
 * unreachable commit is kept for a person.
 */
async function removeSwarmTaskWorkspace(
  ctx: AppContext,
  swarmTaskId: string,
  options: { discard: boolean } = { discard: false },
): Promise<void> {
  const [task] = await ctx.db
    .select({ swarmId: swarmTasks.swarmId })
    .from(swarmTasks)
    .where(eq(swarmTasks.id, swarmTaskId))
    .limit(1);
  if (!task) return;
  const [swarm] = await ctx.db
    .select({ projectId: swarms.projectId })
    .from(swarms)
    .where(eq(swarms.id, task.swarmId))
    .limit(1);
  const key = swarmTaskWorkspaceKey(task.swarmId, swarmTaskId);
  if (!swarm) {
    await ctx.worktrees.removeWorkspace([], key);
    return;
  }
  const repos = await ctx.db
    .select({ name: repositories.name, localPath: repositories.localPath })
    .from(repositories)
    .where(eq(repositories.projectId, swarm.projectId));
  if (!options.discard) {
    for (const repo of repos) {
      const unsaved = await hostCheckoutUnsaved(ctx.worktrees.worktreePath(key, repo.name), repo.localPath, repo.name);
      if (unsaved) {
        console.warn(`keeping the workspace of swarm task ${swarmTaskId}: ${unsaved}`);
        return;
      }
    }
  }
  await ctx.worktrees.removeWorkspace(repos, key);
}

/**
 * One reap job. A run still working reschedules the job, up to
 * MAX_SANDBOX_REAP_DEFERRALS. Anything else fails it.
 */
export async function runSandboxReapJob(ctx: AppContext, data: SandboxReapTarget): Promise<void> {
  try {
    await reapTarget(ctx, data);
  } catch (err) {
    if (err instanceof SandboxInUse) err = new SandboxReapDeferred(err.message, data);
    if (!(err instanceof SandboxReapDeferred)) throw err;
    const deferrals = (data.deferrals ?? 0) + 1;
    if (deferrals > MAX_SANDBOX_REAP_DEFERRALS) throw err;
    await rescheduleSandboxReap(ctx, new SandboxReapDeferred(err.message, { ...err.reap, ...(data.machines ? { machines: data.machines } : {}) }), deferrals);
  }
}

async function reapTarget(ctx: AppContext, data: SandboxReapTarget, now?: Date): Promise<void> {
  // The leaf first, as the narrowest. A target naming nothing is dropped, not
  // retried forever.
  if (data.swarmTaskId) {
    await reapSwarmTaskSandbox(ctx, data.swarmTaskId, {
      ...(data.machines ? { machines: data.machines } : {}),
      ...(data.deferrals ? { deferrals: data.deferrals } : {}),
      ...(data.immediate ? { immediate: true } : {}),
    });
  }
  else if (data.swarmId) {
    await reapSwarmSandbox(ctx, data.swarmId, {
      ...(now ? { now } : {}),
      ...(data.machines ? { machines: data.machines } : {}),
      ...(data.deferrals ? { deferrals: data.deferrals } : {}),
      ...(data.immediate ? { immediate: true } : {}),
    });
  }
  else if (data.featureId) await reapSandbox(ctx, data.featureId, data.machines);
}

/**
 * The sweep's reap: a machine an agent is still in is left for the next
 * sweep, not rescheduled.
 */
async function sweepReap(ctx: AppContext, data: SandboxReapTarget, now?: Date): Promise<void> {
  try {
    await reapTarget(ctx, data, now);
  } catch (err) {
    if (err instanceof SandboxInUse) return;
    if (!(err instanceof SandboxReapDeferred)) throw err;
    console.log(`${err.message}; the next sweep will ask again`);
  }
}

/** Sweeps up sandboxes of finished cards the queue lost, and leftover host workspaces. */
export async function reapFinishedSandboxes(ctx: AppContext): Promise<void> {
  const stale = await ctx.db
    .select({ featureId: sandboxes.featureId })
    .from(sandboxes)
    .innerJoin(features, eq(features.id, sandboxes.featureId))
    .where(and(ne(sandboxes.status, "destroyed"), inArray(features.status, ["done", "cancelled"])));

  // Distinct: reapSandbox takes every row a card holds.
  for (const featureId of new Set(stale.map((row) => row.featureId))) {
    if (!featureId) continue;
    try {
      await sweepReap(ctx, { featureId });
    } catch (err) {
      // One machine that will not go must not stop the rest. A run still
      // working is left for the next pass, unrecorded.
      console.warn(`could not reap the sandbox for feature ${featureId}:`, err);
      ctx.analytics?.captureException(err, null, null, { feature_id: featureId, source: "sandbox_reap" });
    }
  }

  await reapFinishedSwarmSandboxes(ctx);

  const worktreesRoot = path.join(ctx.env.BENTO_DATA_DIR, "worktrees");
  let entries;
  try {
    entries = await readdir(worktreesRoot, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !FEATURE_ID.test(entry.name)) continue;
    const featureId = entry.name;
    try {
      const [feature] = await ctx.db
        .select({ status: features.status })
        .from(features)
        .where(eq(features.id, featureId))
        .limit(1);
      if (!feature) {
        await ctx.worktrees.removeWorkspace([], featureId);
        continue;
      }
      if (feature.status !== "done" && feature.status !== "cancelled") continue;
      await sweepReap(ctx, { featureId });
    } catch (err) {
      console.warn(`could not reap the workspace for feature ${featureId}:`, err);
      ctx.analytics?.captureException(err, null, null, { feature_id: featureId, source: "sandbox_reap" });
    }
  }

  // Modal machines with no live row are not in the query above.
  await sweepOrphanModalSandboxes(ctx);
}
