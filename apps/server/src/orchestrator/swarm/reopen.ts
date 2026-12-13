import { and, eq, inArray, sql } from "drizzle-orm";
import { agentRuns, swarmMessages, swarmTaskEvents, swarmTasks, swarms, type Db } from "@bento/db";
import { ACTIVE_RUN_STATUSES } from "../start-run.js";
import { budgetRefusal, enforcedSpend, money, spendOf } from "./ledger.js";
import { quoteUntrusted } from "./planner-prompt.js";

/**
 * Reopening a finished swarm continues the same swarm: same branch, plan and
 * pull requests. The follow up is one new plan node holding the instruction,
 * and earlier leaves stay as they are. Spend and the clock carry forward. The
 * branch name must not change, so the next publish updates the open pull
 * requests. The planner hears the instruction through the ordinary wake.
 */

export const REOPENABLE_STATUSES = ["done", "failed", "cancelled", "budget_exhausted", "timed_out"] as const;

type Swarm = typeof swarms.$inferSelect;

export type ReopenWriter = Pick<Db, "select" | "update" | "insert">;

export interface ReopenInput {
  instruction: string;
  budgetUsd?: number | null | undefined;
  timeLimitMin?: number | null | undefined;
  actorUserId?: string | null;
  now?: Date;
}

interface ReopenCheckInput extends Pick<ReopenInput, "budgetUsd" | "timeLimitMin"> {
  firstRunAt?: Date | null;
  now?: Date;
}

export interface Reopened {
  swarm: Swarm;
  followUpTaskId: string;
  followUp: number;
}

export type ReopenRefusal = { refused: string; code: "NOT_FINISHED" | "BUDGET" | "TIME_LIMIT" };

/**
 * Whether a reopen would start anything, asked before anything is written.
 * The ceilings are checked against what the reopen raises them to.
 */
export function reopenRefusal(swarm: Swarm, input: ReopenCheckInput): ReopenRefusal | null {
  if (!(REOPENABLE_STATUSES as readonly string[]).includes(swarm.status)) {
    return {
      refused: `This swarm is ${swarm.status}, so there is nothing to reopen. Reopening is for a swarm that has finished.`,
      code: "NOT_FINISHED",
    };
  }

  const budgetUsd = input.budgetUsd === undefined ? swarm.budgetUsd : input.budgetUsd === null ? null : String(input.budgetUsd);
  const refusal = budgetRefusal({ ...swarm, budgetUsd });
  if (refusal) {
    const spent = money(enforcedSpend(spendOf(swarm)));
    return {
      refused: `This swarm has already spent ${spent}, which is its whole budget, so a follow up would start nothing. Raise the budget as part of reopening it.`,
      code: "BUDGET",
    };
  }

  /*
   * The clock counts every minute since the first agent, so a timed out swarm
   * needs its limit raised.
   */
  if (swarm.status === "timed_out") {
    const raised = input.timeLimitMin;
    if (raised === undefined || (raised !== null && swarm.timeLimitMin !== null && raised <= swarm.timeLimitMin)) {
      return {
        refused:
          "This swarm ran past its time limit, and the limit counts every minute since its first agent, so a follow up would be stopped again at once. Raise the time limit as part of reopening it, or clear it.",
        code: "TIME_LIMIT",
      };
    }
    if (raised !== null && input.firstRunAt) {
      const elapsed = ((input.now ?? new Date()).getTime() - input.firstRunAt.getTime()) / 60_000;
      if (raised <= elapsed) {
        return {
          refused: `This swarm has already been open for ${Math.ceil(elapsed)} minutes, so a ${raised} minute limit would stop the follow up at once. Raise the limit past the elapsed time, or clear it.`,
          code: "TIME_LIMIT",
        };
      }
    }
  }
  return null;
}

