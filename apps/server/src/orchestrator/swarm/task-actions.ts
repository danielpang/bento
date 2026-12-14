import { and, eq, inArray, or, sql } from "drizzle-orm";
import { swarmLandings, swarmTaskEvents, swarmTasks, swarms, type Db } from "@bento/db";

/**
 * What can be done to one node, shared by the planner's tools and the
 * drawer's routes so the two cannot differ. Only row changes: stopping the
 * agent on a node is the route's.
 */

export type TaskWriter = Pick<Db, "select" | "update" | "insert">;

type Task = typeof swarmTasks.$inferSelect;

export interface Asker {
  runId?: string | null;
  actorUserId?: string | null;
}

function askedBy(asker: Asker): { runId?: string; actorUserId?: string } {
  return {
    ...(asker.runId ? { runId: asker.runId } : {}),
    ...(asker.actorUserId ? { actorUserId: asker.actorUserId } : {}),
  };
}

/**
 * Cancels a node and everything under it. Returns the ids it actually
 * cancelled, so calling it twice is safe.
 */
export async function cancelTaskTree(
  tx: TaskWriter,
  input: { task: Task; reason?: string | null; now?: Date } & Asker,
): Promise<string[]> {
  const now = input.now ?? new Date();
  const ids = [input.task.id, ...(await descendantIds(tx, input.task.id))];
  const cancelled = await tx
    .update(swarmTasks)
    .set({
      status: "cancelled",
      attention: null,
      // A merge queue failure left on a cancelled row kept offering to land
      // it.
      flags: sql`${swarmTasks.flags} - 'landingError' - 'landingErrorCode'`,
      endedAt: now,
      updatedAt: now,
    })
    .where(and(inArray(swarmTasks.id, ids), sql`${swarmTasks.status} <> 'cancelled'`))
    .returning({ id: swarmTasks.id });
  /*
   * Their queued landings are withdrawn. A landing already moving a branch is
   * left to finish.
   */
  if (cancelled.some((row) => row.id === input.task.id)) {
    const record: Record<string, string> = { cancelledBy: input.runId ? "planner" : "person" };
    if (input.reason?.trim()) record.cancelReason = input.reason.trim();
    await tx
      .update(swarmTasks)
      .set({ flags: sql`${swarmTasks.flags} || ${JSON.stringify(record)}::jsonb` })
      .where(eq(swarmTasks.id, input.task.id));
  }
  if (cancelled.length > 0) {
    const rows = await tx
      .select({ id: swarmLandings.id, status: swarmLandings.status })
      .from(swarmLandings)
      .where(inArray(swarmLandings.taskId, cancelled.map((row) => row.id)));
    await withdrawOpen(tx, rows, now);
  }
  for (const row of cancelled) {
    await tx.insert(swarmTaskEvents).values({
      taskId: row.id,
      kind: "status_changed",
      toStatus: "cancelled",
      ...askedBy(input),
      ...(input.reason ? { detail: { reason: input.reason } } : {}),
    });
  }
  return cancelled.map((row) => row.id);
}

export async function descendantIds(tx: TaskWriter, taskId: string): Promise<string[]> {
  const found: string[] = [];
  let frontier = [taskId];
  for (let depth = 0; depth < 64 && frontier.length > 0; depth += 1) {
    const rows = await tx.select({ id: swarmTasks.id }).from(swarmTasks).where(inArray(swarmTasks.parentId, frontier));
    frontier = rows.map((row) => row.id);
    found.push(...frontier);
  }
  return found;
}

/**
 * Adds one leaf a person asked for. Assigned, not open: a person has decided
 * it needs doing. The planner is told and may cancel it. A child under a
 * worker leaf waits for that worker to finish.
 */
