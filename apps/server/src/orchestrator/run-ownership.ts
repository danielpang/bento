import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { agentRuns } from "@bento/db";
import type { AppContext, InterruptOutcome, RunOwnership } from "../context.js";
import type { RunControl } from "../events.js";

/**
 * Which process drives a run, decided by a lease. `instanceId` is minted per
 * boot, never the Fly machine id, which returns after a suspend with a dead
 * claim. A run staler than RUN_LEASE_MS is adopted by compare and set. A
 * process that lost its lease writes and ends nothing.
 */

export const RUN_HEARTBEAT_MS = 20_000;

/** How stale a heartbeat may be before the run is nobody's: several heartbeats. */
export const RUN_LEASE_MS = 90_000;

/** Queued is nobody's yet. */
const HELD_STATUSES = ["starting", "running"] as const;

export function ownershipOf(ctx: AppContext): RunOwnership {
  ctx.ownership ??= {
    instanceId: randomUUID(),
    owned: new Set(),
    disowned: new Set(),
    onDisown: new Map(),
  };
  return ctx.ownership;
}

/**
 * True while draining or disowned of the run. Every path that writes a
 * transcript line, ends a run or delivers a message asks first.
 */
export function yielded(ctx: AppContext, runId: string): boolean {
  return ctx.draining || ctx.ownership?.disowned.has(runId) === true;
}

/** The columns a claim writes, spread into the claim's own compare and set. */
export function ownershipClaim(ctx: AppContext): { ownerId: string; ownerHeartbeatAt: Date } {
  return { ownerId: ownershipOf(ctx).instanceId, ownerHeartbeatAt: new Date() };
}

/** Records that this process drives the run, starting the heartbeat if needed. */
export function holdRun(ctx: AppContext, runId: string): void {
  const ownership = ownershipOf(ctx);
  ownership.disowned.delete(runId);
  ownership.owned.add(runId);
  ensureHeartbeat(ctx);
}

/** Forgets a run this process stopped driving. The row's columns are left as they are. */
export function releaseRun(ctx: AppContext, runId: string): void {
  const ownership = ctx.ownership;
  if (!ownership) return;
  ownership.owned.delete(runId);
  ownership.disowned.delete(runId);
  ownership.onDisown.delete(runId);
  if (ownership.owned.size === 0) stopHeartbeat(ctx);
}

/**
 * "Still mine or nobody's". Nobody's covers runner-executed runs and runs
 * released on shutdown.
 */
export function ownedByMeOrNobody(ctx: AppContext): SQL {
  return or(isNull(agentRuns.ownerId), eq(agentRuns.ownerId, ownershipOf(ctx).instanceId))!;
}

/**
 * Stops writing for a run another process owns. The stream keeps running,
 * since closing it could end the exec session the new owner shares. Hold
 * timers are cleared.
 */
export function disownRun(ctx: AppContext, runId: string): void {
  const ownership = ownershipOf(ctx);
  if (!ownership.owned.has(runId) && ownership.disowned.has(runId)) return;
  ownership.owned.delete(runId);
  ownership.disowned.add(runId);
  // Nothing here may reach the agent any more, not even a cancel, which is
  // the new owner's.
  ctx.liveInputs.delete(runId);
  ctx.running.delete(runId);
  const hook = ownership.onDisown.get(runId);
  ownership.onDisown.delete(runId);
  try {
    hook?.();
  } catch (err) {
    console.warn(`could not let go of run ${runId} cleanly:`, err);
  }
  console.warn(`run ${runId} is now driven by another server; this process stops writing for it`);
  if (ownership.owned.size === 0) stopHeartbeat(ctx);
}

/**
 * Whether this process may still end a run's stdin, asked of the row: a
 * machine resuming from a suspend fires its hold timer before the heartbeat
 * notices the run was adopted. A failed read answers no.
 */
export async function confirmRunOwnership(ctx: AppContext, runId: string): Promise<boolean> {
  if (yielded(ctx, runId)) return false;
  try {
    const [row] = await ctx.db
      .select({ ownerId: agentRuns.ownerId })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!row) return false;
    if (row.ownerId === null || row.ownerId === ownershipOf(ctx).instanceId) return true;
    disownRun(ctx, runId);
    return false;
  } catch (err) {
    console.warn(`could not confirm who owns run ${runId}; leaving its stdin open:`, err);
    return false;
  }
}

