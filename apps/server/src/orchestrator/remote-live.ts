import { eq } from "drizzle-orm";
import { getAdapter } from "@bento/agents";
import { agentProfiles, agentRuns } from "@bento/db";
import type { AppContext } from "../context.js";
import { nudgeRun } from "./run-ownership.js";

/** How long a message route waits for another server to take a message. */
export const REMOTE_DELIVERY_WAIT_MS = 1_000;
const REMOTE_DELIVERY_POLL_MS = 100;

/**
 * Nudges whichever process holds the run, then polls the message row for
 * about a second and answers live once the holder marks it sent. Call after
 * the row's transaction commits.
 */
export async function nudgeAndAwaitSent(
  ctx: AppContext,
  runId: string,
  isSent: () => Promise<boolean>,
  waitMs: number = REMOTE_DELIVERY_WAIT_MS,
): Promise<boolean> {
  nudgeRun(ctx, runId);
  const deadline = Date.now() + waitMs;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, REMOTE_DELIVERY_POLL_MS));
    if (await isSent()) return true;
    if (Date.now() >= deadline) return false;
  }
}

/** How a run's tool treats a message that arrives mid task, from its adapter. */
export async function liveDeliveryOf(ctx: AppContext, runId: string): Promise<"steer" | "queue" | null> {
  const [row] = await ctx.db
    .select({ cli: agentProfiles.cli })
    .from(agentRuns)
    .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row) return null;
  try {
    return getAdapter(row.cli as Parameters<typeof getAdapter>[0]).live?.delivery ?? null;
  } catch {
    return null;
  }
}
