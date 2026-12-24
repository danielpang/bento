import { asc, eq } from "drizzle-orm";
import {
  agentProfiles,
  agentRuns,
  features,
  projects,
  repositories,
  stages,
  swarmTasks,
  swarms,
} from "@bento/db";
import type { AppContext } from "../context.js";
import { BENTO_SWARM_SERVER_ID, BENTO_SWARM_SLUG } from "../mcp/swarm-server.js";
import { workBranch } from "./branch-rotation.js";
import { linkGitHubRemotes } from "./repo-remote.js";
import {
  swarmBranchName,
  swarmTaskWorkspaceKey,
  swarmWorkspaceKey,
  type WorkerIsolation,
} from "./swarm/sandbox.js";
import { workerBranchName } from "./swarm/branches.js";
import { enqueueSwarmTick } from "./swarm/coordinator.js";
import { enqueueSwarmPush } from "./swarm/remote-branches.js";
import type { PipelineRun } from "./pipeline-run.js";
import { reapIfFinished } from "./feature-lifecycle.js";

/**
 * What a run is working on, resolved once at the top of the executor. Every
 * difference between a card's run and a swarm's is resolved here into one
 * value, so there is one executor.
 */

type Run = typeof agentRuns.$inferSelect;

interface CommonSubject {
  run: Run;
  profile: typeof agentProfiles.$inferSelect;
  project: typeof projects.$inferSelect;
  organizationId: string | null;
  repoRows: (typeof repositories.$inferSelect)[];
  branch: string;
  /** Names the workspace directory and the machine. See provisionWorkspace. */
  workspaceKey: string;
  sandboxOwner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null };
  snapshotLabel: string;
  ownMcpServers: { id: string; slug: string }[];
  emitBoard(status: string): void;
  emitOutput(text: string): void;
  settle(ctx: AppContext): Promise<void>;
}

export interface PipelineSubject extends CommonSubject {
  kind: "pipeline";
  run: PipelineRun;
  feature: typeof features.$inferSelect;
  stage: typeof stages.$inferSelect;
}

export interface SwarmSubject extends CommonSubject {
  kind: "swarm";
  swarm: typeof swarms.$inferSelect;
  task: typeof swarmTasks.$inferSelect | null;
  /** Where this swarm's agents work, as recorded when the swarm was created. */
  workerIsolation: WorkerIsolation;
}

export type RunSubject = PipelineSubject | SwarmSubject;

/**
 * Reads everything a run needs and refuses a row whose references cross a
 * boundary. The tenant checks are repeated here because a row can be
 * repointed after its insert triggers ran.
 */
export async function describeRunSubject(ctx: AppContext, run: Run): Promise<RunSubject> {
  const [profile] = await ctx.db.select().from(agentProfiles).where(eq(agentProfiles.id, run.agentProfileId));
  if (!profile) throw new Error(`run ${run.id} has dangling references`);

  return run.type === "swarm"
    ? swarmSubject(ctx, run, profile)
    : pipelineSubject(ctx, run, profile);
}

async function pipelineSubject(
  ctx: AppContext,
  run: Run,
  profile: typeof agentProfiles.$inferSelect,
): Promise<PipelineSubject> {
  if (!run.featureId || !run.stageId) throw new Error(`run ${run.id} names no card`);
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, run.featureId));
  const [stage] = await ctx.db.select().from(stages).where(eq(stages.id, run.stageId));
  if (!feature || !stage) throw new Error(`run ${run.id} has dangling references`);
  if (
    stage.pipelineId !== feature.pipelineId
    || stage.organizationId !== feature.organizationId
    || profile.organizationId !== feature.organizationId
  ) {
    throw new Error(`run ${run.id} crosses a project or organization boundary`);
  }
  const project = await requireProject(ctx, feature.projectId);
  if (project.organizationId !== feature.organizationId) {
    throw new Error(`run ${run.id} has a feature outside its project organization`);
  }
  const repoRows = await repositoriesFor(ctx, project.id);

  return {
    kind: "pipeline",
    run: run as PipelineRun,
    profile,
    feature,
    stage,
    project,
    organizationId: feature.organizationId,
    repoRows,
    branch: workBranch(feature),
    workspaceKey: feature.id,
    sandboxOwner: { featureId: feature.id },
    snapshotLabel: `before ${stage.name}`,
    // A card's agent gets the team's servers and none of Bento's.
    ownMcpServers: [],
    emitBoard: (status) =>
      ctx.bus.emitBoardEvent({
        type: "run_updated",
        projectId: feature.projectId,
        featureId: feature.id,
        runId: run.id,
        status,
      }),
    emitOutput: (text) =>
      ctx.bus.emitBoardEvent({
        type: "run_output",
        projectId: feature.projectId,
        featureId: feature.id,
        runId: run.id,
        text,
      }),
    // A person may have finished the card while the run was provisioning,
    // when the reap could not yet see the machine.
    settle: async (context) => {
      await reapIfFinished(context, feature.id);
    },
  };
}

