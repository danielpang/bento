import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { featureMessages, type Db } from "@bento/db";

/**
 * The lifecycle of a message to a card's agent, over feature_messages:
 * queued, sent while one run holds it, delivered once that run's result
 * confirms a turn. Every terminal path requeues a run's still-sent messages.
 * Claims take FOR UPDATE SKIP LOCKED, so two drains split the queue.
 */

export interface ClaimedMessage {
  id: string;
  text: string;
  /** Who wrote it, so a continuation run acts with their MCP connections. */
  userId: string | null;
}

export async function enqueueMessage(
  db: Db,
  featureId: string,
  text: string,
  userId: string | null = null,
): Promise<string> {
  const [row] = await db
    .insert(featureMessages)
    .values({ featureId, text, userId })
    .returning({ id: featureMessages.id });
  if (!row) throw new Error("message insert returned no row");
  return row.id;
}

/**
 * Takes queued messages from one sender (senders must not spend each other's
 * subscription or MCP identity), or those a live run allows. The caller
 * assigns them (markMessagesSent) or puts them back (requeueMessages).
 */
export async function claimQueuedMessages(db: Db, featureId: string, scope: { runId?: string; userId?: string; includeAnonymous?: boolean } = {}): Promise<ClaimedMessage[]> {
  const result = await db.execute(sql`
    update feature_messages set status = 'sent', sent_at = now()
    where id in (
      select id from feature_messages
      where feature_id = ${featureId} and status = 'queued'
      ${scope.runId ? sql`and exists (select 1 from agent_runs r where r.id = ${scope.runId}
        and ((r.personal_account_id is null and r.personal_credential_ids = '{}'::jsonb) or feature_messages.user_id = r.started_by))`
        : scope.userId ? sql`and (user_id = ${scope.userId} ${scope.includeAnonymous ? sql`or user_id is null` : sql``})`
        : sql`and user_id is not distinct from (
        select first_message.user_id from feature_messages first_message
        where first_message.feature_id = ${featureId} and first_message.status = 'queued'
        order by first_message.created_at, first_message.id limit 1
      )`}
      for update skip locked
    )
    returning id, text, user_id, created_at
  `);
  const rows =
    (result as unknown as {
      rows?: { id: string; text: string; user_id: string | null; created_at: string | Date }[];
    }).rows ?? [];
  return rows
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .map((row) => ({ id: row.id, text: row.text, userId: row.user_id }));
}

/**
 * Binds claimed messages to the run carrying them. Only for messages written
 * into a live session's stdin.
 */
export async function markMessagesSent(db: Db, ids: string[], runId: string): Promise<void> {
  if (ids.length === 0) return;
  await db.update(featureMessages).set({ runId }).where(inArray(featureMessages.id, ids));
}

/**
 * Marks messages that became a run's prompt delivered. Left "sent", a failed
 * run would requeue its own prompt and start an identical run, endlessly.
 */
export async function markMessagesDelivered(db: Db, ids: string[], runId: string): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(featureMessages)
    .set({ status: "delivered", runId, deliveredAt: new Date() })
    .where(inArray(featureMessages.id, ids));
}

export async function requeueMessages(db: Db, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(featureMessages)
    .set({ status: "queued", runId: null, sentAt: null })
    .where(inArray(featureMessages.id, ids));
}

/** A result event from the run confirms every message it was carrying. */
export async function confirmDelivered(db: Db, runId: string): Promise<void> {
  await db
    .update(featureMessages)
    .set({ status: "delivered", deliveredAt: new Date() })
    .where(and(eq(featureMessages.runId, runId), eq(featureMessages.status, "sent")));
}

/** Requeues a finished run's unconfirmed messages. At-least-once on purpose. */
export async function requeueUndelivered(db: Db, runId: string): Promise<void> {
  await db
    .update(featureMessages)
    .set({ status: "queued", runId: null, sentAt: null })
    .where(and(eq(featureMessages.runId, runId), eq(featureMessages.status, "sent")));
}

/** Boot sweep: claims left dangling (sent with no run) go back to queued. */
export async function requeueDanglingClaims(db: Db): Promise<void> {
  await db
    .update(featureMessages)
    .set({ status: "queued", sentAt: null })
    .where(and(eq(featureMessages.status, "sent"), isNull(featureMessages.runId)));
}
