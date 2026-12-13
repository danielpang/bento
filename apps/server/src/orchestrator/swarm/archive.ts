import { and, eq, ne } from "drizzle-orm";
import { sandboxes, swarms, type Db } from "@bento/db";
import type { SandboxHandle } from "@bento/sandbox";
import type { SandboxDrivers } from "../../context.js";
import { driverForSandbox } from "../sandbox-driver.js";

/**
 * Pausing a swarm checkpoints its machines so a resume starts where it
 * stopped; archiving one reaps them and keeps the rows. Neither runs inline
 * in the request: the provider is a network call away.
 */

export type ArchiveWriter = Pick<Db, "select" | "update">;

export interface CheckpointResult {
  checkpointed: { sandboxId: string; checkpointId: string }[];
  skipped: string | null;
}

export async function liveSwarmSandboxes(
  db: ArchiveWriter,
  swarmId: string,
): Promise<(typeof sandboxes.$inferSelect)[]> {
  return db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.swarmId, swarmId), ne(sandboxes.status, "destroyed")));
}

/**
 * Snapshots every machine a paused swarm holds, workers' included. A failed
 * snapshot is logged and skipped: the pause has already happened.
 */
export async function checkpointSwarmSandboxes(
  db: ArchiveWriter,
  drivers: SandboxDrivers,
  swarmId: string,
  label: string,
): Promise<CheckpointResult> {
  const rows = await liveSwarmSandboxes(db, swarmId);
  if (rows.length === 0) return { checkpointed: [], skipped: "this swarm holds no machine" };

  const checkpointed: { sandboxId: string; checkpointId: string }[] = [];
  let canSnapshot = false;
  for (const row of rows) {
    const driver = driverForSandbox(drivers, row);
    if (!driver.snapshot) continue;
    canSnapshot = true;
    const handle: SandboxHandle = {
      externalId: row.externalId,
      provider: driver.provider,
      workdir: row.workdir,
    };
    try {
      const checkpointId = await driver.snapshot(handle, label);
      await db
        .update(sandboxes)
        // Hibernated: nothing is working in this machine and it has a point
        // to come back to.
        .set({ checkpointId, status: "hibernated", updatedAt: new Date() })
        .where(eq(sandboxes.id, row.id));
      checkpointed.push({ sandboxId: row.id, checkpointId });
    } catch (err) {
      console.error(
        `could not checkpoint sandbox ${row.externalId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!canSnapshot) {
    return { checkpointed: [], skipped: "this deployment's sandboxes cannot be snapshotted" };
  }
  return { checkpointed, skipped: null };
}

/**
 * Archiving reaps machines only when the swarm is finished; one archived
 * while running keeps them.
 */
export function archiveReapsSandboxes(swarm: Pick<typeof swarms.$inferSelect, "status">): boolean {
  return ["done", "failed", "cancelled", "budget_exhausted", "timed_out"].includes(swarm.status);
}
