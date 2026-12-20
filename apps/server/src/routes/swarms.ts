import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { seedAgentFor } from "../free-models.js";
import { attachToMessage, messageAttachments } from "../message-attachments.js";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { SandboxHandle } from "@bento/sandbox";
import {
  agentProfiles,
  agentRuns,
  ensureSwarmAgents,
  projects,
  repositories,
  runArtifacts,
  runEvents,
  sandboxes,
  swarmLandings,
  swarmMessages,
  swarmPlanSources,
  swarmPullRequests,
  swarmTaskEvents,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import {
  canAccessProject,
  getAccessibleSwarm,
  getActiveOrganizationMembership,
  visibleProjectFilter,
} from "../access.js";
import type { AppContext } from "../context.js";
import type { BoardEvent } from "../events.js";
import { runsForCaller } from "../feature-flags.js";
import { actor } from "../middleware/actor.js";
import { deferAfterCommit, deferOnRollback, respondAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { queueSwarmSandboxReap, reapSwarmSandbox } from "../orchestrator/reap-sandbox.js";
import { enqueueTaskStartOver } from "../orchestrator/swarm/start-over.js";
import { publishFinishedSwarm, type SwarmPublishResult } from "../orchestrator/swarm/complete.js";
import { driverForProject, driverForSandbox } from "../orchestrator/sandbox-driver.js";
import { markCancelled } from "../orchestrator/run-executor.js";
import { requestRunAbort } from "../orchestrator/run-ownership.js";
import { liveDeliveryOf, nudgeAndAwaitSent } from "../orchestrator/remote-live.js";
import { enqueueSwarmTick } from "../orchestrator/swarm/coordinator.js";
import { MAX_PLAN_DEPTH, MAX_SWARM_GOAL_CHARS, MAX_SWARM_WORKERS } from "@bento/core";
import { requireSwarmCompute, requireSwarms, swarmRepositoriesWithoutRemote } from "../orchestrator/swarm/gate.js";
import { swarmBranchName } from "../orchestrator/swarm/sandbox.js";
import { branchCheckoutPath, releaseSwarmBranch } from "../orchestrator/swarm/release-branch.js";
import { isSafeBranchName, workerBranchName } from "../orchestrator/swarm/branches.js";
import { commitsForTask } from "../orchestrator/swarm/landing-git.js";
import {
  addLeaf,
  addedTaskNotice,
  cancelTaskTree,
  descendantIds,
  landingRetryRefusal,
  reassignLeaf,
  reactivateSwarmForRetry,
  requeuedLanding,
  retryLeaf,
  retryRefusal,
  withdrawTaskLandings,
  splitLeaf,
} from "../orchestrator/swarm/task-actions.js";
import { quoteUntrusted } from "../orchestrator/swarm/planner-prompt.js";
import { leafReview, leafReviewerId } from "../orchestrator/swarm/planner-news.js";
import {
  collectPlanSources,
  insertPlanSources,
  listPlanSources,
  PlanSourceRefusal,
  planSourceStorageKeys,
  planSourcesInput,
} from "../orchestrator/swarm/plan-sources.js";
import { archiveReapsSandboxes, checkpointSwarmSandboxes } from "../orchestrator/swarm/archive.js";
import { reopenRefusal, reopenSwarm, swarmHasActiveRun } from "../orchestrator/swarm/reopen.js";
import { captureSwarmSpend } from "../orchestrator/swarm/spend.js";
import { budgetRefusal } from "../orchestrator/swarm/ledger.js";
import { recordSwarmAnswer } from "../orchestrator/swarm/messages.js";
import { queueSwarmSlackNotify } from "../orchestrator/slack-notify.js";
import { ACTIVE_RUN_STATUSES, NO_REPOSITORIES, projectHasRepositories, SWARM_FULL, startRunIfIdle } from "../orchestrator/start-run.js";
import { enqueueRun } from "../orchestrator/queue.js";

/**
 * The swarm board's routes. Every handler resolves its swarm through
 * getAccessibleSwarm and answers 404 otherwise.
 */

/**
 * A swarm's coordinator must hold the sandboxes to land branches, which the
 * runner protocol cannot do. A decision, not a gap.
 */
export const RUNNER_PROJECT_REFUSAL =
  "Swarms need Bento to hold the sandboxes, because the merge queue lands one branch onto another inside them. This project runs its agents on your own machines, so it cannot run a swarm. Use a card, or move the project to server-run agents.";

/** Landings the detail carries, per half (queue, history). The rest is paged. */
const LANDINGS_SHOWN = 50;
const LANDINGS_HISTORY = 10;
const LANDINGS_PAGE_MAX = 50;
const FINISHED_LANDING_STATUSES = ["landed", "failed", "cancelled"] as const;

const LANDING_COLUMNS = {
  id: swarmLandings.id,
  taskId: swarmLandings.taskId,
  branchName: swarmLandings.branchName,
  position: swarmLandings.position,
  status: swarmLandings.status,
  attempt: swarmLandings.attempt,
  error: swarmLandings.error,
  errorCode: swarmLandings.errorCode,
  resolverRunId: swarmLandings.resolverRunId,
  // When a queued row may be tried again, so the panel can show a backoff.
  notBefore: swarmLandings.notBefore,
  startedAt: swarmLandings.startedAt,
  endedAt: swarmLandings.endedAt,
};

const LANDING_IN_FLIGHT = "This task's branch is landing right now. Try again when the merge queue finishes with it.";

/** A restart can overwrite a failure the agent already recorded. Show the agent's reason. */
async function plannerFailureText(ctx: AppContext, c: Context, run: { id: string; error: string | null }) {
  const results = await db(c, ctx)
    .select({ payload: runEvents.payload })
    .from(runEvents)
    .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, "result")))
    .orderBy(desc(runEvents.seq))
    .limit(20);
  const agentError = results
    .map(({ payload }) => {
      const value = (payload as { error?: unknown }).error;
      return typeof value === "string" ? value.trim() : "";
    })
    .find((error) => error !== "" && !/server restart|Bento restarted/i.test(error));
  return agentError ?? run.error;
}

/** How many of a node's events the drawer is sent, newest first. */
const TASK_EVENTS_SHOWN = 50;

/** How many of a swarm's artifacts the console is sent, newest first. */
const SWARM_ARTIFACTS_SHOWN = 50;

/** Optional free text: trimmed, and empty stored as null. */
const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((value) => value.trim() || null)
    .nullable();

/** How the swarm is run, beyond its agents and ceilings. All optional. */
const swarmSettings = {
  judgeProfileId: z.string().uuid().nullable().optional(),
  completionCommand: optionalText(4000).optional(),
  maxPlanDepth: z.number().int().min(1).max(MAX_PLAN_DEPTH).optional(),
  plannerInstructions: optionalText(20_000).optional(),
  workerInstructions: optionalText(20_000).optional(),
};

const createSwarm = z.object({
  projectId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  goal: z.string().max(MAX_SWARM_GOAL_CHARS).default(""),
  plannerProfileId: z.string().uuid().optional(),
  workerProfileId: z.string().uuid().optional(),
  maxWorkers: z.number().int().min(1).max(MAX_SWARM_WORKERS).optional(),
  budgetUsd: z.number().min(0).max(100_000).nullish(),
  timeLimitMin: z.number().int().min(1).max(60 * 24 * 7).nullish(),
  /** A change to the code, or a document. Fixed once the swarm exists. */
  deliverable: z.enum(["code", "document"]).default("code"),
  ...swarmSettings,
  /** A branch to start from. Refused, not sanitized: the value reaches git. */
  startBranch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => isSafeBranchName(value), "that is not a branch name")
    .nullish(),
  /**
   * "goal": the planner plans. "existing": the person's plan (the sources, or
   * the goal text) becomes the tree. Sources without the mode are reference
   * material.
   */
  planMode: z.enum(["goal", "existing"]).default("goal"),
  planSources: planSourcesInput.optional(),
});

/**
 * Body cap for create: must exceed MAX_SWARM_PLAN_CHARS plus
 * MAX_SWARM_PLAN_BYTES as base64, with JSON escaping.
 */
const CREATE_BODY_BYTES = 48 * 1024 * 1024;

/** The media types the plan source content route lets a browser draw inline. Everything else downloads. */
const PLAN_SOURCE_INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "text/markdown"]);

/** How long a publish holds its swarm before another may start, should the first never finish. */
const PUBLISH_CLAIM_INTERVAL = "10 minutes";

const PUBLISH_IN_PROGRESS = "Already opening pull requests.";

function sentence(clause: string): string {
  const text = clause.charAt(0).toUpperCase() + clause.slice(1);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** A git or GitHub message with any `user:secret@` taken out of the addresses it quotes. */
function withoutUrlCredentials(message: string): string {
  return message.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");
}

/** A source's own name, defanged for a header it travels inside. */
function headerSafeName(name: string): string {
  const base = name.split("/").pop() ?? "source";
  const safe = base.replaceAll(/[^\w.-]/g, "_");
  return safe || "source";
}

/**
 * What a person may change. Not the goal (immutable; further work goes
 * through reopen) and not the status (the lifecycle routes own its rules).
 */
const updateSwarm = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    maxWorkers: z.number().int().min(1).max(MAX_SWARM_WORKERS).optional(),
    budgetUsd: z.number().min(0).max(100_000).nullable().optional(),
    timeLimitMin: z.number().int().min(1).max(60 * 24 * 7).nullable().optional(),
    /** Not nullable: a swarm needs a planner and a worker. */
    plannerProfileId: z.string().uuid().optional(),
    workerProfileId: z.string().uuid().optional(),
    ...swarmSettings,
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "nothing to change" });


/**
 * Emits the board event for a changed swarm. After the commit, never inside
 * it, so a refetch finds the state the event describes.
 */
function saySwarmChanged(
  ctx: AppContext,
  c: Context,
  swarm: Pick<typeof swarms.$inferSelect, "id" | "projectId">,
  status?: string,
): void {
  deferAfterCommit(c, async () => {
    ctx.bus.emitBoardEvent({
      type: "swarm_updated",
      projectId: swarm.projectId,
      swarmId: swarm.id,
      ...(status ? { status } : {}),
    });
  });
}