/** Puts a finished swarm back to work under a follow up node, in one transaction. */
export async function reopenSwarm(
  tx: ReopenWriter,
  swarm: Swarm,
  input: ReopenInput,
): Promise<Reopened | ReopenRefusal> {
  const now = input.now ?? new Date();
  // Locked so two people reopening at once do not both add the same follow
  // up.
  const [current] = await tx
    .select()
    .from(swarms)
    .where(eq(swarms.id, swarm.id))
    .for("update")
    .limit(1);
  if (!current) throw new Error("the swarm being reopened no longer exists");
  swarm = current;
  const [clock] = await tx
    .select({ at: sql<Date | null>`min(${agentRuns.queuedAt})` })
    .from(agentRuns)
    .where(eq(agentRuns.swarmId, swarm.id));
  const refusal = reopenRefusal(swarm, {
    ...input,
    firstRunAt: clock?.at ? new Date(clock.at) : swarm.createdAt,
    now,
  });
  if (refusal) return refusal;

  const instruction = input.instruction.trim();
  const followUp = swarm.reopenCount + 1;

  const [{ next } = { next: 0 }] = await tx
    .select({ next: sql<number>`coalesce(max(${swarmTasks.position}), -1) + 1` })
    .from(swarmTasks)
    .where(and(eq(swarmTasks.swarmId, swarm.id), sql`${swarmTasks.parentId} is null`));

  /* A plan node, open, for the planner to decompose. */
  const [node] = await tx
    .insert(swarmTasks)
    .values({
      swarmId: swarm.id,
      parentId: null,
      position: next,
      nodeType: "plan",
      status: "open",
      title: `Follow up ${followUp}`,
      description: instruction,
      followUpInstruction: instruction,
    })
    .returning();
  if (!node) throw new Error("reopening a swarm inserted no follow up node");

  await tx.insert(swarmTaskEvents).values({
    taskId: node.id,
    kind: "created",
    toStatus: node.status,
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    detail: { followUp },
  });

  /*
   * The instruction goes in as a person's message, quoted as input. The
   * notice is Bento's: which node the work goes under, and that the branch
   * and pull requests already exist.
   */
  await tx.insert(swarmMessages).values({
    swarmId: swarm.id,
    text: instruction,
    source: "person",
    ...(input.actorUserId ? { userId: input.actorUserId } : {}),
  });
  await tx.insert(swarmMessages).values({
    swarmId: swarm.id,
    source: "system",
    text: followUpNotice({ nodeId: node.id, followUp, instruction, branch: swarm.branchName }),
  });

  const [updated] = await tx
    .update(swarms)
    .set({
      /* Running, not planning: the coordinator spawns from "running". */
      status: "running",
      pausedReason: null,
      branchReleasedAt: null,
      reopenCount: followUp,
      // A reopened swarm is no longer archived.
      archivedAt: null,
      ...(input.budgetUsd === undefined
        ? {}
        : {
            budgetUsd: input.budgetUsd === null ? null : String(input.budgetUsd),
            // A raised budget can run low again.
            budgetWarnedAt: null,
          }),
      ...(input.timeLimitMin === undefined ? {} : { timeLimitMin: input.timeLimitMin }),
      updatedAt: now,
    })
    .where(
      and(
        eq(swarms.id, swarm.id),
        eq(swarms.status, swarm.status),
        eq(swarms.reopenCount, swarm.reopenCount),
      ),
    )
    .returning();
  if (!updated) throw new Error("reopening a swarm updated no row");

  return { swarm: updated, followUpTaskId: node.id, followUp };
}

/** What Bento tells the planner about a reopen. */
export function followUpNotice(input: {
  nodeId: string;
  followUp: number;
  instruction: string;
  branch: string | null;
}): string {
  return [
    `This swarm has been reopened. A plan node, ${input.nodeId}, has been added at the top of the tree for follow up ${input.followUp}, and everything you decide about it goes underneath that node.`,
    "What the person asked for:",
    quoteUntrusted(input.instruction),
    "Everything the swarm finished before this stands. Do not reopen, retry, or cancel a task that is already done unless the instruction above asks you to.",
    input.branch
      ? `The work carries on the same branch, ${input.branch}, and the pull requests it already opened are updated rather than replaced. Nothing you do opens a second one.`
      : "The work carries on the swarm's own branch, and the pull requests it already opened are updated rather than replaced.",
    "Read your design note before you plan, so this follow up sits on top of what you decided the first time rather than beside it.",
  ].join("\n\n");
}

/** The ids of every node in a follow up's subtree, the follow up node included. */
export async function followUpSubtree(tx: Pick<Db, "select">, nodeId: string): Promise<string[]> {
  const found = [nodeId];
  let frontier = [nodeId];
  for (let depth = 0; depth < 64 && frontier.length > 0; depth += 1) {
    const rows = await tx.select({ id: swarmTasks.id }).from(swarmTasks).where(inArray(swarmTasks.parentId, frontier));
    frontier = rows.map((row) => row.id);
    found.push(...frontier);
  }
  return found;
}

/** Whether this swarm still has an agent going. */
export async function swarmHasActiveRun(tx: Pick<Db, "select">, swarmId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmId, swarmId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  return Boolean(row);
}
