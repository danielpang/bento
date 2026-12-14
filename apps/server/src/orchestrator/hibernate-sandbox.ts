import { sandboxHasUsage } from "./sandbox-usage.js";
import { sandboxOperation } from "./sandbox-operations.js";
import { and, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { agentProfiles, agentRuns, sandboxes, swarmLandings, swarms } from "@bento/db";
import {
  ModalDriver,
  canHibernate,
  MODAL_REPO_PREPARE_TIMEOUT_MS,
  MODAL_WARM_WINDOW_MS,
  SandboxImageLost,
  type SandboxDriver,
  type SandboxHandle,
} from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { driverForSandbox } from "./sandbox-driver.js";
import { modalNetworkForProject, organizationRestrictsNetwork } from "./sandbox-network.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/** How long a landing in flight counts as using its machines. */
export const LANDING_ACTIVITY_MAX_MS = 30 * 60 * 1000;

/** Queued when a Modal run finishes. Fires after the warm window. */
export const HIBERNATE_SANDBOX_QUEUE = "sandbox.hibernate";

/** Nightly, and once at boot beside the finished-card sweep. */
export const MODAL_SWEEP_QUEUE = "sandbox.modal-sweep";

export { MODAL_WARM_WINDOW_MS };

/**
 * The row is inserted only after every repository clone, so the grace
 * outlasts two clones plus setup. An active run is spared at any age.
 */
export const MODAL_SWEEP_GRACE_MS = 2 * MODAL_REPO_PREPARE_TIMEOUT_MS + 15 * 60 * 1000;

/** Queues a hibernation after the warm window. A duplicate job is harmless. */
export async function armSandboxHibernation(
  ctx: AppContext,
  sandboxId: string,
  delayMs?: number,
  incarnation?: Pick<typeof sandboxes.$inferSelect, "generation" | "provider">,
): Promise<void> {
  // A transactional caller supplies its returned row instead of rereading outside it.
  const [target] = incarnation
    ? [incarnation]
    : await ctx.db.select({ generation: sandboxes.generation, provider: sandboxes.provider }).from(sandboxes).where(eq(sandboxes.id, sandboxId));
  if (!target) return;
  const idleMs = driverForSandbox(ctx.drivers, target).persistence?.idleMs ?? MODAL_WARM_WINDOW_MS;
  await ctx.boss.send(
    HIBERNATE_SANDBOX_QUEUE,
    { sandboxId, generation: target.generation },
    { startAfter: new Date(Date.now() + (delayMs ?? idleMs)) },
  );
}

/**
 * The warm window left since the machine's last use; zero when never stamped.
 * A re-armed job can otherwise fire seconds after a run ends.
 */
export function warmWindowLeftMs(lastUsedAt: Date | null, now: number = Date.now(), idleMs = MODAL_WARM_WINDOW_MS): number {
  if (!lastUsedAt) return 0;
  return Math.max(0, lastUsedAt.getTime() + idleMs - now);
}

/** Re-arm on a skip that no later finish will arm: a busy row, or a run still going. */
function shouldRearmHibernation(
  row: { provider: string; status: string },
  activeRun: boolean,
  supported = row.provider === "modal",
): boolean {
  if (!supported) return false;
  if (row.status === "hibernated" || row.status === "destroyed") return false;
  return activeRun || row.status === "busy";
}

/**
 * A run queued, starting, or running on this machine's workspace: by feature
 * for a card, swarm for a swarm, task for a worker. A swarm's machines also
 * count a landing in flight.
 */
async function workspaceHasActiveRun(
  db: { select: AppContext["db"]["select"] },
  row: { featureId: string | null; swarmId: string | null; swarmTaskId: string | null },
): Promise<boolean> {
  if (row.featureId) {
    const rows = await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.featureId, row.featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
      .limit(1);
    return rows.length > 0;
  }
  if (row.swarmId) {
    const rows = await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.swarmId, row.swarmId),
          row.swarmTaskId ? eq(agentRuns.swarmTaskId, row.swarmTaskId) : isNull(agentRuns.swarmTaskId),
          inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
        ),
      )
      .limit(1);
    if (rows.length > 0) return true;
    /*
     * A landing in flight uses both machines as a run does, and can outlast
     * the warm window.
     */
    const landings = await db
      .select({ id: swarmLandings.id })
      .from(swarmLandings)
      .where(
        and(
          eq(swarmLandings.swarmId, row.swarmId),
          eq(swarmLandings.status, "landing"),
          // A row whose job died says "landing" forever, so past this age it
          // no longer counts.
          gt(swarmLandings.startedAt, new Date(Date.now() - LANDING_ACTIVITY_MAX_MS)),
          ...(row.swarmTaskId ? [eq(swarmLandings.taskId, row.swarmTaskId)] : []),
        ),
      )
      .limit(1);
    return landings.length > 0;
  }
  return false;
}

