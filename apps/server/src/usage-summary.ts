import { and, count, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@bento/db";
import { agentProfiles, agentRuns, features, projects, projectSessions, swarms } from "@bento/db";

/**
 * What a person started in a window, counted, with no titles, prompts, paths
 * or ids: the Mac app sends it to product analytics once a day.
 */
export interface UsageSummary {
  from: string;
  to: string;
  projects: number;
  sessions: number;
  threads: number;
  workstreams: number;
  cards: number;
  swarms: number;
  runs: UsageRuns[];
}

/** Runs queued in the window, by the agent's tool and model and the job they did. */
export interface UsageRuns {
  cli: string;
  model: string;
  role: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

/** The longest window one request may count, so a stale client cannot ask for everything at once. */
export const MAX_USAGE_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The window asked for, or why not. Without `from`, the last day. */
export function resolveUsageWindow(
  query: { from?: string | undefined; to?: string | undefined },
  now: Date = new Date(),
): { from: Date; to: Date } | { error: string } {
  const to = query.to ? new Date(query.to) : now;
  const from = query.from ? new Date(query.from) : new Date(to.getTime() - DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { error: "from and to must be ISO times" };
  if (from >= to) return { error: "from must be before to" };
  if (to.getTime() - from.getTime() > MAX_USAGE_DAYS * DAY_MS) return { error: `a window may span at most ${MAX_USAGE_DAYS} days` };
  return { from, to };
}

export async function usageSummary(db: Db, visible: SQL | undefined, from: Date, to: Date): Promise<UsageSummary> {
  const projectIds = (await db.select({ id: projects.id }).from(projects).where(visible)).map((p) => p.id);
  const empty: UsageSummary = {
    from: from.toISOString(),
    to: to.toISOString(),
    projects: projectIds.length,
    sessions: 0,
    threads: 0,
    workstreams: 0,
    cards: 0,
    swarms: 0,
    runs: [],
  };
  if (projectIds.length === 0) return empty;

  const created = (at: PgColumn) => and(gte(at, from), lt(at, to));
  const ofCards = and(inArray(features.projectId, projectIds), ne(features.kind, "coordinator"), created(features.createdAt));
  const countWhere = async (where: SQL | undefined) =>
    Number((await db.select({ n: count() }).from(features).where(and(ofCards, where)))[0]?.n ?? 0);

  const [sessions, threads, cards, workstreams, swarmCount, runRows] = await Promise.all([
    countWhere(and(eq(features.standalone, true), isNull(features.coordinatorId), isNull(features.projectSessionId))),
    countWhere(or(isNotNull(features.coordinatorId), isNotNull(features.projectSessionId))),
    countWhere(and(eq(features.standalone, false), isNull(features.coordinatorId), isNull(features.projectSessionId))),
    db
      .select({ n: count() })
      .from(projectSessions)
      .where(and(inArray(projectSessions.projectId, projectIds), created(projectSessions.createdAt)))
      .then((r) => Number(r[0]?.n ?? 0)),
    db
      .select({ n: count() })
      .from(swarms)
      .where(and(inArray(swarms.projectId, projectIds), created(swarms.createdAt)))
      .then((r) => Number(r[0]?.n ?? 0)),
    db
      .select({
        cli: agentProfiles.cli,
        model: agentProfiles.model,
        role: agentRuns.role,
        runs: count(),
        succeeded: sql<number>`count(*) filter (where ${agentRuns.status} = 'succeeded')`,
        failed: sql<number>`count(*) filter (where ${agentRuns.status} = 'failed')`,
        cancelled: sql<number>`count(*) filter (where ${agentRuns.status} = 'cancelled')`,
      })
      .from(agentRuns)
      .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
      .leftJoin(features, eq(features.id, agentRuns.featureId))
      .leftJoin(swarms, eq(swarms.id, agentRuns.swarmId))
      .where(
        and(
          inArray(sql`coalesce(${features.projectId}, ${swarms.projectId})`, projectIds),
          gte(agentRuns.queuedAt, from),
          lt(agentRuns.queuedAt, to),
        ),
      )
      .groupBy(agentProfiles.cli, agentProfiles.model, agentRuns.role),
  ]);

  return {
    ...empty,
    sessions,
    threads,
    cards,
    workstreams,
    swarms: swarmCount,
    runs: runRows
      .map((r) => ({
        cli: r.cli,
        model: r.model,
        role: r.role,
        runs: Number(r.runs),
        succeeded: Number(r.succeeded),
        failed: Number(r.failed),
        cancelled: Number(r.cancelled),
      }))
      .sort((a, b) => b.runs - a.runs || a.cli.localeCompare(b.cli) || a.model.localeCompare(b.model)),
  };
}