async function releaseOpenSwarmLeaves(
  ctx: AppContext,
  c: Context,
  swarm: Pick<typeof swarms.$inferSelect, "id" | "projectId">,
): Promise<void> {
  const released = await db(c, ctx)
    .update(swarmTasks)
    .set({ status: "assigned", updatedAt: new Date() })
    .where(and(eq(swarmTasks.swarmId, swarm.id), eq(swarmTasks.nodeType, "leaf"), eq(swarmTasks.status, "open"), isNull(swarmTasks.attention)))
    .returning({ id: swarmTasks.id });
  if (released.length === 0) return;
  await db(c, ctx).insert(swarmTaskEvents).values(released.map(({ id }) => ({
    taskId: id,
    kind: "status_changed" as const,
    fromStatus: "open",
    toStatus: "assigned",
    actorUserId: actor(c),
  })));
  for (const task of released) {
    deferAfterCommit(c, async () => {
      ctx.bus.emitBoardEvent({
        type: "swarm_task_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        taskId: task.id,
        status: "assigned",
      });
    });
  }
}

/** An empty plan group has no work that a dependent child can wait for. */
async function repairEmptyPlanDependencies(
  ctx: AppContext,
  c: Context,
  swarm: Pick<typeof swarms.$inferSelect, "id" | "projectId">,
): Promise<void> {
  const tasks = await db(c, ctx)
    .select({
      id: swarmTasks.id,
      parentId: swarmTasks.parentId,
      parentRelation: swarmTasks.parentRelation,
      nodeType: swarmTasks.nodeType,
      status: swarmTasks.status,
      assignedRunId: swarmTasks.assignedRunId,
    })
    .from(swarmTasks)
    .where(eq(swarmTasks.swarmId, swarm.id));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const groupsWithWork = new Set(tasks
    .filter((task) => task.parentId && task.parentRelation === "contains" && task.status !== "cancelled")
    .map((task) => task.parentId!));
  const stranded = tasks.filter((task) => {
    if (!task.parentId || task.parentRelation !== "depends_on" || task.status === "cancelled") return false;
    const parent = byId.get(task.parentId);
    return parent?.nodeType === "plan" && parent.status === "open" && !parent.assignedRunId &&
      !groupsWithWork.has(parent.id);
  });
  if (stranded.length === 0) return;

  await db(c, ctx)
    .update(swarmTasks)
    .set({ parentRelation: "contains", updatedAt: new Date() })
    .where(inArray(swarmTasks.id, stranded.map((task) => task.id)));
  await db(c, ctx).insert(swarmTaskEvents).values(stranded.map((task) => ({
    taskId: task.id,
    kind: "note" as const,
    actorUserId: actor(c),
    detail: { reason: "An empty plan group cannot be a prerequisite. This task is now part of that group." },
  })));
  for (const task of stranded) {
    deferAfterCommit(c, async () => {
      ctx.bus.emitBoardEvent({
        type: "swarm_task_updated",
        projectId: swarm.projectId,
        swarmId: swarm.id,
        taskId: task.id,
        status: task.status,
      });
    });
  }
}

/**
 * Default workers: two locally (they share the person's machine), four
 * hosted. MAX_SWARM_WORKERS is the limit.
 */
export function defaultMaxWorkers(ctx: AppContext): number {
  return ctx.env.BENTO_MODE === "multi" ? 4 : 2;
}

/**
 * Worktrees where the driver has a host checkout, else a machine per agent.
 * Reads the driver too: a local install can run on sprites.
 */
export function defaultWorkerIsolation(mode: "local" | "multi", workspace: "host" | "clone"): "sandbox" | "worktree" {
  return mode === "multi" || workspace === "clone" ? "sandbox" : "worktree";
}

async function swarmCloneWorkspace(
  ctx: AppContext,
  c: Context,
  swarm: { sandboxId: string | null; projectId: string },
): Promise<boolean> {
  if (swarm.sandboxId) {
    const [row] = await db(c, ctx)
      .select({ provider: sandboxes.provider, status: sandboxes.status })
      .from(sandboxes)
      .where(eq(sandboxes.id, swarm.sandboxId))
      .limit(1);
    if (row && row.status !== "destroyed") return driverForSandbox(ctx.drivers, row, ctx).workspace === "clone";
  }
  // No machine yet: a project set to a clone driver (Sprite or Modal) lands
  // inside the sandbox, and the default keeps that driver's workspace.
  const [project] = await db(c, ctx)
    .select({ sandboxProvider: projects.sandboxProvider, ownerId: projects.ownerId })
    .from(projects)
    .where(eq(projects.id, swarm.projectId))
    .limit(1);
  if (!project) return ctx.drivers.default.workspace === "clone";
  return (await driverForProject(ctx, project, actor(c))).workspace === "clone";
}

/** Whether this swarm may run this agent: its team's, or locally the caller's. */
async function canUseProfile(
  ctx: AppContext,
  c: Context,
  organizationId: string | null,
  profileId: string,
): Promise<boolean> {
  const [profile] = await db(c, ctx)
    .select({ ownerId: agentProfiles.ownerId, organizationId: agentProfiles.organizationId })
    .from(agentProfiles)
    .where(eq(agentProfiles.id, profileId))
    .limit(1);
  if (!profile) return false;
  return organizationId
    ? profile.organizationId === organizationId
    : profile.organizationId === null && profile.ownerId === actor(c);
}

