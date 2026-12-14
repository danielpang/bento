import type { AgentEvent, TurnState } from "@bento/core";

/**
 * The composer's Stop. On an interruptible agent it stops the running turn
 * and the run stays open; with no turn it rests. Elsewhere it ends the run.
 */
export type StopAction = "interrupt" | "end" | "none";

export function stopAction(canInterrupt: boolean, events: readonly AgentEvent[], turn: TurnState | null = null): StopAction {
  if (!canInterrupt) return "end";
  return turnRunning(events, turn) ? "interrupt" : "none";
}

/**
 * Whether the agent is in a turn. The server's `turn` wins once heard: Claude
 * Code ends a turn and takes what was sent during it as one more, so the
 * transcript cannot tell. Until then: a turn runs from a person's message (or
 * the prompt) to its result.
 */
export function turnRunning(events: readonly AgentEvent[], turn: TurnState | null = null): boolean {
  if (turn) return turn === "working";
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type === "result") return false;
    if (event.type === "message" && event.role === "user") return true;
  }
  return true;
}
