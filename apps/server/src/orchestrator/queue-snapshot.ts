import { runSlots } from "../env.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentRuns } from "@bento/db";
import type { AppContext } from "../context.js";

export const RUN_QUEUE_SNAPSHOT_EVENT = "run queue snapshot";

export type ServerRunCounts = {
  queued: number;
  busy: number;
};

const BUSY_STATUSES = ["starting", "running"] as const;

export function tallyServerRunCounts(
  rows: Array<{ status: string; n: number | string }>,
): ServerRunCounts {
  let queued = 0;
  let busy = 0;
  for (const row of rows) {
    const n = Number(row.n);
    if (!Number.isFinite(n)) continue;
    if (row.status === "queued") queued += n;
    else if ((BUSY_STATUSES as readonly string[]).includes(row.status)) busy += n;
  }
  return { queued, busy };
}

/**
 * Server runs waiting for a worker (`queued`) and occupying one (`busy`),
 * counted from `agent_runs`, not pg-boss. Every machine reports the same
 * database wide `queued`, so a dashboard must average or max the snapshots,
 * never sum them.
 */
export async function captureRunQueueDepth(
  ctx: Pick<AppContext, "db" | "analytics" | "env">,
): Promise<void> {
  if (!ctx.analytics) return;

  const rows = await ctx.db
    .select({
      status: agentRuns.status,
      n: sql<number>`count(*)::int`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.executor, "server"),
        inArray(agentRuns.status, ["queued", "starting", "running"]),
      ),
    )
    .groupBy(agentRuns.status);

  const { queued, busy } = tallyServerRunCounts(rows);
  ctx.analytics.capture({
    event: RUN_QUEUE_SNAPSHOT_EVENT,
    properties: {
      queued,
      busy,
      workers: runSlots(ctx.env),
      role: ctx.env.BENTO_ROLE,
      ...(ctx.env.FLY_APP_NAME ? { app: ctx.env.FLY_APP_NAME } : {}),
      ...(ctx.env.FLY_MACHINE_ID ? { instance: ctx.env.FLY_MACHINE_ID } : {}),
    },
  });
}