export function swarmRoutes(ctx: AppContext) {
  return new Hono()
    /** This project's swarms, newest first, without their trees. */
    .get("/", async (c) => {
      const refusal = await requireSwarms(ctx, c);
      if (refusal) return c.json(refusal.body, refusal.status);
      const projectId = c.req.query("projectId");
      if (projectId) {
        if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      }
      const visible = await visibleProjectFilter(ctx, c);
      const rows = await db(c, ctx)
        .select({
          swarm: swarms,
          tasks: sql<number>`(select count(*)::int from ${swarmTasks} where ${swarmTasks.swarmId} = ${swarms.id})`,
          done: sql<number>`(select count(*)::int from ${swarmTasks} where ${swarmTasks.swarmId} = ${swarms.id} and ${swarmTasks.status} = 'done')`,
          attention: sql<number>`(select count(*)::int from ${swarmTasks} where ${swarmTasks.swarmId} = ${swarms.id} and ${swarmTasks.attention} is not null)`,
        })
        .from(swarms)
        .innerJoin(projects, eq(projects.id, swarms.projectId))
        .where(and(visible, projectId ? eq(swarms.projectId, projectId) : undefined))
        .orderBy(desc(swarms.createdAt));
      return c.json(
        rows.map((row) => ({ ...row.swarm, counts: { tasks: row.tasks, done: row.done, attention: row.attention } })),
      );
    })
    /**
     * Creates a swarm and starts its planner here: the coordinator only
     * reacts to rows, and there are none yet.
     */
    .post("/", bodyLimit({ maxSize: CREATE_BODY_BYTES }), zValidator("json", createSwarm), async (c) => {
      const body = c.req.valid("json");
      const [project] = await db(c, ctx).select().from(projects).where(eq(projects.id, body.projectId));
      if (!project || !(await canAccessProject(ctx, c, project.id))) {
        return c.json({ error: "not found" }, 404);
      }
      // The gate is asked about the project's team, not the caller's open
      // tab.
      const refusal = await requireSwarmCompute(ctx, c, project.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      if (project.executor === "runner") {
        return c.json({ error: RUNNER_PROJECT_REFUSAL, code: "RUNNER_PROJECT" }, 400);
      }
      if (!(await projectHasRepositories(db(c, ctx), project.id))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }
      const remoteless = swarmRepositoriesWithoutRemote(
        ctx,
        await db(c, ctx).select({ name: repositories.name, repoUrl: repositories.repoUrl }).from(repositories).where(eq(repositories.projectId, project.id)),
      );
      if (remoteless.length > 0) {
        return c.json({
          error: `${remoteless.join(", ")} needs a GitHub repository to run swarms.`,
          code: "SWARM_GITHUB_REQUIRED",
        }, 409);
      }

      /* Asked before anything is written. startRunIfIdle asks again. */
      if (ctx.entitlements?.canStartRun && project.organizationId) {
        const overLimit = await ctx.entitlements.canStartRun(project.organizationId);
        if (overLimit) return c.json({ error: overLimit.reason, code: "PLAN_LIMIT" }, 402);
      }

      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && project.organizationId && !membership) {
        return c.json({ error: "not found" }, 404);
      }
      for (const profileId of [body.plannerProfileId, body.workerProfileId, body.judgeProfileId]) {
        if (profileId && !(await canUseProfile(ctx, c, project.organizationId, profileId))) {
          return c.json({ error: "agent not found" }, 404);
        }
      }
      /* Missing agents default to the install's Swarm Planner and Swarm Worker. */
      const defaults =
        body.plannerProfileId && body.workerProfileId
          ? null
          : await ensureSwarmAgents(db(c, ctx), {
              ownerId: actor(c),
              organizationId: ctx.env.BENTO_MODE === "multi" ? project.organizationId : null,
              agent: await seedAgentFor(ctx, db(c, ctx), actor(c), project.organizationId),
            });
      const plannerProfileId = body.plannerProfileId ?? defaults?.planner ?? null;
      const workerProfileId = body.workerProfileId ?? defaults?.worker ?? null;
      if (!plannerProfileId) {
        return c.json({ error: "Choose a planner agent for this swarm." }, 400);
      }

      const budgetUsd = body.budgetUsd === undefined || body.budgetUsd === null ? null : String(body.budgetUsd);
      const budget = budgetRefusal({
        budgetUsd,
        spentMeasuredUsd: "0",
        spentEstimatedUsd: "0",
        spentAssumedUsd: "0",
        spentNotionalUsd: "0",
      });
      if (budget) return c.json({ error: budget, code: "PLAN_LIMIT" }, 402);

      /* Resolved before anything is written: an unreadable page refuses it all. */
      let planSources;
      try {
        planSources = await collectPlanSources(ctx.env, body.planSources ?? [], { hasStore: ctx.artifacts !== null });
      } catch (err) {
        if (err instanceof PlanSourceRefusal) return c.json({ error: err.message, code: "PLAN_SOURCE" }, 400);
        throw err;
      }

      const slug = await uniqueSlug(ctx, c, project.id, body.title);
      const [swarm] = await db(c, ctx)
        .insert(swarms)
        .values({
          projectId: project.id,
          slug,
          title: body.title,
          goal: body.goal,
          plannerProfileId,
          workerProfileId,
          /* Recorded now, so the shape cannot change under the swarm. */
          workerIsolation: defaultWorkerIsolation(
            ctx.env.BENTO_MODE === "multi" ? "multi" : "local",
            (await driverForProject(ctx, project, actor(c))).workspace,
          ),
          judgeProfileId: body.judgeProfileId ?? null,
          completionCommand: body.completionCommand ?? null,
          maxPlanDepth: body.maxPlanDepth ?? 1,
          plannerInstructions: body.plannerInstructions ?? null,
          workerInstructions: body.workerInstructions ?? null,
          // Planning, not draft: the planner starts below.
          status: "planning",
          branchName: swarmBranchName(slug),
          deliverable: body.deliverable,
          startBranch: body.startBranch ?? null,
          planMode: body.planMode,
          maxWorkers: body.maxWorkers ?? defaultMaxWorkers(ctx),
          budgetUsd,
          timeLimitMin: body.timeLimitMin ?? null,
          startedBy: actor(c),
        })
        .returning();
      if (!swarm) return c.json({ error: "something went wrong starting the swarm; try again" }, 500);
      /*
       * The bytes are stored now, and the removal registered here runs on a
       * rollback. A throw here is a bug, not a 400.
       */
      const shelved = await insertPlanSources(db(c, ctx), ctx.artifacts, { id: swarm.id, organizationId: swarm.organizationId }, planSources);
      if (shelved.length > 0 && ctx.artifacts) {
        const store = ctx.artifacts;
        deferOnRollback(c, async () => {
          await store.remove(shelved);
        });
      }

      const run = await startRunIfIdle(
        db(c, ctx),
        {
          type: "swarm" as const,
          swarmId: swarm.id,
          role: "planner",
          agentProfileId: plannerProfileId,
          // Empty, so the executor builds the opening prompt: it needs
          // checkout paths that do not exist until the sandbox does.
          prompt: "",
          executor: "server",
          startedBy: actor(c),
        },
        ctx.entitlements,
        ctx.analytics,
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (run === "gone") return c.json({ error: "not found" }, 404);
      /* Neither refusal is reachable on a swarm just created. */
      const started = run === "busy" || run === SWARM_FULL ? null : run;
      if (started && "outOfCompute" in started) {
        return c.json({ error: started.outOfCompute, code: "PLAN_LIMIT" }, 402);
      }
      if (started) {
        deferAfterCommit(c, async () => {
          await enqueueRun(ctx, started.id);
        });
      }
      deferAfterCommit(c, () => queueSwarmSlackNotify(ctx, { type: "swarm_created", swarmId: swarm.id, userId: actor(c) }));
      return c.json({ ...swarm, plannerRunId: started?.id ?? null }, 201);
    })
    /** One swarm with its plan. The tree travels flat, each node naming its parent. */
    .get("/:id", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      const tasks = await db(c, ctx)
        .select()
        .from(swarmTasks)
        .where(eq(swarmTasks.swarmId, swarm.id))
        .orderBy(asc(swarmTasks.position), asc(swarmTasks.createdAt));
      const runs = await db(c, ctx)
        .select({
          id: agentRuns.id,
          role: agentRuns.role,
          status: agentRuns.status,
          swarmTaskId: agentRuns.swarmTaskId,
          queuedAt: agentRuns.queuedAt,
          startedAt: agentRuns.startedAt,
          agentStartedAt: agentRuns.agentStartedAt,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .orderBy(desc(agentRuns.queuedAt));
      const [{ agentTimeMs = 0 } = { agentTimeMs: 0 }] = await db(c, ctx)
        .select({ agentTimeMs: sql<number>`coalesce(sum(case
          when ${agentRuns.startedAt} is not null
            and (${agentRuns.endedAt} is not null or ${agentRuns.status} = 'running')
            and ${agentRuns.billable} = true
            and not (${agentRuns.status} in ('failed', 'cancelled') and ${agentRuns.agentStartedAt} is null)
          then greatest(0, extract(epoch from (coalesce(${agentRuns.endedAt}, now()) - ${agentRuns.startedAt})) * 1000)
          else 0 end), 0)::double precision` })
        .from(agentRuns)
        .where(eq(agentRuns.swarmId, swarm.id));
      const plannerRuns = await db(c, ctx)
        .select({
          id: agentRuns.id,
          status: agentRuns.status,
          error: agentRuns.error,
          agentProfileId: agentRuns.agentProfileId,
          queuedAt: agentRuns.queuedAt,
          startedAt: agentRuns.startedAt,
          endedAt: agentRuns.endedAt,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner")))
        .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id));
      const [plannerRun] = plannerRuns;
      const [plannerAgent] = plannerRun
        ? await db(c, ctx)
            .select({ name: agentProfiles.name, cli: agentProfiles.cli, model: agentProfiles.model })
            .from(agentProfiles)
            .where(eq(agentProfiles.id, plannerRun.agentProfileId))
            .limit(1)
        : [];
      const plannerError = plannerRun?.status === "failed" ? await plannerFailureText(ctx, c, plannerRun) : plannerRun?.error ?? null;
      /**
       * The queue and the history are separate capped queries: one query
       * ordered by position would return only the oldest rows. The queue
       * orders by position, then creation.
       */
      const inQueue = await db(c, ctx)
        .select(LANDING_COLUMNS)
        .from(swarmLandings)
        .where(
          and(
            eq(swarmLandings.swarmId, swarm.id),
            inArray(swarmLandings.status, ["landing", "conflicted", "queued"]),
          ),
        )
        .orderBy(asc(swarmLandings.position), asc(swarmLandings.createdAt))
        .limit(LANDINGS_SHOWN);
      const finished = await db(c, ctx)
        .select(LANDING_COLUMNS)
        .from(swarmLandings)
        .where(
          and(
            eq(swarmLandings.swarmId, swarm.id),
            inArray(swarmLandings.status, FINISHED_LANDING_STATUSES),
          ),
        )
        .orderBy(desc(swarmLandings.endedAt), desc(swarmLandings.createdAt), desc(swarmLandings.id))
        .limit(LANDINGS_HISTORY);
      const landings = [...inQueue, ...finished];
      const [landingSummary] = await db(c, ctx)
        .select({
          total: sql<number>`count(*)::integer`,
          committed: sql<number>`count(*) filter (where ${swarmLandings.status} = 'landed')::integer`,
        })
        .from(swarmLandings)
        .where(eq(swarmLandings.swarmId, swarm.id));
      /** What the swarm published, one row per repository. */
      const pullRequests = await db(c, ctx)
        .select({
          id: swarmPullRequests.id,
          repoUrl: swarmPullRequests.repoUrl,
          number: swarmPullRequests.number,
          url: swarmPullRequests.url,
          headSha: swarmPullRequests.headSha,
        })
        .from(swarmPullRequests)
        .where(eq(swarmPullRequests.swarmId, swarm.id))
        .orderBy(asc(swarmPullRequests.createdAt));
      /** What the person handed the planner, without the text. */
      const planSources = await listPlanSources(db(c, ctx), swarm.id);
      const retryable = await landingRetryableTasks(ctx, c, swarm, tasks);
      const reviewerIds = [
        ...new Set(
          tasks
            .filter((task) => leafReview(task, null) !== null)
            .map((task) => leafReviewerId(task.flags))
            .filter((id): id is string => id !== null),
        ),
      ];
      const reviewers = new Map(
        reviewerIds.length === 0
          ? []
          : (
              await db(c, ctx)
                .select({ id: agentRuns.id, status: agentRuns.status })
                .from(agentRuns)
                .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.id, reviewerIds)))
            ).map((run) => [run.id, run.status] as const),
      );
      return c.json({
        swarm,
        tasks: tasks.map((task) => {
          const reviewerId = leafReviewerId(task.flags);
          return {
            ...task,
            canRetryLanding: retryable.has(task.id),
            review: leafReview(task, reviewerId ? reviewers.get(reviewerId) ?? null : null),
          };
        }),
        planSources,
        activeRuns: runs,
        agentTimeMs,
        plannerRun: plannerRun ? { ...plannerRun, error: plannerError, agent: plannerAgent ?? null } : null,
        plannerRuns: plannerRuns.map(({ id, queuedAt, endedAt }) => ({ id, queuedAt, endedAt })).reverse(),
        landings,
        landingSummary: landingSummary ?? { total: 0, committed: 0 },
        branchCheckout: {
          mode: (await swarmCloneWorkspace(ctx, c, swarm)) ? "remote" : "worktree",
          released: swarm.branchReleasedAt !== null,
        },
        pullRequests,
      });
    })
    /** Older merge queue history, newest first, searchable by title or branch. */
    .get("/:id/landings", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const parsed = z
        .object({
          q: z.string().trim().max(200).optional(),
          offset: z.coerce.number().int().min(0).max(100_000).default(0),
          limit: z.coerce.number().int().min(1).max(LANDINGS_PAGE_MAX).default(LANDINGS_PAGE_MAX),
        })
        .safeParse(c.req.query());
      if (!parsed.success) return c.json({ error: "Invalid page." }, 400);
      const { q, offset, limit } = parsed.data;
      const pattern = q ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
      const rows = await db(c, ctx)
        .select(LANDING_COLUMNS)
        .from(swarmLandings)
        .leftJoin(swarmTasks, eq(swarmTasks.id, swarmLandings.taskId))
        .where(
          and(
            eq(swarmLandings.swarmId, swarm.id),
            inArray(swarmLandings.status, FINISHED_LANDING_STATUSES),
            pattern
              ? sql`(${swarmTasks.title} ilike ${pattern} or ${swarmLandings.branchName} ilike ${pattern})`
              : undefined,
          ),
        )
        .orderBy(desc(swarmLandings.endedAt), desc(swarmLandings.createdAt), desc(swarmLandings.id))
        .offset(offset)
        .limit(limit + 1);
      const landings = rows.slice(0, limit);
      return c.json({ landings, next: rows.length > limit ? offset + limit : null });
    })
    .post("/:id/branch/release", async (c) => {
      const accessible = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!accessible) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, accessible.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      if (await swarmCloneWorkspace(ctx, c, accessible)) {
        return c.json({ error: "This deployment does not keep a local swarm worktree." }, 409);
      }
      const [swarm] = await db(c, ctx)
        .select()
        .from(swarms)
        .where(eq(swarms.id, accessible.id))
        .for("update");
      if (!swarm) return c.json({ error: "not found" }, 404);
      if (swarm.branchReleasedAt) return c.json({ released: true });
      if (swarm.status !== "done") {
        return c.json({ error: "Finish the swarm before releasing its branch." }, 409);
      }
      if (await swarmHasActiveRun(db(c, ctx), swarm.id)) {
        return c.json({ error: "An agent is still working. Wait for it to finish before releasing the branch." }, 409);
      }
      const [pending] = await db(c, ctx)
        .select({ count: sql<number>`count(*)::integer` })
        .from(swarmLandings)
        .where(and(eq(swarmLandings.swarmId, swarm.id), inArray(swarmLandings.status, ["queued", "landing", "conflicted"])));
      if (pending?.count) {
        return c.json({ error: "The merge queue still has branches to process." }, 409);
      }
      const repos = await db(c, ctx)
        .select({ name: repositories.name, localPath: repositories.localPath })
        .from(repositories)
        .where(eq(repositories.projectId, swarm.projectId));
      if (!swarm.branchName || repos.length === 0) {
        return c.json({ error: "This swarm has no local branch to release." }, 409);
      }
      try {
        // An idle container may still mount this directory, so stop it before
        // git removes the checkout. The leaves' machines wait on this route's
        // lock and go in their own reap after the commit.
        await reapSwarmSandbox(ctx, swarm.id, { leaves: false, immediate: true });
        await releaseSwarmBranch(ctx.worktrees, swarm.id, swarm.branchName, repos);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "Could not release the branch." }, 409);
      }
      await db(c, ctx).update(swarms).set({ branchReleasedAt: new Date() }).where(eq(swarms.id, swarm.id));
      deferAfterCommit(c, () => queueSwarmSandboxReap(ctx, swarm.id, { immediate: true }));
      saySwarmChanged(ctx, c, swarm, "done");
      return c.json({ released: true });
    })
    .patch("/:id", zValidator("json", updateSwarm), async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      // A new ceiling, agent or setting can put agents back to work, so only
      // a rename or an archive skips the waitlist check.
      const startsWork = Object.keys(body).some((key) => key !== "title" && key !== "archived");
      const refusal = startsWork
        ? await requireSwarmCompute(ctx, c, swarm.organizationId)
        : await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      for (const profileId of [body.plannerProfileId, body.workerProfileId, body.judgeProfileId]) {
        if (profileId && !(await canUseProfile(ctx, c, swarm.organizationId, profileId))) {
          return c.json({ error: "agent not found" }, 404);
        }
      }

      const { budgetUsd, archived, ...rest } = body;
      const [updated] = await db(c, ctx)
        .update(swarms)
        .set({
          ...rest,
          ...(budgetUsd === undefined ? {} : { budgetUsd: budgetUsd === null ? null : String(budgetUsd) }),
          ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }),
          updatedAt: new Date(),
        })
        .where(eq(swarms.id, swarm.id))
        .returning();
      /*
       * A raised ceiling must tick the reconciler: nothing else asks a
       * stopped swarm again. Lowering applies as workers finish. A changed
       * budget clears the warning latch.
       */
      /* A new judge, completion command or worker also needs a tick. */
      const ceilingMoved =
        rest.maxWorkers !== undefined ||
        budgetUsd !== undefined ||
        rest.timeLimitMin !== undefined ||
        rest.judgeProfileId !== undefined ||
        rest.plannerProfileId !== undefined ||
        rest.workerProfileId !== undefined ||
        rest.completionCommand !== undefined ||
        rest.maxPlanDepth !== undefined;
      if (budgetUsd !== undefined) {
        await db(c, ctx).update(swarms).set({ budgetWarnedAt: null }).where(eq(swarms.id, swarm.id));
      }
      if (ceilingMoved) deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      /* Only a finished swarm's machines are reaped. Safe to queue twice. */
      if (archived === true && archiveReapsSandboxes(swarm)) {
        deferAfterCommit(c, () => queueSwarmSandboxReap(ctx, swarm.id, { immediate: true }));
      }
      saySwarmChanged(ctx, c, swarm);
      return c.json(updated);
    })
    /**
     * Pauses a swarm, writing the status and the reason together. Nothing
     * running is killed.
     */
    .post("/:id/pause", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      if (swarm.status === "done" || swarm.status === "cancelled") {
        return c.json({ error: `This swarm is ${swarm.status}, so there is nothing to pause.` }, 409);
      }
      const [paused] = await db(c, ctx)
        .update(swarms)
        .set({ status: "paused", pausedReason: "manual", updatedAt: new Date() })
        .where(eq(swarms.id, swarm.id))
        .returning();
      /* After the commit and off the request: a slow provider must not fail it. */
      deferAfterCommit(c, async () => {
        await checkpointSwarmSandboxes(ctx.db, ctx.drivers, swarm.id, `swarm-pause-${swarm.id}`);
      });
      saySwarmChanged(ctx, c, swarm, "paused");
      return c.json(paused);
    })
    /** Stops a swarm for good, agents included. Its rows stay. */
    .post("/:id/cancel", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      if (swarm.status === "done") {
        return c.json({ error: "This swarm is done, so there is nothing to stop." }, 409);
      }
      const now = new Date();
      /*
       * The status is written before the runs are stopped. A tick locks the
       * swarm row first, so it either waits and spawns nothing, or its runs
       * are found by the query below.
       */
      const [cancelled] = await db(c, ctx)
        .update(swarms)
        .set({ status: "cancelled", pausedReason: null, updatedAt: now })
        .where(eq(swarms.id, swarm.id))
        .returning();

      /*
       * Queued and conflicted landings go in the same transaction. A landing
       * in flight belongs to whatever is performing it.
       */
      await db(c, ctx)
        .update(swarmLandings)
        .set({ status: "cancelled", endedAt: now, updatedAt: now })
        .where(
          and(eq(swarmLandings.swarmId, swarm.id), inArray(swarmLandings.status, ["queued", "conflicted"])),
        );

      /*
       * Through markCancelled: a compare-and-set that also revokes the run's
       * gateway token and meters the hours. A run held by another process is
       * marked, and its later finish is refused.
       */
      const active = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
      for (const run of active) {
        requestRunAbort(ctx, run.id);
        await markCancelled(ctx, run.id);
      }

      /* After the commit, so the reap reads the runs as cancelled. */
      deferAfterCommit(c, () => queueSwarmSandboxReap(ctx, swarm.id, { immediate: true }));
      /* After the commit, so the event reads the figures just written. */
      deferAfterCommit(c, () => captureSwarmSpend(ctx, swarm.id, "cancelled"));
      saySwarmChanged(ctx, c, swarm, "cancelled");
      return c.json(cancelled);
    })
    /** Starts or resumes the work. Until then the coordinator spawns nobody. */
    /**
     * Opens pull requests: "combined" (the swarm's branch) or "stacked" (one
     * per landed task). Allowed once a task has landed; asking again adds the
     * tasks landed since.
     */
    .post("/:id/publish", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const body = await c.req.json().catch(() => ({}));
      const parsed = z.object({ mode: z.enum(["combined", "stacked"]) }).safeParse(body);
      if (!parsed.success) return c.json({ error: "Choose combined or stacked pull requests." }, 400);
      const [landed] = await db(c, ctx)
        .select({ id: swarmLandings.id })
        .from(swarmLandings)
        .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "landed")))
        .limit(1);
      if (!landed) {
        return c.json({ error: "Nothing has been committed to the swarm's branch yet, so there is nothing to open a pull request for." }, 409);
      }
      /*
       * One publish at a time: two race on the push lease. The claim lapses,
       * so a dead server does not hold it.
       */
      const [claimed] = await db(c, ctx)
        .update(swarms)
        .set({ publishingSince: sql`now()` })
        .where(and(
          eq(swarms.id, swarm.id),
          or(isNull(swarms.publishingSince), lt(swarms.publishingSince, sql`now() - ${PUBLISH_CLAIM_INTERVAL}::interval`)),
        ))
        .returning({ id: swarms.id });
      if (!claimed) return c.json({ error: PUBLISH_IN_PROGRESS }, 409);
      // After the commit, so the push and the GitHub calls hold no pooled
      // connection.
      respondAfterCommit(c, async () => {
        let result: SwarmPublishResult | null;
        try {
          result = await publishFinishedSwarm(ctx, swarm.id, parsed.data.mode);
        } catch (err) {
          console.error(`swarm ${swarm.id}: publish failed:`, err);
          ctx.analytics?.captureException(err, null, swarm.organizationId, { source: "swarm_publish", swarm_id: swarm.id });
          return c.json({ error: "Could not open the pull request." }, 502);
        } finally {
          await ctx.db.update(swarms).set({ publishingSince: null }).where(eq(swarms.id, swarm.id)).catch((err) => {
            console.error(`swarm ${swarm.id}: could not release the publish claim:`, err);
          });
        }
        if (!result) return c.json({ error: "not found" }, 404);
        if (result.skipped) return c.json({ error: sentence(result.skipped) }, 409);
        if (result.published.length === 0) {
          const reasons = result.failures.map((failure) => `${failure.name}: ${withoutUrlCredentials(failure.reason)}`).join(" ");
          return c.json({ error: `Could not open the pull request. ${reasons}`.trim() }, 502);
        }
        /*
         * Published, so an ended swarm gives its machines back. The reap
         * saves every branch first.
         */
        const [ended] = await ctx.db.select({ status: swarms.status }).from(swarms).where(eq(swarms.id, swarm.id)).limit(1);
        if (ended && archiveReapsSandboxes(ended)) {
          await queueSwarmSandboxReap(ctx, swarm.id).catch((err) => {
            console.error(`swarm ${swarm.id}: could not queue the reap of its sandboxes:`, err);
          });
        }
        const failures = result.failures.map((failure) => ({ name: failure.name, reason: withoutUrlCredentials(failure.reason) }));
        return c.json({ mode: parsed.data.mode, pullRequests: result.published, failures, behind: result.behind === true });
      });
      return c.json({ error: "Could not open the pull request." }, 500);
    })
    .post("/:id/planner/retry", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      if (swarm.status !== "planning") {
        return c.json({ error: "Only a swarm waiting for its first plan can retry the planner." }, 409);
      }
      const [latest] = await db(c, ctx)
        .select({ status: agentRuns.status, agentProfileId: agentRuns.agentProfileId })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner")))
        .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id))
        .limit(1);
      if (latest?.status !== "failed") {
        return c.json({ error: "The planner has not failed, so there is nothing to retry." }, 409);
      }
      const [{ count } = { count: 0 }] = await db(c, ctx)
        .select({ count: sql<number>`count(*)::int` })
        .from(swarmTasks)
        .where(eq(swarmTasks.swarmId, swarm.id));
      if (count > 0) {
        return c.json({ error: "This swarm already has a plan. Start it or send the planner a message." }, 409);
      }
      if (!(await projectHasRepositories(db(c, ctx), swarm.projectId))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }
      const plannerProfileId = swarm.plannerProfileId ?? latest.agentProfileId;
      const run = await startRunIfIdle(
        db(c, ctx),
        {
          type: "swarm",
          swarmId: swarm.id,
          role: "planner",
          agentProfileId: plannerProfileId,
          prompt: "",
          executor: "server",
          startedBy: actor(c),
        },
        ctx.entitlements,
        ctx.analytics,
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (run === "gone") return c.json({ error: "not found" }, 404);
      if (run === "busy" || run === SWARM_FULL) {
        return c.json({ error: "The planner is already working. Wait for it to finish." }, 409);
      }
      if ("outOfCompute" in run) {
        return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
      }
      deferAfterCommit(c, () => enqueueRun(ctx, run.id));
      saySwarmChanged(ctx, c, swarm, "planning");
      return c.json({ runId: run.id }, 201);
    })
    .post("/:id/planner/stop", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      const [run] = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner"), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .orderBy(desc(agentRuns.queuedAt))
        .limit(1);
      if (!run) return c.json({ error: "The planner is not running." }, 409);

      requestRunAbort(ctx, run.id);
      await markCancelled(ctx, run.id);
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      saySwarmChanged(ctx, c, swarm);
      return c.json({ runId: run.id, status: "cancelled" });
    })
    /** Stops the worker on one leaf. The leaf fails; it is not cancelled. */
    .post("/:id/tasks/:taskId/stop", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const [task] = await db(c, ctx)
        .select({ id: swarmTasks.id })
        .from(swarmTasks)
        .where(and(eq(swarmTasks.id, c.req.param("taskId")), eq(swarmTasks.swarmId, swarm.id)))
        .limit(1);
      if (!task) return c.json({ error: "not found" }, 404);

      const [run] = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.swarmId, swarm.id),
            eq(agentRuns.swarmTaskId, task.id),
            // A worker only: stopping a resolver would spend the conflict's
            // one try, and a judge is the swarm's final check.
            eq(agentRuns.role, "worker"),
            inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
          ),
        )
        .orderBy(desc(agentRuns.queuedAt))
        .limit(1);
      if (!run) return c.json({ error: "No worker is running on this task." }, 409);

      requestRunAbort(ctx, run.id);
      await markCancelled(ctx, run.id);
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      saySwarmChanged(ctx, c, swarm);
      return c.json({ runId: run.id, status: "cancelled" });
    })
    .post("/:id/start", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      /* A ceiling is lifted by raising it (PATCH or reopen), not by starting. */
      if (swarm.status === "budget_exhausted") {
        return c.json({
          error: "This swarm reached its budget. Raise the budget in Settings and it carries on, or add a follow up with a higher budget.",
          code: "BUDGET",
        }, 409);
      }
      if (swarm.status === "timed_out") {
        return c.json({
          error: "This swarm reached its time limit. Raise the time limit in Settings and it carries on, or add a follow up with a longer limit.",
          code: "TIME_LIMIT",
        }, 409);
      }

      const [{ count } = { count: 0 }] = await db(c, ctx)
        .select({ count: sql<number>`count(*)::int` })
        .from(swarmTasks)
        .where(and(eq(swarmTasks.swarmId, swarm.id), eq(swarmTasks.nodeType, "leaf"), sql`${swarmTasks.status} <> 'cancelled'`));
      if (count === 0) {
        const [latestPlanner] = await db(c, ctx)
          .select({ id: agentRuns.id, status: agentRuns.status, error: agentRuns.error })
          .from(agentRuns)
          .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner")))
          .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id))
          .limit(1);
        if (latestPlanner?.status === "failed") {
          const error = await plannerFailureText(ctx, c, latestPlanner);
          return c.json({
            error: `The planner failed before it could make a plan. ${error ?? "Check the planner run for details."} Retry the planner.`,
            code: "PLANNER_FAILED",
          }, 409);
        }
        return c.json(
          { error: "This swarm has no plan yet, so there is nothing to start. Wait for the planner or check its output.", code: "NO_PLAN" },
          409,
        );
      }
      // Older coordinator versions could mark a swarm done with a dependent
      // leaf still open. Such a swarm may be started again to work it.
      const [unfinishedLeaf] = swarm.status === "done"
        ? await db(c, ctx)
          .select({ id: swarmTasks.id })
          .from(swarmTasks)
          .where(and(
            eq(swarmTasks.swarmId, swarm.id),
            eq(swarmTasks.nodeType, "leaf"),
            eq(swarmTasks.status, "open"),
            isNull(swarmTasks.attention),
          ))
          .limit(1)
        : [];
      if (swarm.status === "cancelled" || (swarm.status === "done" && !unfinishedLeaf)) {
        return c.json({ error: `This swarm is ${swarm.status}, so it cannot be started.` }, 409);
      }
      if (swarm.status === "done" && swarm.branchReleasedAt && swarm.branchName && !(await swarmCloneWorkspace(ctx, c, swarm))) {
        const repos = await db(c, ctx)
          .select({ name: repositories.name, localPath: repositories.localPath })
          .from(repositories)
          .where(eq(repositories.projectId, swarm.projectId));
        for (const repo of repos) {
          const checkout = await branchCheckoutPath(repo.localPath, swarm.branchName);
          if (checkout) {
            return c.json({
              error: `Switch ${repo.name} to another branch before approving this work. ${swarm.branchName} is checked out at ${checkout}.`,
              code: "BRANCH_IN_USE",
            }, 409);
          }
        }
      }
      const [activePlanner] = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner"), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .limit(1);
      if (activePlanner) {
        return c.json({ error: "The planner is still working. Wait for it to finish or stop it before approving the plan." }, 409);
      }

      // A planner can put a task below an empty plan group as depends_on,
      // which can never start. Such children are treated as the group's work.
      await repairEmptyPlanDependencies(ctx, c, swarm);
      // A planner interrupted after creating the tree can leave every leaf
      // open, which the coordinator does not spawn. Assign them all; the
      // dependency check still holds each until its prerequisite finishes.
      await releaseOpenSwarmLeaves(ctx, c, swarm);
      const now = new Date();
      const [started] = await db(c, ctx)
        .update(swarms)
        .set({
          status: "running",
          pausedReason: null,
          branchReleasedAt: null,
          // Resuming a usage limit pause overrides the reset: the failures so far count as handled.
          ...(swarm.status === "paused" && swarm.pausedReason === "usage_limit" ? { pausedUntil: now } : {}),
          updatedAt: now,
        })
        .where(eq(swarms.id, swarm.id))
        .returning();
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      saySwarmChanged(ctx, c, swarm, "running");
      return c.json(started);
    })
    /**
     * Reopens a finished swarm with a follow up, on the same branch, so its
     * open pull requests update. Rules live in reopen.ts.
     */
    .post(
      "/:id/reopen",
      zValidator(
        "json",
        z
          .object({
            instruction: z.string().trim().min(1).max(20_000),
            budgetUsd: z.number().min(0).max(100_000).nullable().optional(),
            timeLimitMin: z.number().int().min(1).max(60 * 24 * 7).nullable().optional(),
          })
          .strict(),
      ),
      async (c) => {
        const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
        if (!swarm) return c.json({ error: "not found" }, 404);
        const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
        if (refusal) return c.json(refusal.body, refusal.status);
        const body = c.req.valid("json");

        /* Asked first, off the row in hand: it is the refusal a person can act on. */
        const cannot = reopenRefusal(swarm, {
          ...(body.budgetUsd === undefined ? {} : { budgetUsd: body.budgetUsd }),
          ...(body.timeLimitMin === undefined ? {} : { timeLimitMin: body.timeLimitMin }),
        });
        if (cannot) return c.json({ error: cannot.refused, code: cannot.code }, 409);

        /* Wait for the last agent to settle, or it reports onto a changed tree. */
        if (await swarmHasActiveRun(db(c, ctx), swarm.id)) {
          return c.json(
            {
              error: "An agent from this swarm is still finishing. Wait for it to stop, then reopen.",
              code: "SWARM_BUSY",
            },
            409,
          );
        }

        if (swarm.branchReleasedAt && swarm.branchName && !(await swarmCloneWorkspace(ctx, c, swarm))) {
          const repos = await db(c, ctx)
            .select({ name: repositories.name, localPath: repositories.localPath })
            .from(repositories)
            .where(eq(repositories.projectId, swarm.projectId));
          for (const repo of repos) {
            const checkout = await branchCheckoutPath(repo.localPath, swarm.branchName);
            if (checkout) {
              return c.json({
                error: `Switch ${repo.name} to another branch before reopening this swarm. ${swarm.branchName} is checked out at ${checkout}.`,
                code: "BRANCH_IN_USE",
              }, 409);
            }
          }
        }

        const reopened = await db(c, ctx).transaction((tx) =>
          reopenSwarm(tx as unknown as Db, swarm, {
            instruction: body.instruction,
            ...(body.budgetUsd === undefined ? {} : { budgetUsd: body.budgetUsd }),
            ...(body.timeLimitMin === undefined ? {} : { timeLimitMin: body.timeLimitMin }),
            actorUserId: actor(c),
          }),
        );
        if ("refused" in reopened) return c.json({ error: reopened.refused, code: reopened.code }, 409);

        // The planner hears the instruction through the wake the tick
        // delivers.
        deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
        saySwarmChanged(ctx, c, swarm, "running");
        return c.json({ swarm: reopened.swarm, followUpTaskId: reopened.followUpTaskId, followUp: reopened.followUp }, 201);
      },
    )
    /** Artifact metadata only. The artifact routes serve the bytes. */
    /**
     * One plan source's bytes. Resolved through the swarm and the row, never
     * the storage key. Images inline; PDF and SVG download, so an upload
     * never runs as the console.
     */
    .get("/:id/plan-sources/:sourceId/content", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const sourceId = c.req.param("sourceId");
      if (!/^[0-9a-f-]{36}$/i.test(sourceId)) return c.json({ error: "not found" }, 404);
      const [source] = await db(c, ctx)
        .select()
        .from(swarmPlanSources)
        .where(and(eq(swarmPlanSources.id, sourceId), eq(swarmPlanSources.swarmId, swarm.id)))
        .limit(1);
      if (!source) return c.json({ error: "not found" }, 404);

      // Sources are immutable, so the id is the ETag.
      const etag = `"${source.id}"`;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304);

      let body: Buffer | null = null;
      let mime = source.mime;
      if (source.storageKey) {
        if (!ctx.artifacts) return c.json({ error: "this deployment has no artifact storage configured" }, 503);
        body = await ctx.artifacts.get(source.storageKey);
      } else if (source.content !== null) {
        body = Buffer.from(source.content, "utf8");
        // Nothing text-shaped is given a type a browser would render as
        // markup.
        mime = source.mime === "text/markdown" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
      }
      // The row outlived its bytes: the object was removed from the store.
      if (body === null) return c.json({ error: "not found" }, 404);

      c.header("content-type", mime);
      c.header("x-content-type-options", "nosniff");
      c.header("content-security-policy", "sandbox");
      c.header("cache-control", "private, max-age=3600");
      c.header("etag", etag);
      const mode = PLAN_SOURCE_INLINE_MIMES.has(source.mime) ? "inline" : "attachment";
      c.header("content-disposition", `${mode}; filename="${headerSafeName(source.name)}"`);
      return c.body(new Uint8Array(body));
    })
    .get("/:id/artifacts", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      const rows = await db(c, ctx)
        .select({
          id: runArtifacts.id,
          runId: runArtifacts.runId,
          swarmTaskId: runArtifacts.swarmTaskId,
          stageSlug: runArtifacts.stageSlug,
          stageName: runArtifacts.stageName,
          path: runArtifacts.path,
          kind: runArtifacts.kind,
          mime: runArtifacts.mime,
          size: runArtifacts.size,
          createdAt: runArtifacts.createdAt,
        })
        .from(runArtifacts)
        .where(eq(runArtifacts.swarmId, swarm.id))
        .orderBy(desc(runArtifacts.createdAt))
        .limit(SWARM_ARTIFACTS_SHOWN);
      return c.json(rows);
    })
    .get("/:id/messages", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const rows = await db(c, ctx)
        .select()
        .from(swarmMessages)
        .where(eq(swarmMessages.swarmId, swarm.id))
        .orderBy(asc(swarmMessages.createdAt));
      return c.json(rows);
    })
    /**
     * Sends a message to the planner, or to one node. Queued first: the row
     * is the message. A node message goes into a live worker's session here,
     * else waits for the next agent.
     */
    .post(
      "/:id/messages",
      bodyLimit({ maxSize: 12 * 1024 * 1024 }),
      zValidator("json", z.object({ text: z.string().trim().max(20_000), taskId: z.string().uuid().nullish(), attachments: messageAttachments.optional() })),
      async (c) => {
        const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
        if (!swarm) return c.json({ error: "not found" }, 404);
        const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
        if (refusal) return c.json(refusal.body, refusal.status);
        const body = c.req.valid("json");

        let workerRunId: string | null = null;
        if (body.taskId) {
          const [task] = await db(c, ctx)
            .select({ id: swarmTasks.id, assignedRunId: swarmTasks.assignedRunId })
            .from(swarmTasks)
            .where(and(eq(swarmTasks.id, body.taskId), eq(swarmTasks.swarmId, swarm.id)))
            .limit(1);
          if (!task) return c.json({ error: "not found" }, 404);
          workerRunId = task.assignedRunId;
        }
        let text = body.text;
        if (!text && !body.attachments?.length) return c.json({ error: "Enter a message or attach a file." }, 400);
        if (body.attachments?.length) {
          // The planner works in the swarm's own machine, a worker in its task's.
          const [sandbox] = await db(c, ctx)
            .select()
            .from(sandboxes)
            .where(
              and(
                eq(sandboxes.swarmId, swarm.id),
                body.taskId ? eq(sandboxes.swarmTaskId, body.taskId) : isNull(sandboxes.swarmTaskId),
                ne(sandboxes.status, "destroyed"),
              ),
            )
            .orderBy(desc(sandboxes.createdAt))
            .limit(1);
          const attached = await attachToMessage(ctx, sandbox, body.attachments, text);
          if ("error" in attached) return c.json({ error: attached.error }, attached.status);
          text = attached.text;
        }

        const message = await recordSwarmAnswer(db(c, ctx), {
          swarmId: swarm.id,
          taskId: body.taskId ?? null,
          text,
          userId: actor(c),
        });
        /* An answer may have cleared an attention pause, which only a tick rolls up. */
        deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
        const liveWorker = workerRunId ? ctx.liveInputs.get(workerRunId) : undefined;
        if (liveWorker && workerRunId && (await liveWorker.deliver(text))) {
          const sentAt = new Date();
          await db(c, ctx)
            .update(swarmMessages)
            .set({ status: "sent", runId: workerRunId, sentAt })
            .where(eq(swarmMessages.id, message.id));
          return c.json({ ...message, status: "sent", runId: workerRunId, sentAt, live: true, delivery: liveWorker.delivery }, 201);
        }
        /*
         * The worker may be live on another server: commit the row, tell that
         * server to claim it (run-ownership.ts), and watch about a second for
         * "sent".
         */
        if (workerRunId) {
          const runId = workerRunId;
          respondAfterCommit(c, async () => {
            const sent = await nudgeAndAwaitSent(ctx, runId, async () => {
              const [row] = await ctx.db
                .select({ status: swarmMessages.status, sentAt: swarmMessages.sentAt })
                .from(swarmMessages)
                .where(eq(swarmMessages.id, message.id))
                .limit(1);
              return row?.status === "sent";
            });
            if (!sent) return null;
            const delivery = (await liveDeliveryOf(ctx, runId)) ?? "queue";
            return c.json({ ...message, status: "sent", runId, sentAt: new Date(), live: true, delivery }, 201);
          });
        }
        return c.json({ ...message, live: false }, 201);
      },
    )
    /** Adds a task by hand, assigned. The planner is told and can cancel it. */
    .post(
      "/:id/tasks",
      zValidator(
        "json",
        z
          .object({
            parentId: z.string().uuid().nullish(),
            title: z.string().trim().min(1).max(200),
            description: z.string().max(20_000).optional(),
            weight: z.number().int().min(1).max(5).optional(),
          })
          .strict(),
      ),
      async (c) => {
        const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
        if (!swarm) return c.json({ error: "not found" }, 404);
        const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
        if (refusal) return c.json(refusal.body, refusal.status);
        const body = c.req.valid("json");

        if (swarm.status === "cancelled") {
          return c.json(
            { error: "This swarm is stopped, so nothing more is added to its plan.", code: "SWARM_STOPPED" },
            409,
          );
        }
        if (swarm.status === "done" || swarm.status === "failed") {
          return c.json(
            {
              error: "This swarm has finished. Reopen it with the follow up before adding more work.",
              code: "SWARM_FINISHED",
            },
            409,
          );
        }

        /* Scoped to this swarm, so a foreign node reads as not there. */
        let parent: typeof swarmTasks.$inferSelect | null = null;
        if (body.parentId) {
          const [row] = await db(c, ctx)
            .select()
            .from(swarmTasks)
            .where(and(eq(swarmTasks.id, body.parentId), eq(swarmTasks.swarmId, swarm.id)))
            .limit(1);
          if (!row) return c.json({ error: "not found" }, 404);
          parent = row;
        }

        const created = await addLeaf(db(c, ctx), {
          swarmId: swarm.id,
          parent,
          title: body.title,
          ...(body.description === undefined ? {} : { description: body.description }),
          ...(body.weight === undefined ? {} : { weight: body.weight }),
          actorUserId: actor(c),
        });
        if ("refused" in created) return c.json({ error: created.refused, code: "CANNOT_ADD" }, 409);

        /* The planner is told as a notice, quoting the person's words. */
        await db(c, ctx).insert(swarmMessages).values({
          swarmId: swarm.id,
          source: "system",
          text: addedTaskNotice({
            taskId: created.id,
            title: created.title,
            description: created.description,
            parentId: created.parentId,
            quote: quoteUntrusted,
          }),
        });

        deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
        saySwarmChanged(ctx, c, swarm);
        return c.json(created, 201);
      },
    )
    /** One node, for the drawer. Its own route: commits cost a git grep per node. */
    .get("/:id/tasks/:taskId", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      // Scoped to this swarm, so a task id from another team's swarm reads as
      // not there.
      const [task] = await db(c, ctx)
        .select()
        .from(swarmTasks)
        .where(and(eq(swarmTasks.id, c.req.param("taskId")), eq(swarmTasks.swarmId, swarm.id)))
        .limit(1);
      if (!task) return c.json({ error: "not found" }, 404);

      /** The node's events, resolver runs included. Newest last, capped. */
      const events = await db(c, ctx)
        .select()
        .from(swarmTaskEvents)
        .where(eq(swarmTaskEvents.taskId, task.id))
        .orderBy(desc(swarmTaskEvents.at))
        .limit(TASK_EVENTS_SHOWN);
      events.reverse();

      const runs = await db(c, ctx)
        .select({
          id: agentRuns.id,
          status: agentRuns.status,
          queuedAt: agentRuns.queuedAt,
          startedAt: agentRuns.startedAt,
          endedAt: agentRuns.endedAt,
          error: agentRuns.error,
          sandboxProvider: agentRuns.sandboxProvider,
          // Columns qualified by hand: drizzle leaves a single-table select
          // unqualified, and a bare "id" here is the event's.
          quietMs: sql<number | null>`case when ${agentRuns.status} in ('starting', 'running') then
            (extract(epoch from now() - coalesce(
              (select max(e.ts) from run_events e where e.run_id = "agent_runs"."id"),
              ${agentRuns.startedAt}, ${agentRuns.queuedAt})) * 1000)::float8
            end`,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmTaskId, task.id), eq(agentRuns.role, "worker")))
        .orderBy(desc(agentRuns.queuedAt), desc(agentRuns.id));

      const commits = await taskCommits(ctx, c, swarm, task);
      const retryable = await landingRetryableTasks(ctx, c, swarm, [task]);
      return c.json({
        task: { ...task, canRetryLanding: retryable.has(task.id) },
        events,
        runs: await runsForCaller(ctx, c, runs),
        commits,
      });
    })
    /**
     * Marks a leaf done by hand and stops its runs. A plan node cannot be
     * closed directly.
     */
    .post("/:id/tasks/:taskId/done", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarmCompute(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      // Scoped to this swarm, so a task id from another team's swarm reads as
      // not there.
      const [task] = await db(c, ctx)
        .select()
        .from(swarmTasks)
        .where(and(eq(swarmTasks.id, c.req.param("taskId")), eq(swarmTasks.swarmId, swarm.id)))
        .limit(1);
      if (!task) return c.json({ error: "not found" }, 404);

      if (task.nodeType !== "leaf") {
        return c.json(
          { error: "A plan node is finished by its own tasks finishing.", code: "NOT_A_LEAF" },
          409,
        );
      }
      if (swarm.status === "cancelled") {
        return c.json(
          { error: "This swarm is stopped, so its tasks are not moving.", code: "SWARM_STOPPED" },
          409,
        );
      }
      // Already done is not an error: a second click gets the finished row.
      if (task.status === "done") return c.json(task);

      const now = new Date();
      /* The branch leaves the merge queue. A landing in flight is waited for. */
      if ((await withdrawTaskLandings(db(c, ctx), task.id, now)) === "landing") {
        return c.json({ error: LANDING_IN_FLIGHT, code: "LANDING_IN_FLIGHT" }, 409);
      }
      const [done] = await db(c, ctx)
        .update(swarmTasks)
        .set({
          status: "done",
          // An attention flag left behind would keep a finished node lit.
          attention: null,
          assignedRunId: null,
          // A leftover merge queue failure would keep a retry on offer.
          flags: { ...task.flags, landingError: undefined, landingErrorCode: undefined },
          endedAt: now,
          updatedAt: now,
        })
        .where(eq(swarmTasks.id, task.id))
        .returning();

      /* Then the agents, through markCancelled, for the reasons /cancel states. */
      const active = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmTaskId, task.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
      for (const run of active) {
        requestRunAbort(ctx, run.id);
        await markCancelled(ctx, run.id);
      }

      // The rollup is the reconciler's: one place decides what a finished
      // leaf means above it.
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      saySwarmChanged(ctx, c, swarm);
      return c.json(done);
    })
    /**
     * The node controls. Each resolves the swarm first, and changes the tree
     * through the functions the planner's tools use.
     */
    .post("/:id/tasks/:taskId/retry", async (c) => {
      const found = await accessibleTask(ctx, c, { compute: true });
      if ("refusal" in found) return found.refusal;
      const { swarm, task } = found;
      const body = await c.req.json().catch(() => ({}));
      const parsed = z
        .object({ reason: z.string().trim().min(1).max(4000).optional(), fresh: z.boolean().optional() })
        .safeParse(body);
      if (!parsed.success) return c.json({ error: "Invalid retry request" }, 400);
      const fresh = parsed.data.fresh === true;
      const finished = swarm.status === "failed" ? null : finishedTaskMutationRefusal(c, swarm);
      if (finished) return finished;

      /* Decided before anything is touched: a refused retry must stop nothing. */
      const refusedFor = retryRefusal(task, { fresh });
      if (refusedFor) return c.json({ error: refusedFor, code: "NOT_A_LEAF" }, 409);
      /*
       * Every retry withdraws the branch from the merge queue, or the old
       * attempt's row lands under the new worker.
       */
      if ((await withdrawTaskLandings(db(c, ctx), task.id, new Date())) === "landing") {
        return c.json({ error: LANDING_IN_FLIGHT, code: "LANDING_IN_FLIGHT" }, 409);
      }

      /* Stop the agent first, or two agents commit to one branch. */
      /*
       * Cut from the swarm's branch, read back from GitHub if its machine is
       * gone, else from the base branch.
       */
      await stopRunsOnTask(ctx, c, task.id);
      const retried = await retryLeaf(db(c, ctx), {
        task,
        actorUserId: actor(c),
        ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        ...(fresh ? { fresh: true } : {}),
      });
      if ("refused" in retried) return c.json({ error: retried.refused, code: "NOT_A_LEAF" }, 409);
      if (await reactivateSwarmForRetry(db(c, ctx), swarm.id)) {
        saySwarmChanged(ctx, c, swarm, "running");
      }
      // Starting over takes the old machine down in a job: a slow provider
      // would time the request out with the agent already stopped.
      if (fresh) deferAfterCommit(c, () => enqueueTaskStartOver(ctx, task.id));
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      return c.json(retried);
    })
    .post("/:id/tasks/:taskId/landing/retry", async (c) => {
      const found = await accessibleTask(ctx, c, { compute: true });
      if ("refusal" in found) return found.refusal;
      const { swarm, task } = found;
      const [landing] = await db(c, ctx).select().from(swarmLandings)
        .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.taskId, task.id), eq(swarmLandings.status, "failed")))
        .orderBy(desc(swarmLandings.createdAt)).limit(1);
      const [agentOnTask] = await db(c, ctx).select({ id: agentRuns.id }).from(agentRuns)
        .where(and(eq(agentRuns.swarmTaskId, task.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .limit(1);
      // The same predicate the detail routes answer `canRetryLanding` with.
      const refused = landingRetryRefusal({ swarm, task, failedLanding: !!landing, agentOnTask: !!agentOnTask });
      if (refused || !landing) {
        return c.json({ error: refused ?? "This task has no failed merge queue entry to retry.", code: "CANNOT_RETRY_LANDING" }, 409);
      }

      const now = new Date();
      const retried = await db(c, ctx).transaction(async (tx) => {
        /*
         * Tries, resolver and backoff are cleared: a leftover resolver id
         * fails the next conflict at once. The row keeps its place.
         */
        const [row] = await tx.update(swarmLandings)
          .set(requeuedLanding(landing.branchName ?? task.branchName, landing.position, now))
          .where(and(eq(swarmLandings.id, landing.id), eq(swarmLandings.status, "failed")))
          .returning({ id: swarmLandings.id });
        if (!row) return false;
        await tx.update(swarmTasks)
          .set({
            status: "landed", attention: null, updatedAt: now,
            flags: { ...task.flags, landingError: undefined, landingErrorCode: undefined, plannerToldAt: now.toISOString(), plannerToldBy: undefined, plannerRetells: undefined },
          })
          .where(and(eq(swarmTasks.id, task.id), eq(swarmTasks.status, task.status)));
        await reactivateSwarmForRetry(tx as unknown as Db, swarm.id);
        await tx.insert(swarmTaskEvents).values({
          taskId: task.id, kind: "status_changed", fromStatus: task.status, toStatus: "landed",
          detail: { mergeQueueRetry: landing.id },
        });
        return true;
      });
      if (!retried) return c.json({ error: "This merge queue entry is already being retried." }, 409);
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      saySwarmChanged(ctx, c, swarm, "running");
      return c.json({ landingId: landing.id, status: "queued" });
    })
    /** Cancels a node and its subtree, and stops its agent. */
    .post("/:id/tasks/:taskId/cancel", async (c) => {
      const found = await accessibleTask(ctx, c);
      if ("refusal" in found) return found.refusal;
      const { swarm, task } = found;
      // A failed swarm is unstuck by hand, so its tasks can be cancelled.
      // Done and stopped swarms go through reopen.
      const finished = swarm.status === "failed" ? null : finishedTaskMutationRefusal(c, swarm);
      if (finished) return finished;

      /*
       * Asked first over the whole subtree, so a landing in flight refuses
       * before anything is cancelled.
       */
      const subtree = [task.id, ...(await descendantIds(db(c, ctx), task.id))];
      if ((await withdrawTaskLandings(db(c, ctx), subtree, new Date())) === "landing") {
        return c.json({ error: LANDING_IN_FLIGHT, code: "LANDING_IN_FLIGHT" }, 409);
      }

      const cancelled = await cancelTaskTree(db(c, ctx), { task, actorUserId: actor(c) });
      for (const id of cancelled) await stopRunsOnTask(ctx, c, id);
      deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
      return c.json({ cancelled });
    })
    /** Splits a leaf into smaller tasks. */
    .post(
      "/:id/tasks/:taskId/split",
      zValidator(
        "json",
        z.object({
          children: z
            .array(
              z.object({
                title: z.string().trim().min(1).max(200),
                description: z.string().max(20_000).optional(),
                weight: z.number().int().min(1).max(5).optional(),
              }),
            )
            .min(1)
            .max(20),
        }),
      ),
      async (c) => {
        const found = await accessibleTask(ctx, c, { compute: true });
        if ("refusal" in found) return found.refusal;
        const { swarm, task } = found;
        // Allowed on a failed swarm, as cancel is.
        const finished = swarm.status === "failed" ? null : finishedTaskMutationRefusal(c, swarm);
        if (finished) return finished;

        const created = await splitLeaf(db(c, ctx), {
          task,
          children: c.req.valid("json").children,
          actorUserId: actor(c),
        });
        if ("refused" in created) return c.json({ error: created.refused, code: "CANNOT_SPLIT" }, 409);
        deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
        return c.json({ created }, 201);
      },
    )
    /**
     * Puts another agent on one leaf (null restores the swarm's worker). It
     * must be one this caller can reach.
     */
    .post(
      "/:id/tasks/:taskId/reassign",
      zValidator("json", z.object({ agentProfileId: z.string().uuid().nullable() })),
      async (c) => {
        const found = await accessibleTask(ctx, c, { compute: true });
        if ("refusal" in found) return found.refusal;
        const { swarm, task } = found;
        const { agentProfileId } = c.req.valid("json");

        if (agentProfileId) {
          const [profile] = await db(c, ctx)
            .select({ id: agentProfiles.id })
            .from(agentProfiles)
            .where(eq(agentProfiles.id, agentProfileId))
            .limit(1);
          if (!profile) return c.json({ error: "not found" }, 404);
        }

        const reassigned = await reassignLeaf(db(c, ctx), { task, agentProfileId, actorUserId: actor(c) });
        if ("refused" in reassigned) return c.json({ error: reassigned.refused, code: "NOT_A_LEAF" }, 409);
        // No tick: reassigning does not start anything.
        return c.json(reassigned);
      },
    )
    /** Edits what a task says. Never its status or cost. */
    .patch(
      "/:id/tasks/:taskId",
      zValidator(
        "json",
        z
          .object({
            title: z.string().trim().min(1).max(200).optional(),
            description: z.string().max(20_000).optional(),
            weight: z.number().int().min(1).max(5).optional(),
          })
          .strict()
          .refine((value) => Object.keys(value).length > 0, { message: "nothing to change" }),
      ),
      async (c) => {
        const found = await accessibleTask(ctx, c);
        if ("refusal" in found) return found.refusal;
        const { swarm, task } = found;
        const body = c.req.valid("json");

        const [updated] = await db(c, ctx)
          .update(swarmTasks)
          .set({ ...body, updatedAt: new Date() })
          .where(eq(swarmTasks.id, task.id))
          .returning();
        await db(c, ctx).insert(swarmTaskEvents).values({
          taskId: task.id,
          kind: "note",
          actorUserId: actor(c),
          detail: { edited: Object.keys(body) },
        });
        // The tick only redraws the board. Nothing here starts work.
        deferAfterCommit(c, () => enqueueSwarmTick(ctx, swarm.id));
        return c.json(updated);
      },
    )
    /**
     * Deletes a swarm and its machines. Refused while an agent works.
     * Machines go first: sandboxes.swarm_id is "set null", so deleting the
     * swarm first would orphan them.
     */
    .delete("/:id", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);

      const [active] = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.swarmId, swarm.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
        .limit(1);
      if (active) {
        return c.json({ error: "Agents are working in this swarm. Stop it or wait for them to finish, then delete." }, 409);
      }

      /* Destroyed rows included, or a pointerless row stays. */
      const owned = await db(c, ctx).select().from(sandboxes).where(eq(sandboxes.swarmId, swarm.id));
      for (const sandbox of owned.filter((row) => row.status !== "destroyed")) {
        try {
          const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
          const handle: SandboxHandle = {
            externalId: sandbox.externalId,
            provider: driver.provider,
            workdir: sandbox.workdir,
            // A hibernated Modal machine is its image, which would outlive
            // the swarm and keep billing.
            ...(sandbox.imageRef ? { imageRef: sandbox.imageRef } : {}),
          };
          await driver.destroy(handle);
        } catch (err) {
          return c.json(
            {
              error: `the sandbox could not be destroyed (${err instanceof Error ? err.message : String(err)}). The swarm was not deleted; try again`,
            },
            502,
          );
        }
      }

      /* Storage keys are read before the rows go; objects go after the commit. */
      const planKeys = await planSourceStorageKeys(db(c, ctx), swarm.id);
      await db(c, ctx).delete(swarms).where(eq(swarms.id, swarm.id));
      if (planKeys.length > 0 && ctx.artifacts) {
        const store = ctx.artifacts;
        deferAfterCommit(c, async () => {
          await store.remove(planKeys);
        });
      }
      /*
       * By id: the swarm delete already nulled their swarm_id. Not a cascade,
       * so a row deleted outside Bento still means a machine running.
       */
      if (owned.length > 0) {
        await db(c, ctx).delete(sandboxes).where(
          inArray(
            sandboxes.id,
            owned.map((row) => row.id),
          ),
        );
      }
      return c.json({ ok: true });
    })
    /**
     * The live view of one swarm. Two queries at setup, then only the bus.
     * Never add a polling loop. Outside the tenant transaction, so it holds
     * no pooled connection.
     */
    .get("/:id/events", async (c) => {
      const swarm = await getAccessibleSwarm(ctx, c, c.req.param("id"));
      if (!swarm) return c.json({ error: "not found" }, 404);
      const refusal = await requireSwarms(ctx, c, swarm.organizationId);
      if (refusal) return c.json(refusal.body, refusal.status);
      const swarmId = swarm.id;
      const projectId = swarm.projectId;

      return streamSSE(c, async (stream) => {
        let open = true;
        const queue: BoardEvent[] = [];
        let wake: (() => void) | null = null;
        const nudge = () => {
          wake?.();
          wake = null;
        };

        /** The project's channel carries both boards, so filter for this swarm. */
        const unsubscribe = ctx.bus.onBoardEvent(projectId, (event) => {
          if (!("swarmId" in event) || event.swarmId !== swarmId) return;
          queue.push(event);
          nudge();
        });
        stream.onAbort(() => {
          open = false;
          nudge();
        });

        try {
          while (open) {
            while (queue.length > 0) {
              await stream.writeSSE({ event: "swarm_event", data: JSON.stringify(queue.shift()) });
            }
            if (!open) break;
            await new Promise<void>((resolve) => {
              wake = resolve;
              setTimeout(() => {
                if (wake === resolve) {
                  wake = null;
                  resolve();
                }
              }, 25_000);
            });
            if (open && queue.length === 0) await stream.writeSSE({ event: "keepalive", data: "" });
          }
        } finally {
          unsubscribe();
        }
      });
    });
}

