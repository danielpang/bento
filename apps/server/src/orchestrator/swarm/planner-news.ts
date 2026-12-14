import { eq, sql } from "drizzle-orm";
import { agentRuns, swarmTaskEvents, swarmTasks, type Db } from "@bento/db";

/**
 * The one place a leaf is handed to the planner, and the filter that finds
 * it. `plannerToldAt` in a leaf's flags latches its news into one wake, so a
 * path that fails a leaf without clearing the latch hides it for good. Hence
 * PLANNER_NOT_TOLD is the only filter and handLeafToPlanner the only writer.
 */

export type TaskWriter = Pick<Db, "update" | "insert">;

/**
 * How many times one piece of news is handed to a fresh planner after the
 * previous one ended without deciding. Bounded so a planner that always fails
 * is not woken, and billed, forever.
 */
export const MAX_PLANNER_RETELLS = 3;

export const PLANNER_LATCH_CLEARED = {
  plannerToldAt: undefined,
  plannerToldBy: undefined,
  plannerRetells: undefined,
} as const;

/**
 * Leaves whose news is in no wake yet, or whose wake never reached a
 * decision: the planner run it went to (`plannerToldBy`) failed, was
 * cancelled, or finished without accepting or rejecting the report. At most
 * MAX_PLANNER_RETELLS times. Only for a leaf still waiting on that decision,
 * not one accepted, marked done or landed. Coalesce, because a jsonb key may
 * be absent or null. The run id is cast to uuid, guarded, so the lookup uses
 * the primary key and a malformed flag reads as no run.
 */
export const PLANNER_NOT_TOLD = sql`(
  coalesce((${swarmTasks.flags} ->> 'plannerToldAt'), '') = ''
  or (
    ${swarmTasks.status} in ('working', 'failed')
    and coalesce((${swarmTasks.flags} ->> 'accepted'), '') <> 'true'
    and (case when jsonb_typeof(${swarmTasks.flags} -> 'plannerRetells') = 'number'
      then (${swarmTasks.flags} ->> 'plannerRetells')::numeric else 0 end) < ${MAX_PLANNER_RETELLS}
    and exists (
      select 1 from ${agentRuns}
      where ${agentRuns.id} = (case
          when (${swarmTasks.flags} ->> 'plannerToldBy') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (${swarmTasks.flags} ->> 'plannerToldBy')::uuid
        end)
        and (
          ${agentRuns.status} in ('failed', 'cancelled')
          or (
            ${agentRuns.status} = 'succeeded'
            and ${swarmTasks.status} = 'working'
            and ${swarmTasks.report} is not null
            and ${swarmTasks.attention} is distinct from 'question'
          )
        )
    )
  )
)`;

/**
 * A report whose re-tells are spent and which is still undecided: a person
 * has to decide, and the tick raises its attention.
 */
export const PLANNER_RETELLS_EXHAUSTED = sql`(
  ${swarmTasks.nodeType} = 'leaf'
  and ${swarmTasks.status} = 'working'
  and ${swarmTasks.report} is not null
  and ${swarmTasks.attention} is null
  and coalesce((${swarmTasks.flags} ->> 'accepted'), '') <> 'true'
  and coalesce((${swarmTasks.flags} ->> 'plannerToldAt'), '') <> ''
  and (case when jsonb_typeof(${swarmTasks.flags} -> 'plannerRetells') = 'number'
    then (${swarmTasks.flags} ->> 'plannerRetells')::numeric else 0 end) >= ${MAX_PLANNER_RETELLS}
  and exists (
    select 1 from ${agentRuns}
    where ${agentRuns.id} = (case
        when (${swarmTasks.flags} ->> 'plannerToldBy') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (${swarmTasks.flags} ->> 'plannerToldBy')::uuid
      end)
      and ${agentRuns.status} in ('succeeded', 'failed', 'cancelled')
  )
)`;

/**
 * Cleared whenever a leaf goes back to failed or assigned. A stale `accepted`
 * hides the leaf from PLANNER_NOT_TOLD and makes a reject refuse it.
 */
export const ACCEPTANCE_CLEARED = { accepted: undefined, acceptNote: undefined } as const;

export function withoutAcceptance<T extends { flags: Record<string, unknown> }>(task: T): T {
  return { ...task, flags: { ...task.flags, ...ACCEPTANCE_CLEARED } };
}

export interface LeafHandover {
  task: typeof swarmTasks.$inferSelect;
  status: (typeof swarmTasks.$inferSelect)["status"];
  attention: (typeof swarmTasks.$inferSelect)["attention"];
  flags?: Record<string, unknown>;
  set?: Partial<typeof swarmTasks.$inferInsert>;
  detail: Record<string, unknown>;
  runId?: string | null;
  now: Date;
}

/**
 * Moves a leaf into a state the planner must hear about, clears the latch,
 * and records the change. The board event is the caller's to emit after its
 * writes are visible.
 */
export async function handLeafToPlanner(tx: TaskWriter, hand: LeafHandover): Promise<void> {
  await tx
    .update(swarmTasks)
    .set({
      status: hand.status,
      attention: hand.attention,
      ...(hand.set ?? {}),
      /** Clearing plannerToldAt is the point of this function. */
      flags: {
        ...hand.task.flags,
        ...hand.flags,
        ...(hand.status === "failed" || hand.status === "assigned" ? ACCEPTANCE_CLEARED : {}),
        ...PLANNER_LATCH_CLEARED,
      },
      updatedAt: hand.now,
    })
    .where(eq(swarmTasks.id, hand.task.id));
  await tx.insert(swarmTaskEvents).values({
    taskId: hand.task.id,
    kind: "status_changed",
    fromStatus: hand.task.status,
    toStatus: hand.status,
    ...(hand.runId ? { runId: hand.runId } : {}),
    detail: hand.detail,
  });
}

/**
 * Where a reported leaf's review stands, for the console. Mirrors
 * PLANNER_NOT_TOLD and PLANNER_RETELLS_EXHAUSTED: "waiting" (not handed over,
 * or handed back undecided), "reviewing" (a planner has it), "restarting"
 * (its planner failed), "stopped" (a person stopped its planner), "undecided"
 * (re-tells spent).
 */
export type LeafReview = "waiting" | "reviewing" | "restarting" | "stopped" | "undecided";

export function leafReview(
  task: Pick<typeof swarmTasks.$inferSelect, "nodeType" | "status" | "report" | "flags">,
  reviewerStatus: string | null,
): LeafReview | null {
  if (task.nodeType !== "leaf" || task.status !== "working") return null;
  if (typeof task.report !== "string" || task.report.trim() === "") return null;
  const flags = task.flags ?? {};
  if (flags.accepted === true || typeof flags.landingError === "string") return null;
  const told = typeof flags.plannerToldAt === "string" && flags.plannerToldAt !== "";
  if (!told || reviewerStatus === null) return "waiting";
  if (reviewerStatus === "queued" || reviewerStatus === "starting" || reviewerStatus === "running") return "reviewing";
  const retells = typeof flags.plannerRetells === "number" ? flags.plannerRetells : 0;
  if (retells >= MAX_PLANNER_RETELLS) return "undecided";
  if (reviewerStatus === "failed") return "restarting";
  if (reviewerStatus === "cancelled") return "stopped";
  return "waiting";
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function leafReviewerId(flags: Record<string, unknown> | null): string | null {
  const id = flags?.plannerToldBy;
  return typeof id === "string" && RUN_ID.test(id) ? id : null;
}