export async function addLeaf(
  tx: TaskWriter,
  input: {
    swarmId: string;
    parent: Task | null;
    title: string;
    description?: string | undefined;
    weight?: number | undefined;
    now?: Date;
  } & Asker,
): Promise<Task | SplitRefusal> {
  const now = input.now ?? new Date();
  if (input.parent && (input.parent.status === "done" || input.parent.status === "cancelled")) {
    return {
      refused: `That part of the plan is ${input.parent.status}, so nothing more belongs under it. Add the task somewhere else, or at the top of the plan.`,
    };
  }

  const parentId = input.parent?.id ?? null;
  const [{ next } = { next: 0 }] = await tx
    .select({ next: sql<number>`coalesce(max(${swarmTasks.position}), -1) + 1` })
    .from(swarmTasks)
    .where(
      and(
        eq(swarmTasks.swarmId, input.swarmId),
        parentId ? eq(swarmTasks.parentId, parentId) : sql`${swarmTasks.parentId} is null`,
      ),
    );

  const [created] = await tx
    .insert(swarmTasks)
    .values({
      swarmId: input.swarmId,
      parentId,
      parentRelation: input.parent?.nodeType === "leaf" ? "depends_on" : "contains",
      position: next,
      nodeType: "leaf",
      status: "assigned",
      title: input.title,
      description: input.description ?? "",
      weight: input.weight ?? 1,
      updatedAt: now,
    })
    .returning();
  if (!created) throw new Error("adding a task inserted no row");

  await tx.insert(swarmTaskEvents).values({
    taskId: created.id,
    kind: "created",
    toStatus: created.status,
    ...askedBy(input),
    detail: { addedByHand: true },
  });
  return created;
}

/**
 * What the planner is told when a person adds a task. The person's words are
 * quoted, and the notice says the planner may object and how.
 */
export function addedTaskNotice(input: {
  taskId: string;
  title: string;
  description: string;
  parentId: string | null;
  quote: (text: string) => string;
}): string {
  return [
    input.parentId
      ? `Somebody on the team added a task to the plan, ${input.taskId}, under ${input.parentId}. It is assigned, so an agent starts on it when the swarm has room.`
      : `Somebody on the team added a task to the plan, ${input.taskId}, at the top level. It is assigned, so an agent starts on it when the swarm has room.`,
    "What they wrote:",
    input.quote([input.title, "", input.description || "(no description)"].join("\n")),
    "Take it as part of the plan. If it is wrong, duplicates something already in the tree, or belongs somewhere else, say so and use cancel_task or split_task rather than working it: objecting is a decision somebody can see, and working the wrong task quietly is not.",
  ].join("\n\n");
}

export type SplitRefusal = { refused: string };

export interface SplitChild {
  title: string;
  description?: string | undefined;
  weight?: number | undefined;
}

/**
 * Turns a leaf into a plan node with children. Refused for a node that is
 * already a plan node, has an agent working it, or is done.
 */
export async function splitLeaf(
  tx: TaskWriter,
  input: { task: Task; children: SplitChild[]; now?: Date } & Asker,
): Promise<string[] | SplitRefusal> {
  const { task } = input;
  const now = input.now ?? new Date();
  if (task.nodeType !== "leaf") {
    return { refused: `Task ${task.id} is already a plan node. Add to it instead of splitting it.` };
  }
  if (task.status === "working" || task.status === "landed") {
    return { refused: `An agent is working ${task.id} right now. Cancel it first, or wait for its report.` };
  }
  if (task.status === "done") {
    return { refused: `Task ${task.id} is already done, so splitting it would lose its work.` };
  }
  const [dependent] = await tx
    .select({ id: swarmTasks.id })
    .from(swarmTasks)
    .where(eq(swarmTasks.parentId, task.id))
    .limit(1);
  if (dependent) {
    return { refused: `Task ${task.id} already has dependent work. Move or finish that work before splitting it.` };
  }
  if (input.children.length === 0) {
    return { refused: "A split needs at least one task to split into." };
  }

  await tx
    .update(swarmTasks)
    .set({ nodeType: "plan", status: "open", attention: null, assignedRunId: null, updatedAt: now })
    .where(eq(swarmTasks.id, task.id));

  const created: string[] = [];
  let position = 0;
  for (const child of input.children) {
    const [row] = await tx
      .insert(swarmTasks)
      .values({
        swarmId: task.swarmId,
        parentId: task.id,
        position: position++,
        nodeType: "leaf",
        title: child.title,
        description: child.description ?? "",
        weight: child.weight ?? 1,
      })
      .returning({ id: swarmTasks.id });
    if (row) created.push(row.id);
  }
  for (const id of created) {
    await tx.insert(swarmTaskEvents).values({ taskId: id, kind: "created", toStatus: "open", ...askedBy(input) });
  }
  await tx.insert(swarmTaskEvents).values({
    taskId: task.id,
    kind: "note",
    fromStatus: task.status,
    toStatus: "open",
    ...askedBy(input),
    detail: { split: created.length },
  });
  return created;
}