/**
 * Resolves the swarm, then the task scoped to it, so a task id from another
 * team's swarm reads as not there.
 */
async function accessibleTask(
  ctx: AppContext,
  c: Context,
  { compute = false }: { compute?: boolean } = {},
): Promise<
  | { swarm: typeof swarms.$inferSelect; task: typeof swarmTasks.$inferSelect }
  | { refusal: Response }
> {
  const swarmId = c.req.param("id") ?? "";
  const taskId = c.req.param("taskId") ?? "";
  const swarm = await getAccessibleSwarm(ctx, c, swarmId);
  if (!swarm) return { refusal: c.json({ error: "not found" }, 404) };
  const gate = compute
    ? await requireSwarmCompute(ctx, c, swarm.organizationId)
    : await requireSwarms(ctx, c, swarm.organizationId);
  if (gate) return { refusal: c.json(gate.body, gate.status) };

  const [task] = await db(c, ctx)
    .select()
    .from(swarmTasks)
    .where(and(eq(swarmTasks.id, taskId), eq(swarmTasks.swarmId, swarm.id)))
    .limit(1);
  if (!task) return { refusal: c.json({ error: "not found" }, 404) };
  return { swarm, task };
}

/**
 * On an ended swarm these go through reopen, except a failed one. Mirrored by
 * the console's `taskActionRefusal`: change both.
 */
