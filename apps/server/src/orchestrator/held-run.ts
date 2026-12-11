import { and, eq, inArray } from "drizzle-orm";
import { agentRuns } from "@bento/db";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/**
 * How long a door waits for a held agent to let go of its card.
 *
 * Closing stdin ends the CLI in about a second; what follows is the
 * run's ordinary settlement (its artifacts read out of the sandbox, its
 * branch pushed when the stage publishes), which is usually a few
 * seconds and occasionally a slow push.
 */
export const HELD_RUN_RELEASE_MS = 20_000;

type Releasing = Pick<AppContext, "db" | "bus">;

/** The card's runs that are queued or working. */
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
 * Ends the agent a card is holding open between turns, so whatever
 * needs the card next finds it idle.
 *
 * A live session stays open after a turn so the next message reaches
 * the same process (see shouldHoldLiveSession), and for as long as it
 * does the card has an active run: one card, one agent. When that hold
 * was ninety seconds, everything else simply waited it out. Half an
 * hour is not something an approval, a drag, or a run a person starts
 * by hand can wait for, so each of those doors asks here first. The
 * agent is not stopped: it finished its turn and is doing nothing, so
 * its stdin is closed and the run ends as succeeded, with its cost,
 * artifacts and branch settled the way any finished run's are, and its
 * session id kept for the next run to continue.
 *
 * Answers what the caller can do next:
 *
 * - "idle": no run is queued or working on the card (there was none,
 *   or the held one has now ended).
 * - "working": an agent is in the middle of a turn, or a run is queued
 *   or starting. Nothing was asked of it; the card is busy in the
 *   ordinary sense. So is a held agent already on `keepStageId`, the
 *   stage the caller is moving the card into: that is the conversation
 *   the move is for, not one in its way.
 * - "releasing": the held agent was told to end and had not finished
 *   settling within `waitMs`. It will; the caller decides whether to
 *   come back.
 *
 * The request goes over the bus like every other reach into a run, so
 * it works from a process that does not hold the session. Which runs
 * are waiting is read from the turn state the holder announces on the
 * same bus, which every process keeps.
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
 * Runs `task` once the card has no run left, for a caller whose release
 * outlasted its wait. In this process only, and only for a while: a
 * restart in between drops it, which leaves the card where a slow
 * release always left it, waiting for a person.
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