/** Whether hibernation should skip this row: still in use, already down, or not Modal. */
export function hibernateShouldSkip(
  row: { provider: string; status: string } | null | undefined,
  activeRun: boolean,
  supported = row?.provider === "modal",
): boolean {
  if (!row || !supported) return true;
  if (row.status === "hibernated" || row.status === "destroyed") return true;
  if (activeRun) return true;
  return false;
}

/**
 * A finished Modal run stays warm for five minutes, then is snapshotted. The
 * row is ready meanwhile, so the next run sees a live machine.
 */
export async function scheduleSandboxHibernation(ctx: AppContext, runId: string): Promise<void> {
  const [row] = await ctx.db
    .select({
      sandboxId: agentRuns.sandboxId,
      provider: sandboxes.provider,
      status: sandboxes.status,
    })
    .from(agentRuns)
    .innerJoin(sandboxes, eq(sandboxes.id, agentRuns.sandboxId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row?.sandboxId || !canHibernate(driverForSandbox(ctx.drivers, row))) return;
  const [updated] = await ctx.db
    .update(sandboxes)
    .set({ status: "ready", lastUsedAt: new Date() })
    .where(and(eq(sandboxes.id, row.sandboxId), eq(sandboxes.provider, row.provider), eq(sandboxes.status, "busy")))
    .returning({ id: sandboxes.id });
  if (updated) {
    await armSandboxHibernation(ctx, row.sandboxId);
    return;
  }
  // The row was already ready: arm the job anyway, or the machine runs until
  // the 24 hour cap.
  const [current] = await ctx.db
    .select({ status: sandboxes.status, provider: sandboxes.provider })
    .from(sandboxes)
    .where(eq(sandboxes.id, row.sandboxId))
    .limit(1);
  if (current && canHibernate(driverForSandbox(ctx.drivers, current)) && current.status === "ready") {
    await armSandboxHibernation(ctx, row.sandboxId);
  }
}

/**
 * Snapshot, then stop, unless a run took the machine. The lock is held across
 * the stop. A missing exit snapshot clears the stored image.
 */
export async function hibernateSandbox(ctx: AppContext, sandboxId: string, generation?: number): Promise<void> {
  const [row] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!row || (generation !== undefined && row.generation !== generation)) return;
  const driver = driverForSandbox(ctx.drivers, row, ctx);
  if (!canHibernate(driver)) return;
  const idleMs = driver.persistence?.idleMs ?? MODAL_WARM_WINDOW_MS;
  const active = await workspaceHasActiveRun(ctx.db, row);
  /*
   * Busy with nothing running: the finish that makes the row ready never ran.
   * It is ready from now, with a whole warm window.
   */
  if (row.status === "busy" && !active) {
    const [released] = await ctx.db
      .update(sandboxes)
      .set({ status: "ready", lastUsedAt: new Date() })
      .where(and(eq(sandboxes.id, row.id), eq(sandboxes.status, "busy")))
      .returning({ id: sandboxes.id });
    if (released) {
      console.log(`sandbox ${row.externalId} was busy with no run in it; ready again`);
      await armSandboxHibernation(ctx, row.id);
      return;
    }
    // Something else moved the row first; the next job decides.
    await armSandboxHibernation(ctx, row.id);
    return;
  }
  if (hibernateShouldSkip(row, active, true) || shouldRearmHibernation(row, active, true)) {
    if (shouldRearmHibernation(row, active, true)) await armSandboxHibernation(ctx, row.id);
    return;
  }
  const warmLeft = warmWindowLeftMs(row.lastUsedAt, Date.now(), idleMs);
  if (warmLeft > 0) {
    await armSandboxHibernation(ctx, row.id, warmLeft);
    return;
  }

  const result = await driver.hibernate(
    {
      externalId: row.externalId,
      provider: driver.provider,
      workdir: row.workdir,
      ...(row.imageRef ? { imageRef: row.imageRef } : {}),
    },
    {
      finish: async (apply) => {
        let wrote = false;
        await ctx.db.transaction(async (tx) => {
          // The lock startRunIfIdle takes, held across the stop, so a start
          // either waits until the machine is down or is seen here and left
          // running. A card locks its feature, a swarm its swarm row.
          if (row.featureId) {
            await tx.execute(sql`select id from features where id = ${row.featureId} for update`);
          } else if (row.swarmId) {
            await tx.execute(sql`select id from swarms where id = ${row.swarmId} for update`);
          }
          await tx.execute(sql`select id from sandboxes where id = ${row.id} for update`);
          const [current] = await tx
            .select({ status: sandboxes.status, lastUsedAt: sandboxes.lastUsedAt, generation: sandboxes.generation })
            .from(sandboxes)
            .where(eq(sandboxes.id, row.id))
            .limit(1);
          const stillActive = await workspaceHasActiveRun(tx, row);
          if (!current || current.generation !== row.generation || current.status !== "ready" || stillActive) return;
          // Something read from the machine during the snapshot, so its warm
          // window restarts from there.
          if (warmWindowLeftMs(current.lastUsedAt, Date.now(), idleMs) > 0) return;
          if (await sandboxHasUsage(tx, row.id)) return;
          const imageId = await sandboxOperation(ctx, { projectId: row.projectId, workspaceKey: row.id, provider: row.provider, action: "hibernate",
            handle: { externalId: row.externalId, provider: row.provider, workdir: row.workdir } }, async (recordHandle) => {
            const image = await apply();
            if (image) await recordHandle({ externalId: row.externalId, provider: row.provider, workdir: row.workdir, imageRef: image });
            return image;
          });
          const [updated] = await tx
            .update(sandboxes)
            .set({
              status: "hibernated",
              imageRef: imageId,
              lastUsedAt: new Date(),
            })
            .where(and(eq(sandboxes.id, row.id), eq(sandboxes.status, "ready")))
            .returning({ id: sandboxes.id });
          wrote = Boolean(updated);
        });
        return wrote;
      },
    },
  );
  if (result.committed) return;
  const [after] = await ctx.db
    .select({ status: sandboxes.status, provider: sandboxes.provider, lastUsedAt: sandboxes.lastUsedAt })
    .from(sandboxes)
    .where(eq(sandboxes.id, row.id))
    .limit(1);
  if (after && canHibernate(driverForSandbox(ctx.drivers, after)) && after.status !== "hibernated" && after.status !== "destroyed") {
    await armSandboxHibernation(ctx, row.id, warmWindowLeftMs(after.lastUsedAt, Date.now(), idleMs) || idleMs);
  }
}