function finishedTaskMutationRefusal(
  c: Context,
  swarm: Pick<typeof swarms.$inferSelect, "status">,
): Response | null {
  if (swarm.status !== "done" && swarm.status !== "failed" && swarm.status !== "cancelled") return null;
  return c.json(
    {
      error: "This swarm has finished. Reopen it before changing which work is active.",
      code: "SWARM_FINISHED",
    },
    409,
  );
}

/** Tasks whose failed landing can be retried now, by `landingRetryRefusal`. */
async function landingRetryableTasks(
  ctx: AppContext,
  c: Context,
  swarm: typeof swarms.$inferSelect,
  tasks: (typeof swarmTasks.$inferSelect)[],
): Promise<Set<string>> {
  const leaves = tasks.filter((task) => task.nodeType === "leaf").map((task) => task.id);
  if (leaves.length === 0) return new Set();
  const failed = await db(c, ctx)
    .selectDistinct({ taskId: swarmLandings.taskId })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "failed"), inArray(swarmLandings.taskId, leaves)));
  if (failed.length === 0) return new Set();
  const failedIds = new Set(failed.map((row) => row.taskId));
  const busy = await db(c, ctx)
    .selectDistinct({ taskId: agentRuns.swarmTaskId })
    .from(agentRuns)
    .where(and(inArray(agentRuns.swarmTaskId, [...failedIds]), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
  const busyIds = new Set(busy.map((row) => row.taskId));
  return new Set(
    tasks
      .filter((task) => landingRetryRefusal({
        swarm,
        task,
        failedLanding: failedIds.has(task.id),
        agentOnTask: busyIds.has(task.id),
      }) === null)
      .map((task) => task.id),
  );
}

/** Stops the agents on one node, through markCancelled (see /cancel). */
async function stopRunsOnTask(ctx: AppContext, c: Context, taskId: string): Promise<void> {
  const active = await db(c, ctx)
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmTaskId, taskId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
  for (const run of active) {
    requestRunAbort(ctx, run.id);
    await markCancelled(ctx, run.id);
  }
}

/**
 * A node's commits, found by the `Bento-Task` trailer, which survives a
 * landing's rebase. The swarm's branch is asked first, then the node's own.
 * An unreadable repository answers with none.
 */
async function taskCommits(
  ctx: AppContext,
  c: Parameters<typeof actor>[0],
  swarm: typeof swarms.$inferSelect,
  task: typeof swarmTasks.$inferSelect,
): Promise<{ repository: string; sha: string; subject: string; at: string }[]> {
  const repoRows = await db(c, ctx)
    .select({ name: repositories.name, localPath: repositories.localPath })
    .from(repositories)
    .where(eq(repositories.projectId, swarm.projectId))
    .orderBy(asc(repositories.position));

  const swarmBranch = swarm.branchName ?? swarmBranchName(swarm.slug);
  const own = task.branchName ?? workerBranchName(swarmBranch, task.id);
  const found: { repository: string; sha: string; subject: string; at: string }[] = [];
  for (const repo of repoRows) {
    const landed = await commitsForTask(repo.localPath, swarmBranch, task.id);
    const onBranch = landed.length > 0 ? landed : await commitsForTask(repo.localPath, own, task.id);
    found.push(...onBranch.map((commit) => ({ repository: repo.name, ...commit })));
  }
  return found;
}

/** A slug for branch names and URLs. Unique per project, by numeric suffix. */
async function uniqueSlug(
  ctx: AppContext,
  c: Parameters<typeof actor>[0],
  projectId: string,
  title: string,
): Promise<string> {
  const base =
    title
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 40) || "swarm";
  const taken = new Set(
    (
      await db(c, ctx)
        .select({ slug: swarms.slug })
        .from(swarms)
        .where(eq(swarms.projectId, projectId))
    ).map((row) => row.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  // Past the numeric suffixes, fall back to a random one.
  return `${base}-${Math.random().toString(36).slice(2, 8)}`;
}
