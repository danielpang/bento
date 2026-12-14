import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agentRuns, swarmMessages, type Db } from "@bento/db";
import { infraFailureReason } from "../../infra-failures.js";
import { isUsageLimitError } from "../usage-limit.js";

/**
 * Messages people leave on one node. A live worker gets them on stdin
 * (claimNodeMessages); otherwise they wait for the next agent's prompt
 * (takeNodeMessages). Messages with a null `task_id` are the planner's and go
 * into its wake.
 */

/**
 * Takes the messages waiting on a node and marks them delivered to the run
 * that carries them in its prompt.
 */
export async function takeNodeMessages(
  db: Db,
  taskId: string,
  runId: string,
): Promise<{ text: string }[]> {
  const waiting = await db
    .select({ id: swarmMessages.id, text: swarmMessages.text })
    .from(swarmMessages)
    .where(and(eq(swarmMessages.taskId, taskId), eq(swarmMessages.status, "queued")))
    .orderBy(asc(swarmMessages.createdAt));
  if (waiting.length === 0) return [];
  const now = new Date();
  await db
    .update(swarmMessages)
    .set({ status: "delivered", runId, sentAt: now, deliveredAt: now })
    .where(
      inArray(
        swarmMessages.id,
        waiting.map((row) => row.id),
      ),
    );
  return waiting.map((row) => ({ text: row.text }));
}

/**
 * Claims a node's waiting messages for a live write and binds them to the run
 * in one statement, so none is ever sent to nobody. SKIP LOCKED, so two
 * claimers split the queue.
 */
export async function claimNodeMessages(db: Db, taskId: string, runId: string): Promise<{ id: string; text: string }[]> {
  const result = await db.execute(sql`
    update swarm_messages set status = 'sent', run_id = ${runId}, sent_at = now()
    where id in (
      select id from swarm_messages
      where task_id = ${taskId} and status = 'queued'
      for update skip locked
    )
    returning id, text, created_at
  `);
  const rows =
    (result as unknown as { rows?: { id: string; text: string; created_at: string | Date }[] }).rows ?? [];
  return rows
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .map((row) => ({ id: row.id, text: row.text }));
}

export async function requeueSwarmMessages(db: Db, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(swarmMessages)
    .set({ status: "queued", runId: null, sentAt: null })
    .where(inArray(swarmMessages.id, ids));
}

/** A result event confirms every message the run was carrying. */
export async function confirmSwarmMessagesDelivered(db: Db, runId: string): Promise<void> {
  await db
    .update(swarmMessages)
    .set({ status: "delivered", deliveredAt: new Date() })
    .where(and(eq(swarmMessages.runId, runId), eq(swarmMessages.status, "sent")));
}

/**
 * Puts back node messages a run ended without confirming, including a run
 * that never reached its agent, failed on its sandbox, or hit a usage limit.
 * A planner's are the coordinator's to put back.
 */
export async function requeueUndeliveredNodeMessages(db: Db, runId: string): Promise<void> {
  const [run] = await db
    .select({ status: agentRuns.status, error: agentRuns.error, agentStartedAt: agentRuns.agentStartedAt })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  const unheard =
    !run?.agentStartedAt || (run.status === "failed" && (infraFailureReason(run.error) !== null || isUsageLimitError(run.error)));
  await db
    .update(swarmMessages)
    .set({ status: "queued", runId: null, sentAt: null, deliveredAt: null })
    .where(
      and(
        eq(swarmMessages.runId, runId),
        sql`${swarmMessages.taskId} is not null`,
        inArray(swarmMessages.status, unheard ? ["sent", "delivered"] : ["sent"]),
      ),
    );
}
