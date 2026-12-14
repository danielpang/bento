import { sql } from "drizzle-orm";
import { agentRuns, runEvents } from "@bento/db";
import type { AgentEvent } from "@bento/core";
import type { AppContext } from "../context.js";
import { recordedRunEvent } from "../events.js";
import { disownRun, ownedByMeOrNobody, yielded } from "./run-ownership.js";

/**
 * Appends one event to a run's transcript and announces it. Every transcript
 * write goes through here: the database allocates seq, because two processes
 * can drive one run during a restart. A (run_id, seq) violation means another
 * writer landed, so the insert retries.
 */
export async function appendRunEvent(ctx: AppContext, runId: string, event: AgentEvent): Promise<void> {
  // A draining process, or one whose run another server adopted, writes
  // nothing.
  if (yielded(ctx, runId)) return;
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
