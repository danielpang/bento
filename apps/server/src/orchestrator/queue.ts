import type { AppContext } from "../context.js";

/**
 * How pg-boss workers pace themselves, and the one door for queuing a run.
 * pg-boss has no push: every idle worker costs a query per poll.
 */

/** Seconds an idle worker sleeps between polls, unless its queue sets its own. */
export const QUEUE_POLL_SECONDS = 10;

/** Poll seconds when a person is waiting on the job and one worker covers the queue. */
export const INTERACTIVE_POLL_SECONDS = 2;

/**
 * Poll seconds for `run.execute`, one worker per slot. enqueueRun wakes them,
 * so the poll is only a safety net.
 */
export const RUN_WORKER_POLL_SECONDS = 30;

/** Queues a run for the `run.execute` workers and wakes all of this process's own. */
export async function enqueueRun(
  ctx: Pick<AppContext, "boss" | "runWorkers"> & Partial<Pick<AppContext, "bus">>,
  runId: string,
): Promise<void> {
  await ctx.boss.send("run.execute", { runId });
  for (const id of ctx.runWorkers ?? []) ctx.boss.notifyWorker(id);
  /** And the other processes' workers, over the bus: the web app has no run workers. */
  // Optional call as well as optional bus: tests stub the bus with only the
  // methods they watch.
  ctx.bus?.emitRunControl?.({ runId, action: "queued" });
}
