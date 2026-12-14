import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AskQuestion, LiveAsk } from "@bento/agents";
import { runQuestions, type Db } from "@bento/db";

/**
 * Questions an agent asked a person, over run_questions: pending, answered by
 * the route (which nudges the holder), delivered once the holder writes it
 * into the agent, or withdrawn. Claims take FOR UPDATE SKIP LOCKED, so two
 * pumps never write one answer twice.
 */

export interface OpenQuestion {
  id: string;
  runId: string;
  questions: AskQuestion[];
  createdAt: Date;
}

export interface QuestionChoice {
  question: string;
  /** Labels of the options picked. At most one for a single choice question. */
  selected: string[];
  /** Free text in place of, or beside, the options. */
  other?: string | undefined;
}

export const MAX_OTHER_ANSWER_CHARS = 2000;

/**
 * Records a question the agent is blocked on. Idempotent on the agent's
 * request id. Null when already recorded.
 */
export async function recordQuestion(db: Db, runId: string, ask: LiveAsk): Promise<string | null> {
  const [row] = await db
    .insert(runQuestions)
    .values({ runId, requestId: ask.id, questions: ask.questions, input: ask.input ?? {} })
    .onConflictDoNothing({ target: [runQuestions.runId, runQuestions.requestId] })
    .returning({ id: runQuestions.id });
  return row?.id ?? null;
}

export async function openQuestions(db: Db, runId: string): Promise<OpenQuestion[]> {
  return db
    .select({ id: runQuestions.id, runId: runQuestions.runId, questions: runQuestions.questions, createdAt: runQuestions.createdAt })
    .from(runQuestions)
    .where(and(eq(runQuestions.runId, runId), eq(runQuestions.status, "pending")))
    .orderBy(asc(runQuestions.createdAt));
}

/**
 * Turns a person's choices into the answers the agent reads, or says what is
 * wrong. Options match by label. The answer is the labels in offered order,
 * comma separated, free text last, as AskUserQuestion expects.
 */
export function answersFor(
  questions: AskQuestion[],
  choices: QuestionChoice[],
): { answers: Record<string, string> } | { error: string } {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const choice = choices.find((c) => c.question === q.question);
    if (!choice) return { error: `"${q.question}" has no answer.` };
    const offered = q.options.map((o) => o.label);
    const unknown = choice.selected.find((label) => !offered.includes(label));
    if (unknown !== undefined) return { error: `"${unknown}" is not an option for "${q.question}".` };
    const picked = offered.filter((label) => choice.selected.includes(label));
    const other = choice.other?.trim() ?? "";
    if (other.length > MAX_OTHER_ANSWER_CHARS) return { error: `The answer to "${q.question}" is too long.` };
    const count = picked.length + (other ? 1 : 0);
    if (count === 0) return { error: `"${q.question}" has no answer.` };
    if (!q.multiSelect && count > 1) return { error: `"${q.question}" takes one answer.` };
    answers[q.question] = [...picked, ...(other ? [other] : [])].join(", ");
  }
  const extra = choices.find((c) => !questions.some((q) => q.question === c.question));
  if (extra) return { error: `"${extra.question}" was not asked.` };
  return { answers };
}

/** Stores a person's answer. False when the question is no longer waiting. */
export async function storeAnswer(
  db: Db,
  questionId: string,
  answers: Record<string, string>,
  userId: string | null,
): Promise<boolean> {
  const updated = await db
    .update(runQuestions)
    .set({ status: "answered", answers, answeredBy: userId, answeredAt: new Date() })
    .where(and(eq(runQuestions.id, questionId), eq(runQuestions.status, "pending")))
    .returning({ id: runQuestions.id });
  return updated.length > 0;
}

export interface ClaimedAnswer {
  id: string;
  ask: LiveAsk;
  answers: Record<string, string>;
}

/**
 * Claims the run's answered questions and marks them delivered in one
 * statement. A failed write puts them back with requeueAnswers.
 */
export async function claimAnswers(db: Db, runId: string): Promise<ClaimedAnswer[]> {
  const result = await db.execute(sql`
    update run_questions set status = 'delivered', delivered_at = now()
    where id in (
      select id from run_questions
      where run_id = ${runId} and status = 'answered'
      for update skip locked
    )
    returning id, request_id, questions, input, answers, answered_at
  `);
  const rows = (result as unknown as {
    rows: { id: string; request_id: string; questions: AskQuestion[]; input: unknown; answers: Record<string, string>; answered_at: Date | string }[];
  }).rows;
  return rows
    .sort((a, b) => new Date(a.answered_at).getTime() - new Date(b.answered_at).getTime())
    .map((row) => ({ id: row.id, ask: { id: row.request_id, questions: row.questions, input: row.input }, answers: row.answers }));
}

export async function requeueAnswers(db: Db, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(runQuestions)
    .set({ status: "answered", deliveredAt: null })
    .where(and(inArray(runQuestions.id, ids), eq(runQuestions.status, "delivered")));
}

/** Withdraws the named requests, or every open question when the run ended. */
export async function withdrawQuestions(db: Db, runId: string, requestIds?: string[]): Promise<void> {
  if (requestIds && requestIds.length === 0) return;
  await db
    .update(runQuestions)
    .set({ status: "withdrawn" })
    .where(
      and(
        eq(runQuestions.runId, runId),
        inArray(runQuestions.status, ["pending", "answered"]),
        ...(requestIds ? [inArray(runQuestions.requestId, requestIds)] : []),
      ),
    );
}