async function swarmSubject(
  ctx: AppContext,
  run: Run,
  profile: typeof agentProfiles.$inferSelect,
): Promise<SwarmSubject> {
  if (!run.swarmId) throw new Error(`run ${run.id} names no swarm`);
  const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, run.swarmId));
  if (!swarm) throw new Error(`run ${run.id} has dangling references`);
  if (profile.organizationId !== swarm.organizationId) {
    throw new Error(`run ${run.id} crosses a project or organization boundary`);
  }
  const task = run.swarmTaskId
    ? (await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, run.swarmTaskId)))[0] ?? null
    : null;
  if (run.swarmTaskId && !task) throw new Error(`run ${run.id} has dangling references`);
  if (task && task.swarmId !== swarm.id) throw new Error(`run ${run.id} crosses a swarm boundary`);

  const project = await requireProject(ctx, swarm.projectId);
  if (project.organizationId !== swarm.organizationId) {
    throw new Error(`run ${run.id} has a swarm outside its project organization`);
  }
  const repoRows = await repositoriesFor(ctx, project.id);

  /**
   * A worker gets its own machine and branch off the swarm's. The planner and
   * the merge queue share the swarm's.
   */
  /**
   * A resolver works the leaf's branch in the leaf's workspace, merging the
   * swarm's branch into it.
   */
  const workerIsolation: WorkerIsolation = swarm.workerIsolation;

  /**
   * A judge gets its own checkout too: two runs provisioning one sprite at
   * once lets a fallback on one delete the machine under the other.
   */
  const perTask =
    (run.role === "worker" || run.role === "subplanner" || run.role === "resolver" || run.role === "judge") && task;
  const branch = perTask
    ? (task.branchName ?? workerBranchName(swarm.branchName ?? swarmBranchName(swarm.slug), task.id))
    : (swarm.branchName ?? swarmBranchName(swarm.slug));

  return {
    kind: "swarm",
    run,
    profile,
    swarm,
    task,
    project,
    organizationId: swarm.organizationId,
    repoRows,
    branch,
    workspaceKey: perTask ? swarmTaskWorkspaceKey(swarm.id, task.id) : swarmWorkspaceKey(swarm.id),
    workerIsolation,
    sandboxOwner: { swarmId: swarm.id, swarmTaskId: task?.id ?? null },
    snapshotLabel: `before ${run.role}`,
    // Every swarm agent gets Bento's own server. Which tools it may call is
    // decided per call from the run's role.
    ownMcpServers: [{ id: BENTO_SWARM_SERVER_ID, slug: BENTO_SWARM_SLUG }],
    emitBoard: (status) =>
      ctx.bus.emitBoardEvent({
        type: task ? "swarm_task_updated" : "swarm_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        ...(task ? { taskId: task.id } : {}),
        status,
      }),
    // Nothing an agent said travels on a swarm's board event.
    emitOutput: () => {},
    settle: async (context) => {
      // Settlement only says the rows changed. Through enqueueSwarmTick,
      // never a bare send. The task's branch goes to GitHub first whatever
      // the outcome, since its machine can be gone later.
      if (task && (run.role === "worker" || run.role === "resolver")) {
        await enqueueSwarmPush(context, { kind: "task", taskId: task.id });
      }
      await enqueueSwarmTick(context, swarm.id);
    },
  };
}

async function requireProject(ctx: AppContext, projectId: string) {
  const [project] = await ctx.db.select().from(projects).where(eq(projects.id, projectId));
  if (!project) throw new Error(`project ${projectId} not found`);
  return project;
}

/**
 * The project's repositories, or none. Empty is not refused here: closing a
 * stranded run must work without a checkout.
 */
async function repositoriesFor(ctx: AppContext, projectId: string) {
  const selected = await ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, projectId))
    .orderBy(asc(repositories.position));
  if (selected.length === 0) return selected;
  // Repositories added by path before their remote was read have no URL. Read
  // it from the checkout once.
  return linkGitHubRemotes(ctx.db, selected);
}
