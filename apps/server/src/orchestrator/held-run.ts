import { and, eq, inArray } from "drizzle-orm";
import { agentRuns } from "@bento/db";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/**
 * How long a door waits for a held agent to let go: stdin closes in about a
 * second, then the run settles.
 */
export const HELD_RUN_RELEASE_MS = 20_000;

type Releasing = Pick<AppContext, "db" | "bus">;

async function activeRuns(ctx: Releasing, featureId: string): Promise<{ id: string; stageId: string | null }[]> {
  return ctx.db
    .select({ id: agentRuns.id, stageId: agentRuns.stageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
}

async function activeRunIds(ctx: Releasing, featureId: string): Promise<string[]> {
  return (await activeRuns(ctx, featureId)).map((row) => row.id);
}

/**
 * Releases the agent a card holds open between turns: stdin is closed and the
 * run ends succeeded with its session kept. Answers "idle", "working"
 * (nothing was asked of it), or "releasing" (not settled within `waitMs`).
 * Sent over the bus, so any process can ask.
 */
export async function releaseHeldRuns(
  ctx: Releasing,
  featureId: string,
  { waitMs = HELD_RUN_RELEASE_MS, keepStageId }: { waitMs?: number; keepStageId?: string } = {},
): Promise<"idle" | "working" | "releasing"> {
  const active = await activeRuns(ctx, featureId);
  if (active.length === 0) return "idle";
  if (active.some((run) => ctx.bus.runTurn(run.id) !== "waiting")) return "working";
  if (keepStageId && active.some((run) => run.stageId === keepStageId)) return "working";
  for (const run of active) ctx.bus.emitRunControl({ runId: run.id, action: "release" });

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if ((await activeRunIds(ctx, featureId)).length === 0) return "idle";
  }
  return "releasing";
}

/**
 * Runs `task` once the card has no run left. In this process only; a restart
 * drops it.
 */
export function afterRelease(ctx: Releasing, featureId: string, task: () => Promise<void>, giveUpMs = 5 * 60_000): void {
  const deadline = Date.now() + giveUpMs;
  const poll = async (): Promise<void> => {
    if (Date.now() > deadline) return;
    if ((await activeRunIds(ctx, featureId)).length > 0) {
      const timer = setTimeout(() => void poll().catch(report), 1_000);
      timer.unref?.();
      return;
    }
    await task();
  };
  const report = (err: unknown) => console.warn(`could not carry on with card ${featureId} after its held agent ended:`, err);
  void poll().catch(report);
}
