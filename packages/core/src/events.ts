import { z } from "zod";

/** Normalized agent event: every adapter maps its CLI's stream into this shape. */
export const agentEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("init"),
    sessionId: z.string().optional(),
    model: z.string().optional(),
    raw: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("message"),
    role: z.enum(["assistant", "user", "system"]),
    text: z.string(),
    /**
     * A step line the next one replaces on screen (see `foldProgress`). Every
     * one stays in the transcript: a restart and the stall reaper read the
     * last.
     */
    progress: z.boolean().optional(),
    raw: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("tool"),
    name: z.string(),
    phase: z.enum(["start", "end"]),
    detail: z.unknown().optional(),
    raw: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("result"),
    ok: z.boolean(),
    sessionId: z.string().optional(),
    costUsd: z.number().optional(),
    /** Token counts, for tools that report tokens instead of dollars (Codex). */
    inputTokens: z.number().int().optional(),
    outputTokens: z.number().int().optional(),
    numTurns: z.number().int().optional(),
    error: z.string().optional(),
    /** A person interrupted the turn. The session is still open. */
    interrupted: z.boolean().optional(),
    raw: z.unknown().optional(),
  }),
]);
export type AgentEvent = z.infer<typeof agentEvent>;

/**
 * Folds a run of progress lines into its latest. Only a line directly
 * followed by another is dropped. Pure, so history and the live stream fold
 * alike.
 */
export function foldProgress<T extends AgentEvent>(events: readonly T[]): T[] {
  const isProgress = (event: T | undefined): boolean =>
    event !== undefined && event.type === "message" && event.progress === true;
  return events.filter((event, index) => !(isProgress(event) && isProgress(events[index + 1])));
}

/** A transcript read includes the database's timestamp, not the agent's clock. */
export type RecordedRunEvent = AgentEvent & { recordedAt?: string };

/**
 * A token-sized slice of the message being composed. Never persisted: the
 * authoritative text arrives as a "message" event. "thinking" is only a sign
 * of life.
 */
export interface AgentDelta {
  channel: "text" | "thinking";
  text: string;
  /**
   * Characters of the current message streamed before this fragment, so a
   * viewer that joined mid message knows its draft is torn. Resets per
   * message.
   */
  offset: number;
}

/** Whether a live run's agent is in a turn or waiting. Bus only, like a delta. */
export type TurnState = "working" | "waiting";

export interface RunOutcome {
  ok: boolean;
  sessionId?: string;
  costUsd?: number;
  /** Tokens in and out. The ledger prices them from the catalog, not the adapter. */
  inputTokens?: number;
  outputTokens?: number;
  numTurns?: number;
  error?: string;
}
