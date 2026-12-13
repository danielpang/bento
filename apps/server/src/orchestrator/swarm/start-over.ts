import { and, eq, sql } from "drizzle-orm";
import { swarmTasks, swarms } from "@bento/db";
import { captureJobErrors } from "../../analytics.js";
import type { AppContext } from "../../context.js";
import { QUEUE_POLL_SECONDS } from "../queue.js";
import { discardSwarmTaskWork, SandboxReapDeferred } from "../reap-sandbox.js";
import { enqueueSwarmTick } from "./coordinator.js";
import { reactivateSwarmForRetry } from "./task-actions.js";

/**
 * Starting a task over, as a job: the task is marked `startingOver`, the job
 * takes its old machine down (and the branch from a host checkout), then
 * clears the mark so the coordinator can put a new agent on it. Inline, a
 * slow provider timed the request out.
 */
export const SWARM_START_OVER_QUEUE = "swarm.task-start-over";

export const MAX_START_OVER_ATTEMPTS = 5;

const startOverWorkers = new WeakSet<object>();

export async function ensureStartOverWorker(ctx: AppContext): Promise<void> {
  if (startOverWorkers.has(ctx.boss)) return;
  startOverWorkers.add(ctx.boss);
  try {
    await ctx.boss.work<{ taskId: string }>(
      SWARM_START_OVER_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: QUEUE_POLL_SECONDS },
      captureJobErrors(ctx.analytics, SWARM_START_OVER_QUEUE, async (jobs) => {
        for (const job of jobs) await performTaskStartOver(ctx, job.data.taskId);
      }),
    );
  } catch (err) {
    startOverWorkers.delete(ctx.boss);
    throw err;
  }
}

export async function enqueueTaskStartOver(ctx: AppContext, taskId: string): Promise<void> {
  await ensureStartOverWorker(ctx);
  await ctx.boss.send(
    SWARM_START_OVER_QUEUE,
    { taskId },
    { singletonKey: taskId, retryLimit: MAX_START_OVER_ATTEMPTS, retryDelay: 30, retryBackoff: true },
  );
}

/**
 * Asked after each tick, so a job a restart lost is queued again; the
 * singleton key prevents duplicates.
 */
export async function resumeStartOvers(ctx: AppContext, swarmId: string): Promise<void> {
  const waiting = await ctx.db
    .select({ id: swarmTasks.id })
    .from(swarmTasks)
    .where(and(eq(swarmTasks.swarmId, swarmId), sql`${swarmTasks.flags} ->> 'startingOver' = 'true'`));
  for (const task of waiting) await enqueueTaskStartOver(ctx, task.id);
}

type StartOverFlags = { startingOver?: boolean; startOverAttempts?: number };

export async function performTaskStartOver(ctx: AppContext, taskId: string): Promise<void> {
  const [task] = await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, taskId)).limit(1);
  if (!task || !(task.flags as StartOverFlags).startingOver) return;
  try {
    await discardSwarmTaskWork(ctx, { swarmTaskId: task.id, branch: task.branchName });
  } catch (err) {
    // An agent is still in the machine: ask again later.
    if (err instanceof SandboxReapDeferred) throw err;
    const attempts = ((task.flags as StartOverFlags).startOverAttempts ?? 0) + 1;
    if (attempts < MAX_START_OVER_ATTEMPTS) {
      await setFlags(ctx, task.id, { startOverAttempts: attempts });
      throw err;
    }
    // The machine will not go, so the task fails with a sentence a person can
    // act on.
    await ctx.db
      .update(swarmTasks)
      .set({
        status: "failed",
        attention: "failed",
        updatedAt: new Date(),
        flags: sql`(coalesce(${swarmTasks.flags}, '{}'::jsonb) - 'startingOver' - 'startOverAttempts') || ${JSON.stringify({
          workerStopped: "its old sandbox could not be removed, so it was not started over. Retry the task to try again.",
        })}::jsonb`,
      })
      .where(eq(swarmTasks.id, task.id));
    await enqueueSwarmTick(ctx, task.swarmId);
    return;
  }
  await ctx.db
    .update(swarmTasks)
    .set({
      flags: sql`coalesce(${swarmTasks.flags}, '{}'::jsonb) - 'startingOver' - 'startOverAttempts'`,
      updatedAt: new Date(),
    })
    .where(eq(swarmTasks.id, task.id));
  await reactivateFailedSwarm(ctx, task.swarmId);
  await enqueueSwarmTick(ctx, task.swarmId);
}

/**
 * A swarm that was written failed while this task was starting over runs
 * again now. Only a failed swarm: this must not resume a person's pause.
 */
async function reactivateFailedSwarm(ctx: AppContext, swarmId: string): Promise<void> {
  const [swarm] = await ctx.db
    .select({ id: swarms.id, projectId: swarms.projectId, status: swarms.status })
    .from(swarms)
    .where(eq(swarms.id, swarmId))
    .limit(1);
  if (swarm?.status !== "failed") return;
  if (await reactivateSwarmForRetry(ctx.db, swarmId)) {
    ctx.bus.emitBoardEvent({ type: "swarm_updated", projectId: swarm.projectId, swarmId, status: "running" });
  }
}

async function setFlags(ctx: AppContext, taskId: string, flags: Record<string, unknown>): Promise<void> {
  await ctx.db
    .update(swarmTasks)
    .set({ flags: sql`coalesce(${swarmTasks.flags}, '{}'::jsonb) || ${JSON.stringify(flags)}::jsonb` })
    .where(eq(swarmTasks.id, taskId));
}
