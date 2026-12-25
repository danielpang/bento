import { eq, inArray } from "drizzle-orm";
import type { AgentAdapter, SessionRecovery } from "@bento/agents";
import type { AgentEvent } from "@bento/core";
import { agentRuns, runEvents } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { appendRunEvent } from "./transcript.js";

/**
 * Fills transcript holes from the CLI's own session record, which survives a
 * restart that detached the stream. Missing messages are found by CLI-native
 * message id. Call it before reading a line of the live stream. Idempotent,
 * and best effort: a failed read costs only the recovery.
 */

/** Cap, so a resume gone wrong does not flood a card. */
export const MAX_RECOVERED_MESSAGES = 50;
const READ_TIMEOUT_MS = 30_000;

export interface RecoverArgs {
  driver: SandboxDriver;
  handle: SandboxHandle;
  adapter: AgentAdapter;
  /** Card session scope. Swarm runs use their run id. */
  featureId?: string;
  runId: string;
  sessionId: string;
  /** Where the agent runs, for CLIs that key storage on the directory. */
  cwd: string;
  /** What the run set to say where its tool keeps sessions. */
  env?: Record<string, string>;
  /**
   * The ids the transcript already holds, extended in place with every
   * recovered message so a live filter on the same set drops them.
   */
  seen?: Set<string>;
}

export async function recoverMissedMessages(ctx: AppContext, args: RecoverArgs): Promise<void> {
  try {
    await recover(ctx, args);
  } catch (err) {
    // The resume must start either way. The messages stay in the sandbox's
    // record for the next attempt.
    console.warn(`could not recover missed messages for run ${args.runId}:`, err);
  }
}

async function recover(ctx: AppContext, args: RecoverArgs): Promise<void> {
  const recovery = args.adapter.sessionRecovery;
  if (!recovery) return;
  /**
   * The session id comes from output the agent controls, and an adapter
   * interpolates it into a shell command.
   */
  if (!/^[A-Za-z0-9_.-]+$/.test(args.sessionId)) return;

  const read = await collectExec(
    args.driver.exec(args.handle, recovery.readLogCommand(args.sessionId, args.cwd), {
      cwd: args.cwd,
      ...(args.env ? { env: args.env } : {}),
      timeoutMs: READ_TIMEOUT_MS,
    }),
  );
  // No record is the common case (fresh sandbox, rotated storage) and not
  // worth a transcript line.
  if (read.exitCode !== 0 || !read.stdout.trim()) return;

  const held = recovery.parseLog(read.stdout);
  if (held.length === 0) return;

  const seen = args.seen ?? (await loadPersistedIds(
    ctx, recovery, args.featureId ?? args.runId, args.featureId ? "feature" : "run",
  ));

  const missed = held.filter((message) => {
    const event: AgentEvent = { type: "message", role: "assistant", text: message.text, raw: message.raw };
    // No id means no safe diff. Recovering it would duplicate forever.
    return !isPersisted(recovery, seen, event, { unknownIs: "persisted" });
  });
  if (missed.length === 0) return;

  const kept = missed.slice(0, MAX_RECOVERED_MESSAGES);
  /** Every missed message becomes known, those left out for length included. */
  for (const message of missed) {
    for (const id of recovery.persistedIds({ type: "message", role: "assistant", text: message.text, raw: message.raw })) {
      seen.add(id);
    }
  }
  await appendRunEvent(ctx, args.runId, {
    type: "message",
    role: "system",
    text:
      kept.length === 1
        ? "The agent kept working while Bento was disconnected. One message it sent during that time follows, recovered from the agent's session record."
        : `The agent kept working while Bento was disconnected. ${kept.length} messages it sent during that time follow, recovered from the agent's session record.`,
  });
  for (const message of kept) {
    await appendRunEvent(ctx, args.runId, { type: "message", role: "assistant", text: message.text, raw: message.raw });
  }
  if (missed.length > kept.length) {
    await appendRunEvent(ctx, args.runId, {
      type: "message",
      role: "system",
      text: `${missed.length - kept.length} more recovered message(s) were left out to keep this readable.`,
    });
  }
}

/**
 * Every native id the owner's transcript holds. A snapshot, never extended
 * with live events: claude-code emits one line per content block under one
 * message id, and a growing set would drop the later blocks.
 */
export async function loadPersistedIds(
  ctx: AppContext,
  recovery: Pick<SessionRecovery, "persistedIds">,
  ownerId: string,
  scope: "feature" | "run" = "feature",
): Promise<Set<string>> {
  const cardRuns = scope === "run"
    ? [{ id: ownerId }]
    : await ctx.db
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(eq(agentRuns.featureId, ownerId));
  const persisted = cardRuns.length
    ? await ctx.db
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(
          inArray(
            runEvents.runId,
            cardRuns.map((r) => r.id),
          ),
        )
    : [];
  const seen = new Set<string>();
  for (const row of persisted) {
    for (const id of recovery.persistedIds(row.payload as AgentEvent)) seen.add(id);
  }
  return seen;
}

/**
 * Whether the transcript already holds this event, by native id. Every id
 * must match, not any, or later parts of an opencode message would be
 * dropped. An event with no id is delivered live and skipped in a recovery
 * diff.
 */
export function isPersisted(
  recovery: Pick<SessionRecovery, "persistedIds">,
  seen: ReadonlySet<string>,
  event: AgentEvent,
  options: { unknownIs: "new" | "persisted" } = { unknownIs: "new" },
): boolean {
  const ids = recovery.persistedIds(event);
  if (ids.length === 0) return options.unknownIs === "persisted";
  return ids.every((id) => seen.has(id));
}