/**
 * Closes the agent's stdin unless this process was disowned of the run. A
 * draining process still closes.
 */
export function endStdinUnlessDisowned(ctx: AppContext, runId: string, channel: { end(): void } | null | undefined): void {
  if (ctx.ownership?.disowned.has(runId)) return;
  channel?.end();
}

/**
 * Renews the lease on every held run in one statement, and disowns any no
 * longer owned.
 */
export async function heartbeatOwnedRuns(ctx: AppContext): Promise<{ renewed: string[]; disowned: string[] }> {
  const ownership = ctx.ownership;
  if (!ownership || ownership.owned.size === 0 || ctx.draining) return { renewed: [], disowned: [] };
  const held = [...ownership.owned];
  const renewed = await ctx.db
    .update(agentRuns)
    .set({ ownerHeartbeatAt: new Date() })
    .where(
      and(
        inArray(agentRuns.id, held),
        eq(agentRuns.ownerId, ownership.instanceId),
        inArray(agentRuns.status, [...HELD_STATUSES]),
      ),
    )
    .returning({ id: agentRuns.id });
  const renewedIds = new Set(renewed.map((row) => row.id));
  const missing = held.filter((id) => !renewedIds.has(id));
  const disowned: string[] = [];
  if (missing.length > 0) {
    const rows = await ctx.db
      .select({ id: agentRuns.id, ownerId: agentRuns.ownerId, status: agentRuns.status })
      .from(agentRuns)
      .where(inArray(agentRuns.id, missing));
    for (const row of rows) {
      // Taken: another process's name is on a run held here. A terminal
      // status under this process's name is a loop that just finished, and a
      // deleted row is nobody's.
      if (row.ownerId !== null && row.ownerId !== ownership.instanceId && (HELD_STATUSES as readonly string[]).includes(row.status)) {
        disownRun(ctx, row.id);
        disowned.push(row.id);
      }
    }
  }
  return { renewed: [...renewedIds], disowned };
}

function ensureHeartbeat(ctx: AppContext): void {
  const ownership = ownershipOf(ctx);
  if (ownership.heartbeat) return;
  ownership.heartbeat = setInterval(() => {
    heartbeatOwnedRuns(ctx).catch((err: unknown) => {
      // One missed beat is inside the lease. Several mean the database is
      // unreachable, and the next successful beat says who owns the runs.
      console.warn("could not renew the lease on this server's runs:", err);
    });
  }, RUN_HEARTBEAT_MS);
  ownership.heartbeat.unref?.();
}

export function stopHeartbeat(ctx: AppContext): void {
  const ownership = ctx.ownership;
  if (!ownership?.heartbeat) return;
  clearInterval(ownership.heartbeat);
  delete ownership.heartbeat;
}

/**
 * Releases every held run on shutdown and announces each, so a live server
 * adopts at once. Must run before the pool closes.
 */
export async function releaseOwnedRuns(ctx: AppContext): Promise<string[]> {
  stopHeartbeat(ctx);
  const ownership = ctx.ownership;
  if (!ownership || ownership.owned.size === 0) return [];
  const released = await ctx.db
    .update(agentRuns)
    .set({ ownerId: null, ownerHeartbeatAt: null })
    .where(
      and(
        inArray(agentRuns.id, [...ownership.owned]),
        eq(agentRuns.ownerId, ownership.instanceId),
        inArray(agentRuns.status, [...HELD_STATUSES]),
      ),
    )
    .returning({ id: agentRuns.id });
  for (const row of released) ctx.bus.emitRunControl({ runId: row.id, action: "released" });
  ownership.owned.clear();
  return released.map((row) => row.id);
}

/**
 * A run nobody drives: no owner, or a heartbeat older than the lease. Never a
 * run this process holds in memory, however stale the row: adopting it would
 * put a second reader on a live agent.
 */