/**
 * The machine a row names is gone for good (a sprite that no longer exists, a
 * Modal box with no snapshot), and the row says so. Never thrown for a failed
 * lookup. The caller takes its gone path.
 */
export class SandboxGone extends Error {
  readonly sandboxId: string;
  readonly externalId: string;

  constructor(row: { id: string; externalId: string }, message?: string, cause?: unknown) {
    super(message ?? `sandbox ${row.externalId} no longer exists`, cause === undefined ? undefined : { cause });
    this.name = "SandboxGone";
    this.sandboxId = row.id;
    this.externalId = row.externalId;
  }
}

/** Marks a row destroyed only if it still names the machine found gone. */
async function markSandboxGone(
  ctx: AppContext,
  row: Pick<typeof sandboxes.$inferSelect, "id" | "status" | "externalId" | "provider">,
): Promise<boolean> {
  const [updated] = await ctx.db
    .update(sandboxes)
    .set({ status: "destroyed" })
    .where(
      and(
        eq(sandboxes.id, row.id),
        eq(sandboxes.status, row.status),
        eq(sandboxes.externalId, row.externalId),
        eq(sandboxes.provider, row.provider),
      ),
    )
    .returning({ id: sandboxes.id });
  if (updated) console.warn(`sandbox ${row.externalId} is gone; its row now says destroyed`);
  return Boolean(updated);
}

