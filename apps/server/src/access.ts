import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentRuns,
  customModelProviders,
  features,
  pipelines,
  projects,
  runArtifacts,
  stages,
  swarmTasks,
  swarms,
} from "@bento/db";
import type { Context } from "hono";
import type { AppContext } from "./context.js";
import { actor } from "./middleware/actor.js";
import { isPipelineRun } from "./orchestrator/pipeline-run.js";
import { tenantDb as db } from "./middleware/tenant.js";

/** Which projects the caller may see: the ones they own. */
export async function visibleProjectFilter(_ctx: AppContext, c: Context): Promise<SQL | undefined> {
  return eq(projects.ownerId, actor(c));
}


export async function getAccessibleCustomProvider(ctx: AppContext, c: Context, id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [provider] = await db(c, ctx).select().from(customModelProviders)
    .where(and(eq(customModelProviders.id, id), isNull(customModelProviders.deletedAt)));
  if (!provider) return null;
  return provider.ownerId === actor(c) ? provider : null;
}

/** Throws-free check that the caller may act on one project. */
export async function canAccessProject(ctx: AppContext, c: Context, projectId: string): Promise<boolean> {
  const [project] = await db(c, ctx).select().from(projects).where(eq(projects.id, projectId));
  return project?.ownerId === actor(c);
}

/**
 * Entity-level access: each returns the row only when the caller may act on
 * its project, else null, which routes answer as 404 so a probe learns
 * nothing.
 */
export async function getAccessibleFeature(ctx: AppContext, c: Context, featureId: string) {
  const [feature] = await db(c, ctx).select().from(features).where(eq(features.id, featureId));
  if (!feature) return null;
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const [personal] = await db(c, ctx).select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.featureId, featureId), or(isNotNull(agentRuns.personalAccountId), sql`${agentRuns.personalCredentialIds} <> '{}'::jsonb`), ne(agentRuns.startedBy, actor(c)),
      inArray(agentRuns.status, ["queued", "starting", "running"]),
    )).limit(1);
    if (personal) return null;
  }
  return (await canAccessProject(ctx, c, feature.projectId)) ? feature : null;
}

/**
 * A card's run. A swarm run answers null: it has no feature, and swarm routes
 * reach it through their own helper.
 */
export async function getAccessibleRun(ctx: AppContext, c: Context, runId: string) {
  const [run] = await db(c, ctx).select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run || !isPipelineRun(run)) return null;
  const feature = await getAccessibleFeature(ctx, c, run.featureId);
  return feature ? { run, feature } : null;
}

/** Read-only output may belong to a card or a swarm. Both paths re-check the parent. */
export async function getAccessibleRunOutput(ctx: AppContext, c: Context, runId: string) {
  const [run] = await db(c, ctx).select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run) return null;
  if (isPipelineRun(run)) {
    const feature = await getAccessibleFeature(ctx, c, run.featureId);
    return feature ? { run, swarm: null } : null;
  }
  if (run.type !== "swarm" || !run.swarmId) return null;
  const swarm = await getAccessibleSwarm(ctx, c, run.swarmId);
  return swarm ? { run, swarm } : null;
}

/**
 * The same, for a card's artifact. Reads the row's own discriminator, and
 * checks featureId too so the caller is never handed a swarm's artifact.
 */
export async function getAccessibleArtifact(ctx: AppContext, c: Context, artifactId: string) {
  const [artifact] = await db(c, ctx).select().from(runArtifacts).where(eq(runArtifacts.id, artifactId));
  if (artifact?.type !== "pipeline" || !artifact.featureId) return null;
  const feature = await getAccessibleFeature(ctx, c, artifact.featureId);
  return feature ? artifact : null;
}

/**
 * A swarm's artifact, resolved through the swarm with the same 404. Authority
 * is the row in Postgres, never the store key. Kept separate from
 * getAccessibleArtifact so a card route is never handed a swarm's artifact.
 */
export async function getAccessibleSwarmArtifact(ctx: AppContext, c: Context, artifactId: string) {
  const [artifact] = await db(c, ctx).select().from(runArtifacts).where(eq(runArtifacts.id, artifactId));
  if (artifact?.type !== "swarm" || !artifact.swarmId) return null;
  const swarm = await getAccessibleSwarm(ctx, c, artifact.swarmId);
  return swarm ? { artifact, swarm } : null;
}

export async function getAccessibleStage(ctx: AppContext, c: Context, stageId: string) {
  const [row] = await db(c, ctx)
    .select({ stage: stages, projectId: pipelines.projectId })
    .from(stages)
    .innerJoin(pipelines, eq(pipelines.id, stages.pipelineId))
    .where(eq(stages.id, stageId));
  if (!row) return null;
  return (await canAccessProject(ctx, c, row.projectId)) ? row : null;
}

/** A swarm, resolved through the project it belongs to. */
export async function getAccessibleSwarm(ctx: AppContext, c: Context, swarmId: string) {
  const [swarm] = await db(c, ctx).select().from(swarms).where(eq(swarms.id, swarmId));
  if (!swarm) return null;
  return (await canAccessProject(ctx, c, swarm.projectId)) ? swarm : null;
}

/** A task, resolved through its swarm, which is resolved through its project. */
export async function getAccessibleSwarmTask(ctx: AppContext, c: Context, taskId: string) {
  const [row] = await db(c, ctx)
    .select({ task: swarmTasks, projectId: swarms.projectId })
    .from(swarmTasks)
    .innerJoin(swarms, eq(swarms.id, swarmTasks.swarmId))
    .where(eq(swarmTasks.id, taskId));
  if (!row) return null;
  return (await canAccessProject(ctx, c, row.projectId)) ? row : null;
}