function orphanCondition(ctx: AppContext, leaseMs: number): SQL {
  const ownership = ownershipOf(ctx);
  const stale = or(
    isNull(agentRuns.ownerId),
    isNull(agentRuns.ownerHeartbeatAt),
    lt(agentRuns.ownerHeartbeatAt, sql`now() - make_interval(secs => ${leaseMs / 1000})`),
  )!;
  const notMine = or(isNull(agentRuns.ownerId), ne(agentRuns.ownerId, ownership.instanceId))!;
  const notHeld = ownership.owned.size > 0 ? notInArray(agentRuns.id, [...ownership.owned]) : undefined;
  return and(eq(agentRuns.executor, "server"), inArray(agentRuns.status, [...HELD_STATUSES]), stale, notMine, notHeld)!;
}

/** Server runs nobody is driving, for boot recovery and the reap sweep. */
export async function orphanedRuns(ctx: AppContext, leaseMs: number = RUN_LEASE_MS) {
  return ctx.db.select().from(agentRuns).where(orphanCondition(ctx, leaseMs));
}

/**
 * Takes an orphaned run by compare and set on the stale lease, so exactly one
 * server wins.
 */
export async function adoptRun(ctx: AppContext, runId: string, leaseMs: number = RUN_LEASE_MS): Promise<boolean> {
  if (ownershipOf(ctx).owned.has(runId)) return false; // already this process's, whatever the row says
  const [adopted] = await ctx.db
    .update(agentRuns)
    .set(ownershipClaim(ctx))
    .where(and(eq(agentRuns.id, runId), orphanCondition(ctx, leaseMs)))
    .returning({ id: agentRuns.id });
  if (!adopted) return false;
  holdRun(ctx, runId);
  return true;
}

/** Runs a task at most once at a time, with at most one more queued behind it. */
export function coalesced(task: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  const run = async (): Promise<void> => {
    do {
      again = false;
      await task();
    } while (again);
  };
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = run().finally(() => {
      running = null;
    });
    return running;
  };
}

/**
 * Stops a run's agent wherever it is driven: locally, and by a control for
 * every other process.
 */
export function requestRunAbort(ctx: AppContext, runId: string): void {
  ctx.running.get(runId)?.abort();
  ctx.bus.emitRunControl({ runId, action: "cancel" });
}

/** Tells whichever process holds the run that committed message rows are waiting. */
export function nudgeRun(ctx: AppContext, runId: string): void {
  ctx.bus.emitRunControl({ runId, action: "nudge" });
}

/**
 * Stops the current turn without ending the run, locally or through the
 * holder ("requested").
 */
export function requestRunInterrupt(ctx: AppContext, runId: string): InterruptOutcome | "requested" {
  const local = ctx.liveInputs.get(runId);
  if (local) return local.interrupt?.() ?? "closed";
  ctx.bus.emitRunControl({ runId, action: "interrupt" });
  return "requested";
}

/**
 * What a process does with a run control. One for a run it does not hold is
 * ignored, except a release.
 */
export interface RunControlDeps {
  adopt(): Promise<void>;
  /** Runs the swarm tick for a planner this process holds waiting between turns. */
  tickHeldPlanner(runId: string): Promise<void>;
}

export function handleRunControl(ctx: AppContext, control: RunControl, deps: RunControlDeps): void {
  const report = (source: string) => (err: unknown) => {
    console.warn(`could not act on ${control.action} for run ${control.runId}:`, err);
    ctx.analytics?.captureException(err, null, null, { run_id: control.runId, source });
  };
  switch (control.action) {
    case "cancel":
      ctx.running.get(control.runId)?.abort();
      return;
    case "nudge": {
      const live = ctx.liveInputs.get(control.runId);
      if (!live?.pump) return;
      live.pump().catch(report("run_nudge"));
      return;
    }
    case "close":
      ctx.liveInputs.get(control.runId)?.close?.();
      return;
    case "release": {
      // Only a waiting session: a working agent keeps its turn.
      const live = ctx.liveInputs.get(control.runId);
      if (live?.waiting?.()) live.close?.();
      return;
    }
    case "interrupt":
      ctx.liveInputs.get(control.runId)?.interrupt?.();
      return;
    case "tick": {
      const live = ctx.liveInputs.get(control.runId);
      if (!live?.waiting?.()) return;
      deps.tickHeldPlanner(control.runId).catch(report("planner_tick"));
      return;
    }
    case "released":
      deps.adopt().catch(report("run_adopt"));
      return;
    case "queued":
      for (const id of ctx.runWorkers ?? []) ctx.boss.notifyWorker(id);
      return;
  }
}
