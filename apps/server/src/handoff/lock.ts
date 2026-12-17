import { isNull } from "drizzle-orm";
import { features } from "@bento/db";

/** A move the app stopped driving (a crash, a closed lid) frees its card after this. */
export const MOVE_LOCK_MS = 10 * 60_000;

/** A moved card's worktree stays this long on the machine it left, then goes. */
export const MOVED_WORKSPACE_KEEP_MS = 5 * 24 * 60 * 60_000;

export const CARD_MOVED = "CARD_MOVED";
export const CARD_MOVING = "CARD_MOVING";
export const HANDOFF_STALE = "HANDOFF_STALE";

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