/**
 * Puts a leaf back in the queue. The report and attention go with the
 * discarded attempt; the title, description, reassigned agent and attempt
 * count stay.
 */
/**
 * Why this node cannot be retried, or null. Separate from the retry so the
 * route can ask before it stops the agent.
 */
export function retryRefusal(task: Task, options: { fresh?: boolean } = {}): string | null {
  if (task.nodeType !== "leaf") {
    return "A plan node is worked through its own tasks. Retry one of those.";
  }
  if (task.status === "cancelled") {
    return "This task was cancelled. The planner can hand the work out again.";
  }
  if (task.status === "done") {
    return "This task's branch already landed. Add follow up work as a new task.";
  }
  /* "landed" is a branch waiting in the merge queue. Only starting over withdraws it. */
  if (task.status === "landed" && !options.fresh) {
    return "This task's branch is waiting in the merge queue. Retry the task to start it over instead.";
  }
  return null;
}

/**
 * A merge queue row put back at the end of the queue for a new branch, with
 * the old landing's error, backoff, resolver and attempts cleared.
 */
export function requeuedLanding(branchName: string | null, position: number, now: Date) {
  return {
    status: "queued" as const,
    branchName,
    position,
    error: null,
    errorCode: null,
    notBefore: null,
    resolverRunId: null,
    attempt: 0,
    startedAt: null,
    endedAt: null,
    updatedAt: now,
  };
}

/**
 * Takes tasks' branches out of the merge queue because their work is being
 * discarded, finished by hand, or withdrawn. Answers "landing", and withdraws
 * nothing, when a landing is moving one of them right now.
 */
export async function withdrawTaskLandings(
  tx: TaskWriter,
  taskIds: string | readonly string[],
  now: Date,
): Promise<"withdrawn" | "landing"> {
  const ids = typeof taskIds === "string" ? [taskIds] : [...taskIds];
  if (ids.length === 0) return "withdrawn";
  const rows = await tx
    .select({ id: swarmLandings.id, status: swarmLandings.status })
    .from(swarmLandings)
    .where(inArray(swarmLandings.taskId, ids));
  if (rows.some((row) => row.status === "landing")) return "landing";
  await withdrawOpen(tx, rows, now);
  return "withdrawn";
}

async function withdrawOpen(
  tx: TaskWriter,
  rows: { id: string; status: (typeof swarmLandings.$inferSelect)["status"] }[],
  now: Date,
): Promise<void> {
  const open = rows.filter((row) => row.status === "queued" || row.status === "conflicted" || row.status === "failed");
  if (open.length === 0) return;
  await tx
    .update(swarmLandings)
    .set({ status: "cancelled", notBefore: null, endedAt: now, updatedAt: now })
    .where(inArray(swarmLandings.id, open.map((row) => row.id)));
}

/**
 * Why a task's failed merge queue entry cannot be retried, or null. One rule
 * for the route and the console (`canRetryLanding`). Only an agent on this
 * task stands in the way, not the planner.
 */
export function landingRetryRefusal(input: {
  swarm: { status: (typeof swarms.$inferSelect)["status"] };
  task: Pick<Task, "nodeType" | "status" | "flags">;
  failedLanding: boolean;
  agentOnTask: boolean;
}): string | null {
  const { swarm, task } = input;
  if (swarm.status === "done") {
    return "This swarm is done, so its merge queue is closed. Add a follow up to change its work.";
  }
  if (swarm.status === "cancelled") {
    return "This swarm was stopped, so its merge queue is closed.";
  }
  if (task.nodeType !== "leaf") return "A plan node has no branch of its own to land.";
  if (task.status === "done") return "This task is already done.";
  if (task.status === "cancelled") return "This task was cancelled, so its branch is not landed.";
  const accepted = (task.flags as { accepted?: unknown }).accepted === true;
  const eligible = task.status === "failed" || (accepted && (task.status === "working" || task.status === "landed"));
  if (!eligible || !input.failedLanding) return "This task has no failed merge queue entry to retry.";
  if (input.agentOnTask) return "An agent is working on this task. Retry the merge queue after it finishes.";
  return null;
}

