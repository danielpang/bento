import { and, eq, inArray } from "drizzle-orm";
import { plannerHoldSeconds, shouldHoldPlannerSession } from "@bento/core";
import { swarmTasks, swarms } from "@bento/db";
import type { AppContext } from "../../context.js";
import type { LiveConversation } from "../live-session.js";
import type { SwarmSubject } from "../run-subject.js";
import { enqueueSwarmTick } from "./coordinator.js";
import { claimNodeMessages, requeueSwarmMessages } from "./node-messages.js";

/**
 * Live stdin conversations for swarm agents. The planner stays open between
 * turns while workers are going (`shouldHoldPlannerSession`) and receives its
 * folded wake there. A worker hears messages on its node while it works and
 * is never held. Every other role closes stdin after its first turn.
 */

const LEAVES_IN_PROGRESS = ["assigned", "working"] as const;

export function plannerConversation(ctx: AppContext, input: { swarmId: string; idleSec: number }): LiveConversation {
  return {
    // Nothing parks on the planner: the coordinator delivers its wake through
    // the executor's handle.
    claim: async () => [],
    markSent: async () => {},
    requeue: async () => {},
    holdFor: async (ok) => {
      if (!ok || input.idleSec <= 0) return 0;
      const [swarm] = await ctx.db
        .select({ status: swarms.status })
        .from(swarms)
        .where(eq(swarms.id, input.swarmId))
        .limit(1);
      if (!swarm) return 0;
      const leaves = await ctx.db
        .select({ id: swarmTasks.id })
        .from(swarmTasks)
        .where(
          and(
            eq(swarmTasks.swarmId, input.swarmId),
            eq(swarmTasks.nodeType, "leaf"),
            inArray(swarmTasks.status, [...LEAVES_IN_PROGRESS]),
          ),
        );
      return shouldHoldPlannerSession({
        ok,
        swarmStatus: swarm.status,
        leavesInProgress: leaves.length,
        idleSec: input.idleSec,
      })
        ? input.idleSec
        : 0;
    },
    waitingNotice: (seconds) => {
      const window = seconds % 60 === 0 && seconds >= 120 ? `${seconds / 60} minutes` : `${seconds} seconds`;
      return (
        "The planner is waiting on its workers. Each report reaches it here as it arrives, and a message you send reaches it in this session. " +
        `The run ends after ${window} with nothing to do.`
      );
    },
    /*
     * The hold is armed, so ask for the tick that delivers what folded up
     * during the turn. Best effort: a throw here would fail a healthy run,
     * and the watchdog covers it.
     */
    onWaiting: async () => {
      try {
        await enqueueSwarmTick(ctx, input.swarmId);
      } catch (err) {
        console.warn(`could not enqueue a tick for swarm ${input.swarmId} as its planner began to wait:`, err);
        ctx.analytics?.captureException(err, null, null, { swarm_id: input.swarmId, source: "planner_hold" });
      }
    },
  };
}

export function workerConversation(
  ctx: Pick<AppContext, "db">,
  input: { taskId: string; runId: string },
): LiveConversation {
  return {
    // Bound to this run as they are claimed.
    claim: () => claimNodeMessages(ctx.db, input.taskId, input.runId),
    markSent: async () => {},
    requeue: (ids) => requeueSwarmMessages(ctx.db, ids),
    // Never held: the run's end hands its report to the planner.
    holdFor: async () => 0,
    waitingNotice: () => "",
  };
}

/** The conversation this swarm run holds, or null for a headless role. */
export async function swarmLiveConversation(
  ctx: AppContext,
  subject: SwarmSubject,
  provider: string,
): Promise<LiveConversation | null> {
  const { run, task } = subject;
  if (run.role !== "planner" && !(run.role === "worker" && task)) return null;
  if (run.role === "planner") {
    return plannerConversation(ctx, {
      swarmId: subject.swarm.id,
      idleSec: plannerHoldSeconds({ configured: ctx.env.BENTO_SWARM_PLANNER_HOLD_SEC, provider }),
    });
  }
  return workerConversation(ctx, { taskId: task!.id, runId: run.id });
}