/**
 * Boots a hibernated machine for a reader that is not a run. Records the
 * image booted from and returns to ready through markSandboxAwake, with the
 * `network` its runs would get. A row reaped during the boot has the new
 * machine destroyed. No snapshot left means gone.
 */
export async function wakeHibernatedSandbox(
  ctx: AppContext,
  row: typeof sandboxes.$inferSelect,
  network: Pick<SandboxHandle, "network" | "allowedHosts">,
): Promise<void> {
  if (row.status !== "hibernated") return;
  const driver = driverForSandbox(ctx.drivers, row, ctx);
  if (!driver.wake) return;
  const woke = await wakeOrMarkGone(ctx, driver, row, network);
  const awake = await markSandboxAwake(ctx.db, ctx, row.id, woke.imageRef);
  if (awake) return;
  const [current] = await ctx.db
    .select({ status: sandboxes.status })
    .from(sandboxes)
    .where(eq(sandboxes.id, row.id))
    .limit(1);
  // Ready or busy: a run's provision got there first and owns it now.
  if (current && current.status !== "destroyed") return;
  if (woke.booted) {
    await driver.destroy({ externalId: row.externalId, provider: driver.provider, workdir: row.workdir });
  }
  throw new SandboxGone(row, `sandbox ${row.externalId} was reaped while it was being started`);
}

/**
 * Makes sure a bootable machine is running. With nothing to boot from, the
 * row is marked destroyed and SandboxGone thrown; other failures are
 * rethrown.
 */
async function wakeOrMarkGone(
  ctx: AppContext,
  driver: SandboxDriver,
  row: typeof sandboxes.$inferSelect,
  network: Pick<SandboxHandle, "network" | "allowedHosts">,
): Promise<{ booted: boolean; imageRef?: string }> {
  const handle: SandboxHandle = {
    externalId: row.externalId,
    provider: driver.provider,
    workdir: row.workdir,
    ...(row.imageRef ? { imageRef: row.imageRef } : {}),
    ...network,
  };
  try {
    return await sandboxOperation(ctx, { projectId: row.projectId, workspaceKey: row.id, provider: driver.provider, action: "wake", handle },
      () => driver.wake!(handle, { organizationId: row.organizationId }));
  } catch (err) {
    if (!(err instanceof SandboxImageLost)) throw err;
    await markSandboxGone(ctx, row);
    throw new SandboxGone(row, err.message, err);
  }
}

/**
 * A ready or busy row whose box may have stopped (Modal's 24 hour cap, an
 * outside termination): booted again from its snapshot or image, and
 * hibernation is re-armed.
 */