/**
 * A deliberate retry resumes a person's pause or a failed ending. Plan limits
 * stay in force.
 */
export async function reactivateSwarmForRetry(tx: TaskWriter, swarmId: string): Promise<boolean> {
  const [reactivated] = await tx
    .update(swarms)
    .set({ status: "running", pausedReason: null, updatedAt: new Date() })
    .where(and(eq(swarms.id, swarmId), or(
      eq(swarms.status, "failed"),
      and(eq(swarms.status, "paused"), eq(swarms.pausedReason, "manual")),
    )))
    .returning({ id: swarms.id });
  return Boolean(reactivated);
}

export async function retryLeaf(
  tx: TaskWriter,
  /**
   * `rejected` marks the planner sending a report back, so the drawer can
   * tell it from a failed leaf assigned again.
   */
  input: {
    task: Task;
    now?: Date;
    reason?: string;
    rejected?: boolean;
    /**
     * Started over: the machine and branch are discarded, so what the old
     * attempt failed with is cleared.
     */
    fresh?: boolean;
    auto?: boolean;
  } & Asker,
): Promise<Task | SplitRefusal> {
  const { task } = input;
  const now = input.now ?? new Date();
  const refused = retryRefusal(task, { fresh: input.fresh === true });
  if (refused) return { refused };
  const retries = Number((task.flags as { retries?: unknown }).retries ?? 0);
  const [updated] = await tx
    .update(swarmTasks)
    .set({
      status: "assigned",
      attention: null,
      report: null,
      assignedRunId: null,
      startedAt: null,
      endedAt: null,
      flags: {
        ...task.flags,
        retries: Number.isFinite(retries) ? retries + 1 : 1,
        /* The planner latch is cleared: the leaf's news is new. */
        plannerToldAt: undefined,
        plannerToldBy: undefined,
        plannerRetells: undefined,
        /*
         * So are its acceptance and merge queue failure, which were about the
         * last attempt.
         */
        accepted: undefined,
        acceptNote: undefined,
        landingError: undefined,
        landingErrorCode: undefined,
        ...(input.fresh
          ? {
              workerStopped: undefined,
              rejection: undefined,
              sandboxRestarts: undefined,
              // A fresh branch has neither the conflict nor the forced merge
              // policy.
              conflict: undefined,
              landPolicy: undefined,
              // A job discards the old machine first; the coordinator waits
              // for it.
              startingOver: true,
              startOverAttempts: undefined,
              ...(input.auto ? { autoStartedOver: true } : {}),
            }
          : {}),
        ...(input.reason !== undefined ? { rejection: input.reason } : {}),
      },
      updatedAt: now,
    })
    .where(eq(swarmTasks.id, task.id))
    .returning();
  await tx.insert(swarmTaskEvents).values({
    taskId: task.id,
    kind: "status_changed",
    fromStatus: task.status,
    toStatus: "assigned",
    ...askedBy(input),
    detail: {
      retry: Number.isFinite(retries) ? retries + 1 : 1,
      ...(input.reason ? { rejection: input.reason } : {}),
      ...(input.rejected ? { rejected: true } : {}),
      ...(input.fresh ? { fresh: true } : {}),
      ...(input.auto ? { automatic: true } : {}),
    },
  });
  return updated ?? task;
}

/**
 * Puts a different agent on one leaf; null returns it to the swarm's worker.
 * Starts nothing.
 */
export async function reassignLeaf(
  tx: TaskWriter,
  input: { task: Task; agentProfileId: string | null; now?: Date } & Asker,
): Promise<Task | SplitRefusal> {
  const { task } = input;
  const now = input.now ?? new Date();
  if (task.nodeType !== "leaf") {
    return { refused: "A plan node has no agent of its own. Reassign one of its tasks." };
  }
  const [updated] = await tx
    .update(swarmTasks)
    .set({ agentProfileId: input.agentProfileId, updatedAt: now })
    .where(eq(swarmTasks.id, task.id))
    .returning();
  await tx.insert(swarmTaskEvents).values({
    taskId: task.id,
    kind: "note",
    ...askedBy(input),
    detail: { reassigned: input.agentProfileId },
  });
  return updated ?? task;
}
