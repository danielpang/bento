import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { agentRuns, featureMessages, features, type Db } from "@bento/db";
import type { AppContext } from "../context.js";

/** A move the app stopped driving (a crash, a closed lid) frees its card after this. */
export const MOVE_LOCK_MS = 10 * 60_000;

/** A moved card's worktree stays this long on the machine it left, then goes. */
export const MOVED_WORKSPACE_KEEP_MS = 5 * 24 * 60 * 60_000;

export const CARD_MOVED = "CARD_MOVED";
export const CARD_MOVING = "CARD_MOVING";
export const HANDOFF_STALE = "HANDOFF_STALE";

// start-run.ts imports this module, so its status list is not imported back.
const ACTIVE = ["queued", "starting", "running"] as const;

export interface MoveState {
  movingSince: Date | string | null;
  movedTo: string | null;
}

export function moveLocked(card: MoveState, now = Date.now()): boolean {
  if (!card.movingSince) return false;
  return now - new Date(card.movingSince).getTime() < MOVE_LOCK_MS;
}

/** Why nothing may start on this card here, or null. */
export function moveRefusal(card: MoveState): { error: string; code: string } | null {
  if (card.movedTo) {
    return { error: `This card moved to ${card.movedTo}. Open it there to continue.`, code: CARD_MOVED };
  }
  if (moveLocked(card)) {
    return { error: "This card is moving to another machine. Try again once the move ends.", code: CARD_MOVING };
  }
  return null;
}

/** A pointer to a card on another machine: lists for agents and pull requests leave it out. */
export const NOT_MOVED = isNull(features.movedTo);

export async function activeRun(db: Db, featureId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE)))
    .limit(1);
  return row?.id ?? null;
}

/** A run or a message that arrived after the lock was last renewed. */
export async function usedSince(db: Db, featureId: string, since: Date): Promise<boolean> {
  const [run] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), gt(agentRuns.queuedAt, since)))
    .limit(1);
  if (run || (await activeRun(db, featureId))) return true;
  const [message] = await db
    .select({ id: featureMessages.id })
    .from(featureMessages)
    .where(and(eq(featureMessages.featureId, featureId), gt(featureMessages.createdAt, since)))
    .limit(1);
  return Boolean(message);
}

/** Every active run is a held agent waiting for its next message. */
export async function heldOnly(ctx: AppContext, featureId: string): Promise<boolean> {
  const rows = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE)));
  return rows.length > 0 && rows.every((r) => ctx.bus.runTurn(r.id) === "waiting");
}
