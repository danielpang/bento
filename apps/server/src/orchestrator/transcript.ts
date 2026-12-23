import { sql } from "drizzle-orm";
import { agentRuns, runEvents } from "@bento/db";
import type { AgentEvent } from "@bento/core";
import type { AppContext } from "../context.js";
import { recordedRunEvent } from "../events.js";
import { disownRun, ownedByMeOrNobody, yielded } from "./run-ownership.js";

const PICTURE_MIN_CHARS = 2_000;

/** The event with the pictures inside it left out: a page screenshot in base64 would be read back with every transcript. */
export function withoutPictures(event: AgentEvent): AgentEvent {
  const json = JSON.stringify(event, (_, value: unknown) =>
    typeof value === "string" && value.length >= PICTURE_MIN_CHARS && /^(data:image\/[a-z+.-]+;base64,)?[A-Za-z0-9+/]+=*$/.test(value) ? "(picture)" : value,
  );
  return JSON.parse(json) as AgentEvent;
}

/**
 * Appends one event to a run's transcript and announces it. Every transcript
 * write goes through here: the database allocates seq, because two processes
 * can drive one run during a restart. A (run_id, seq) violation means another
 * writer landed, so the insert retries.
 */
export async function appendRunEvent(ctx: AppContext, runId: string, said: AgentEvent): Promise<void> {
  // A draining process, or one whose run another server adopted, writes
  // nothing.
  if (yielded(ctx, runId)) return;
  const event = withoutPictures(said);
  /**
   * For a run this process drives, the owner check rides on the insert
   * (ownedByMeOrNobody): zero rows back means the lease was taken, and the
   * run is disowned. Writers that never drove the run are not guarded.
   */
  const driving = ctx.ownership?.owned.has(runId) === true;
  const owner = driving ? ownedByMeOrNobody(ctx) : sql`true`;
  for (let attempt = 0; ; attempt++) {
    try {
      const inserted = await ctx.db.execute<{ seq: number | string; recordedAt: Date | string }>(sql`
        insert into ${runEvents} (${sql.identifier("run_id")}, ${sql.identifier("seq")}, ${sql.identifier("type")}, ${sql.identifier("payload")})
        select ${runId}::uuid, next.seq, ${event.type}, ${JSON.stringify(event)}::jsonb
        from (
          select coalesce(max(${runEvents.seq}), 0) + 1 as seq
          from ${runEvents}
          where ${runEvents.runId} = ${runId}::uuid
        ) as next
        where exists (select 1 from ${agentRuns} where ${agentRuns.id} = ${runId}::uuid and ${owner})
        returning ${runEvents.seq} as seq, ${runEvents.ts} as "recordedAt"
      `);
      const row = inserted.rows[0];
      if (!row) {
        if (driving) disownRun(ctx, runId);
        return;
      }
      ctx.bus.emitRunEvent({ runId, seq: Number(row.seq), event: recordedRunEvent({ payload: event, ts: row.recordedAt }) });
      return;
    } catch (err) {
      if (!isUniqueViolation(err) || attempt >= 50) throw err;
    }
  }
}

/** Postgres says 23505, somewhere on the wrapped error's cause chain. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; typeof e === "object" && e !== null; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

/** The runs one conversation is made of: a card's, a swarm task's, or a swarm planner's. */
export interface ConversationScope {
  featureId: string | null;
  swarmId: string | null;
  swarmTaskId: string | null;
}

/**
 * Whether an earlier run of the same conversation already said this system
 * line. A standing note (a tool with no MCP support, a locked network) is
 * said once, not again on every follow-up.
 */
export async function saidEarlier(ctx: AppContext, runId: string, scope: ConversationScope, text: string): Promise<boolean> {
  const sameConversation = scope.featureId
    ? sql`${agentRuns.featureId} = ${scope.featureId}::uuid`
    : scope.swarmTaskId
      ? sql`${agentRuns.swarmTaskId} = ${scope.swarmTaskId}::uuid`
      : scope.swarmId
        ? sql`${agentRuns.swarmId} = ${scope.swarmId}::uuid and ${agentRuns.swarmTaskId} is null`
        : null;
  if (!sameConversation) return false;
  const found = await ctx.db.execute(sql`
    select 1 from ${runEvents}
    join ${agentRuns} on ${agentRuns.id} = ${runEvents.runId}
    where ${sameConversation}
      and ${agentRuns.id} <> ${runId}::uuid
      and ${runEvents.type} = 'message'
      and ${runEvents.payload}->>'role' = 'system'
      and ${runEvents.payload}->>'text' = ${text}
    limit 1
  `);
  return found.rows.length > 0;
}