async function wakeStoppedSandbox(
  ctx: AppContext,
  driver: SandboxDriver,
  row: typeof sandboxes.$inferSelect,
  network: Pick<SandboxHandle, "network" | "allowedHosts">,
): Promise<void> {
  const woke = await wakeOrMarkGone(ctx, driver, row, network);
  if (!woke.booted) return;
  const [updated] = await ctx.db
    .update(sandboxes)
    .set({ status: "ready", generation: sql`${sandboxes.generation} + 1`, lastUsedAt: new Date(), ...(woke.imageRef ? { imageRef: woke.imageRef } : {}) })
    .where(and(eq(sandboxes.id, row.id), inArray(sandboxes.status, ["ready", "busy"])))
    .returning({ provider: sandboxes.provider });
  if (updated) {
    console.log(`sandbox ${row.externalId} had stopped; booted it again from its snapshot`);
    if (canHibernate(driverForSandbox(ctx.drivers, updated))) await armSandboxHibernation(ctx, row.id);
    return;
  }
  const [current] = await ctx.db
    .select({ status: sandboxes.status })
    .from(sandboxes)
    .where(eq(sandboxes.id, row.id))
    .limit(1);
  if (current && current.status !== "destroyed") return;
  await driver.destroy({ externalId: row.externalId, provider: driver.provider, workdir: row.workdir });
  throw new SandboxGone(row, `sandbox ${row.externalId} was reaped while it was being started`);
}

/**
 * Whether a self-waking machine (a sprite) exists. Only a definite "no" marks
 * the row.
 */
async function confirmSandboxExists(
  ctx: AppContext,
  driver: SandboxDriver,
  row: typeof sandboxes.$inferSelect,
): Promise<void> {
  if (!driver.exists || driver.workspace !== "clone") return;
  let present: boolean;
  try {
    present = await driver.exists({ externalId: row.externalId, provider: driver.provider, workdir: row.workdir });
  } catch (err) {
    console.warn(`could not ask whether sandbox ${row.externalId} exists:`, err);
    return;
  }
  if (present) return;
  await markSandboxGone(ctx, row);
  throw new SandboxGone(row);
}

/** Stamps a ready row as used so hibernation does not stop it. False when not ready. */
async function touchReadySandbox(ctx: AppContext, sandboxId: string): Promise<boolean> {
  const [updated] = await ctx.db
    .update(sandboxes)
    .set({ lastUsedAt: new Date() })
    .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.status, "ready")))
    .returning({ id: sandboxes.id });
  return Boolean(updated);
}

/**
 * Marks a machine booted outside a run as ready, stamped and scheduled to
 * hibernate. False when a reap or a run took the row first. `db` may be a
 * tenant transaction.
 */
export async function markSandboxAwake(
  db: Pick<AppContext["db"], "update">,
  ctx: AppContext,
  sandboxId: string,
  imageRef?: string,
): Promise<boolean> {
  const [updated] = await db
    .update(sandboxes)
    .set({ status: "ready", lastUsedAt: new Date(), ...(imageRef ? { imageRef } : {}) })
    .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.status, "hibernated")))
    .returning({ provider: sandboxes.provider, generation: sandboxes.generation });
  if (!updated) return false;
  if (canHibernate(driverForSandbox(ctx.drivers, updated))) await armSandboxHibernation(ctx, sandboxId, undefined, updated);
  return true;
}

/**
 * Makes sure a swarm's or worker's machine is running before a reader that is
 * not a run uses it. Modal: woken if hibernated or stopped, and stamped as
 * used. Sprite: only asked to exist. Gone for good: marked destroyed,
 * SandboxGone thrown. `profileId` names the agent whose network it gets.
 */
export async function wakeSwarmSandbox(
  ctx: AppContext,
  row: typeof sandboxes.$inferSelect,
  swarm: Pick<typeof swarms.$inferSelect, "projectId" | "organizationId">,
  profileId: string | null,
): Promise<void> {
  if (row.status === "destroyed") throw new SandboxGone(row);
  if (row.status === "provisioning") return;
  const driver = driverForSandbox(ctx.drivers, row, ctx);
  if (!driver.wake) {
    await confirmSandboxExists(ctx, driver, row);
    return;
  }
  let current = row;
  if (current.status === "ready" && !(await touchReadySandbox(ctx, current.id))) {
    const [reread] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, row.id)).limit(1);
    if (!reread || reread.status === "destroyed") throw new SandboxGone(row);
    current = reread;
  }
  const network = await swarmSandboxNetwork(ctx, swarm, profileId);
  if (!network) {
    if (current.status === "hibernated") {
      throw new Error(
        `sandbox ${current.externalId} is hibernated, and the agent it was made for is gone, so it cannot be started with this organization's network restriction.`,
      );
    }
    return;
  }
  if (current.status === "hibernated") {
    await wakeHibernatedSandbox(ctx, current, network);
    return;
  }
  if (current.status === "ready" || current.status === "busy") {
    await wakeStoppedSandbox(ctx, driver, current, network);
  }
}

