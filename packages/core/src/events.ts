import { z } from "zod";

export const threadTodoItems = z.array(z.object({
  text: z.string().trim().min(1).max(200),
  done: z.boolean(),
})).min(1).max(12);

/** Normalized agent events, from the CLI stream or from Bento itself. */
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
    /** Files this line announces, which a console draws in place of the words. */
    artifacts: z
      .array(z.object({ id: z.string(), path: z.string(), kind: z.string(), mime: z.string() }))
      .optional(),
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
    type: z.literal("thread_todos"),
    items: threadTodoItems,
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
 * The boot steps as a person sees them: one status line, only while it is the
 * latest thing a run that is still going said, and in plain words
 * (`stepLabel`). Once the agent says anything the steps are gone. Pure, so
 * history and the live stream fold alike.
 */
export function foldProgress<T extends AgentEvent>(events: readonly T[], running: boolean): T[] {
  const last = events.length - 1;
  const out: T[] = [];
  events.forEach((event, index) => {
    if (!(event.type === "message" && event.progress === true)) out.push(event);
    else if (running && index === last) out.push({ ...event, text: stepLabel(event.text) });
  });
  return out;
}

/** A boot step in the words a status line uses: getting ready, then working, then thinking. */
export function stepLabel(text: string): string {
  if (text === "Agent started.") return "Thinking…";
  if (text === "Starting agent.") return "Working…";
  return "Starting…";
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