/** The network a swarm machine's runs get, or null when it cannot be built. */
async function swarmSandboxNetwork(
  ctx: AppContext,
  swarm: Pick<typeof swarms.$inferSelect, "projectId" | "organizationId">,
  profileId: string | null,
): Promise<Pick<SandboxHandle, "network" | "allowedHosts"> | null> {
  const [profile] = profileId
    ? await ctx.db
        .select({ cli: agentProfiles.cli, model: agentProfiles.model })
        .from(agentProfiles)
        .where(eq(agentProfiles.id, profileId))
        .limit(1)
    : [];
  if (profile) {
    return modalNetworkForProject(ctx, swarm.projectId, swarm.organizationId, profile.cli, profile.model);
  }
  return (await organizationRestrictsNetwork(ctx, swarm.organizationId)) ? null : {};
}

/** A tag comparable with a uuid column. A swarm's workspace key is not. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Destroys running Modal sandboxes with no live row, matched by name. Each
 * machine is its own attempt, so one failure does not end the sweep.
 */
export async function sweepOrphanModalSandboxes(ctx: AppContext): Promise<void> {
  const driver = ctx.drivers.get("modal");
  if (!(driver instanceof ModalDriver)) return;
  let running: { externalId: string; tags: Record<string, string> }[];
  try {
    running = await driver.listRunning();
  } catch (err) {
    console.warn("could not list Modal sandboxes:", err);
    ctx.analytics?.captureException(err, null, null, { source: "modal_sweep" });
    return;
  }
  for (const item of running) {
    const featureId = item.tags.bento_feature;
    if (!featureId) continue;
    try {
      await sweepOrphanModalSandbox(ctx, driver, item, featureId);
    } catch (err) {
      console.warn(`could not sweep Modal sandbox ${item.externalId}:`, err);
      ctx.analytics?.captureException(err, null, null, {
        source: "modal_sweep",
        sandbox: item.externalId,
      });
    }
  }
}

async function sweepOrphanModalSandbox(
  ctx: AppContext,
  driver: ModalDriver,
  item: { externalId: string; tags: Record<string, string> },
  featureId: string,
): Promise<void> {
  if (UUID.test(featureId)) {
    const [activeRun] = await ctx.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
      .limit(1);
    if (activeRun) return;
  }
  // A swarm's tag is its workspace key, which the check above cannot see. A
  // run that still points at this machine spares it, even when its row was
  // marked destroyed during boot.
  const [activeOnMachine] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .innerJoin(sandboxes, eq(sandboxes.id, agentRuns.sandboxId))
    .where(and(eq(sandboxes.externalId, item.externalId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  if (activeOnMachine) return;
  const created = Number(item.tags.bento_created ?? "0");
  if (Number.isFinite(created) && created > 0 && Date.now() - created < MODAL_SWEEP_GRACE_MS) return;
  const [live] = await ctx.db
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(and(eq(sandboxes.externalId, item.externalId), ne(sandboxes.status, "destroyed")))
    .limit(1);
  if (live) return;
  await driver.destroy({
    externalId: item.externalId,
    provider: "modal",
    workdir: "/workspace",
  });
  console.log(`destroyed orphan Modal sandbox ${item.externalId}`);
}

// Compatibility for integrations importing the previous names.
export { armSandboxHibernation as armModalHibernation, scheduleSandboxHibernation as scheduleModalHibernation };
