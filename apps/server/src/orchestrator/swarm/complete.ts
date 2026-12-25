import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  repositories,
  runArtifacts,
  sandboxes,
  swarmLandings,
  swarmPullRequests,
  swarmTasks,
  swarms,
} from "@bento/db";
import { parseRepoUrl, type GitHubPublisher } from "@bento/github";
import type { SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../../context.js";
import { githubConnectionFor } from "../../github.js";
import { SWARM_DESIGN_PATH } from "./design-document.js";
import { hostBranchSource, publishSwarmBranches, type PublishableRepository, type PublishedPullRequest } from "../publish.js";
import { swarmBranchName, swarmWorkspaceKey } from "./sandbox.js";
import { workerBranchName } from "./branches.js";
import { pushSwarmBranch } from "./remote-branches.js";
import { driverForSandbox } from "../sandbox-driver.js";
import { SandboxGone, requireSandbox } from "../sandbox-gone.js";
import { viewsAsMarkdown } from "../../views/check.js";

/**
 * Publishing a swarm: push its branch and open a pull request in every
 * repository it committed in, through publish.ts like a card. The body uses
 * the planner's design note rather than a new agent turn.
 */

export interface SwarmPublishResult {
  published: PublishedPullRequest[];
  failures: { name: string; reason: string }[];
  skipped: string | null;
  /**
   * The machine was lost after a task landed and before that landing reached
   * GitHub, so the pull request is missing it.
   */
  behind?: boolean;
}

/**
 * "combined" is one pull request of the swarm's branch; "stacked" is one per
 * landed task, each against the task before it.
 */
export type SwarmPublishMode = "combined" | "stacked";

/** Pushes a swarm's branch and opens its pull requests. Safe to run twice. */
export async function publishFinishedSwarm(
  ctx: AppContext,
  swarmId: string,
  mode: SwarmPublishMode = "combined",
): Promise<SwarmPublishResult | null> {
  const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, swarmId)).limit(1);
  if (!swarm) return null;
  /** Publishing is allowed as soon as anything has landed. */
  const [landed] = await ctx.db
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "landed")))
    .limit(1);
  if (!landed) {
    return { published: [], failures: [], skipped: "nothing has been committed to the swarm's branch yet" };
  }

  const publisher = await githubConnectionFor(ctx);
  if (!publisher) {
    return {
      published: [],
      failures: [],
      skipped:
        "no GitHub connection is configured, so the swarm's branch was not pushed. It is in the repository, and publishing again after connecting GitHub opens the pull requests.",
    };
  }
  return mode === "stacked"
    ? publishStackedPullRequests(ctx, swarm, publisher)
    : publishSwarmCompletion(ctx, swarm, publisher);
}

type StackFlags = {
  landedHeads?: Record<string, string>;
  pushedHeads?: Record<string, string>;
  pullRequests?: Record<string, { number: number; url: string }>;
};

/**
 * One pull request per landed task, each against the one before it. A landed
 * branch not yet on GitHub is pushed first. Safe to run twice.
 */
export async function publishStackedPullRequests(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  publisher: GitHubPublisher,
  options: { remoteUrl?: (owner: string, repo: string) => string } = {},
): Promise<SwarmPublishResult> {
  const repoRows = await ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, swarm.projectId))
    .orderBy(asc(repositories.position));
  const order = await ctx.db
    .select({ taskId: swarmLandings.taskId })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "landed")))
    .orderBy(asc(swarmLandings.endedAt));
  const landedTasks = [];
  for (const { taskId } of order) {
    const [task] = await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, taskId)).limit(1);
    if (task && Object.keys((task.flags as StackFlags).landedHeads ?? {}).length > 0) landedTasks.push(task);
  }
  if (landedTasks.length === 0) {
    return { published: [], failures: [], skipped: "no task was merged with changes, so there is nothing to stack" };
  }

  const swarmBranch = swarm.branchName ?? swarmBranchName(swarm.slug);
  const published: PublishedPullRequest[] = [];
  const failures: { name: string; reason: string }[] = [];

  for (const task of landedTasks) {
    const flags = task.flags as StackFlags;
    const missing = repoRows.some(
      (repo) => repo.repoUrl && flags.landedHeads?.[repo.name] && !flags.pushedHeads?.[repo.repoUrl],
    );
    if (missing) await pushSwarmBranch(ctx, swarm.id, task.id, { publisher, ...options });
  }

  for (const repo of repoRows) {
    const parsed = repo.repoUrl ? parseRepoUrl(repo.repoUrl) : null;
    if (!repo.repoUrl || !parsed) continue;
    const inThisRepo = [];
    for (const original of landedTasks) {
      const [task] = await ctx.db.select().from(swarmTasks).where(eq(swarmTasks.id, original.id)).limit(1);
      if (task && (task.flags as StackFlags).landedHeads?.[repo.name]) inThisRepo.push(task);
    }
    let base = repo.defaultBranch;
    for (const [index, task] of inThisRepo.entries()) {
      const head = task.branchName ?? workerBranchName(swarmBranch, task.id);
      try {
        const pr = await publisher.ensurePullRequest({
          owner: parsed.owner,
          repo: parsed.repo,
          head,
          base,
          title: task.title,
          body: viewsAsMarkdown(stackedPullRequestBody({ swarm, task, index, total: inThisRepo.length, base })),
        });
        await ctx.db
          .update(swarmTasks)
          .set({
            flags: sql`jsonb_set(coalesce(${swarmTasks.flags}, '{}'::jsonb), '{pullRequests}', coalesce(${swarmTasks.flags}->'pullRequests', '{}'::jsonb) || ${JSON.stringify({ [repo.repoUrl]: { number: pr.prNumber, url: pr.url } })}::jsonb)`,
          })
          .where(eq(swarmTasks.id, task.id));
        published.push({ name: repo.name, repoUrl: repo.repoUrl, prNumber: pr.prNumber, url: pr.url });
      } catch (err) {
        // The rest of the stack sits on this one, so it stops here.
        failures.push({ name: `${repo.name} (${task.title})`, reason: err instanceof Error ? err.message : String(err) });
        break;
      }
      base = head;
    }
  }
  for (const failure of failures) console.error(`swarm ${swarm.id}: could not open a stacked pull request for ${failure.name}: ${failure.reason}`);
  if (published.length > 0) {
    ctx.bus.emitBoardEvent({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id });
  }
  return { published, failures, skipped: null };
}

function stackedPullRequestBody(input: {
  swarm: typeof swarms.$inferSelect;
  task: typeof swarmTasks.$inferSelect;
  index: number;
  total: number;
  base: string;
}): string {
  const lines = [
    `Part ${input.index + 1} of ${input.total} of the swarm "${input.swarm.title}".`,
    "",
    input.index === 0
      ? `This is the bottom of the stack. Merge it first, then the next part.`
      : `Stacked on \`${input.base}\`: this shows only this task's changes. Merge the parts below it first.`,
  ];
  if (input.task.description.trim()) lines.push("", "## Task", "", input.task.description.trim());
  if (input.task.report?.trim()) lines.push("", "## What the agent reported", "", input.task.report.trim());
  return lines.join("\n");
}

/**
 * The publish with the GitHub connection already resolved, so tests can drive
 * it with their own publisher.
 */
export async function publishSwarmCompletion(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  publisher: GitHubPublisher,
  options: { remoteUrl?: (owner: string, repo: string) => string } = {},
): Promise<SwarmPublishResult> {
  const repoRows = await ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, swarm.projectId))
    .orderBy(asc(repositories.position));
  if (repoRows.length === 0) {
    return { published: [], failures: [], skipped: "this project spans no repositories" };
  }

  const branch = swarm.branchName ?? swarmBranchName(swarm.slug);
  const located = await swarmSandbox(ctx, swarm);
  const handle = located?.handle ?? null;
  const publishDriver = located?.driver ?? null;
  const workspace = swarmWorkspaceKey(swarm.id);
  const body = await combinedPullRequestBody(ctx, swarm);
  // Unfinished work opens as a draft.
  const draft = swarm.status !== "done";

  /* The machine is gone, so the pull request opens on the branch GitHub already holds. */
  if (!located && ctx.drivers.default.workspace === "clone") {
    const result = await publishPushedSwarmBranch(ctx, swarm, publisher, repoRows, branch, body, draft);
    await refreshSwarmPullRequests(ctx, swarm.id, publisher);
    return result;
  }
  const publishables: PublishableRepository[] = repoRows.map((row) => {
    const githubRepoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
    return {
      id: row.id,
      name: row.name,
      repoUrl: row.repoUrl,
      githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
      defaultBranch: row.defaultBranch,
      /**
       * On a host driver the swarm's worktree is the branch; on a clone
       * driver the bundle comes out of the swarm's sandbox.
       */
      ...(handle && publishDriver?.exportRepository
        ? { exportBundle: () => publishDriver.exportRepository!(handle, row.name, row.defaultBranch) }
        : hostBranchSource(ctx.worktrees.worktreePath(workspace, row.name), row, branch)),
    };
  });

  const result = await publishSwarmBranches(
    ctx.db,
    publisher,
    { swarmId: swarm.id, title: swarm.title, body, branch, repositories: publishables, draft },
    options,
  );
  // An existing pull request keeps its old text without this.
  await refreshSwarmPullRequests(ctx, swarm.id, publisher);

  for (const failure of result.failures) {
    // Returned, not thrown: one failed repository does not undo the others.
    console.error(`swarm ${swarm.id}: could not publish ${failure.name}: ${failure.reason}`);
  }
  if (result.published.length > 0) {
    ctx.bus.emitBoardEvent({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id });
  }
  return { ...result, skipped: null };
}

/** The machine holding this swarm's checkouts, woken if hibernated, or null. */
async function swarmSandbox(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
): Promise<{ handle: SandboxHandle; driver: SandboxDriver } | null> {
  if (!swarm.sandboxId) return null;
  const [row] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1);
  if (!row || row.status === "destroyed") return null;
  const driver = driverForSandbox(ctx.drivers, row, ctx);
  if (driver.workspace === "clone") {
    try {
      await requireSandbox(row);
    } catch (err) {
      if (err instanceof SandboxGone) return null;
      throw err;
    }
  }
  return {
    handle: { externalId: row.externalId, provider: row.provider, workdir: row.workdir },
    driver,
  };
}

async function publishPushedSwarmBranch(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  publisher: GitHubPublisher,
  repoRows: (typeof repositories.$inferSelect)[],
  branch: string,
  body: string,
  draft: boolean,
): Promise<SwarmPublishResult> {
  const published: PublishedPullRequest[] = [];
  const failures: { name: string; reason: string }[] = [];
  const [last] = await ctx.db
    .select({ endedAt: swarmLandings.endedAt })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "landed")))
    .orderBy(desc(swarmLandings.endedAt))
    .limit(1);
  const behind = Boolean(last?.endedAt && (!swarm.branchPushedAt || swarm.branchPushedAt < last.endedAt));
  if (behind) {
    ctx.analytics?.captureException(
      new Error(`swarm ${swarm.id}: its machine is gone and GitHub's copy of its branch predates its last landing`),
      null,
      swarm.organizationId,
      { swarm_id: swarm.id, source: "swarm_branch_behind" },
    );
  }
  for (const repo of repoRows) {
    const headSha = repo.repoUrl ? swarm.pushedHeads?.[repo.repoUrl] : undefined;
    const parsed = repo.repoUrl ? parseRepoUrl(repo.repoUrl) : null;
    if (!repo.repoUrl || !headSha || !parsed) continue;
    try {
      const pr = await publisher.ensurePullRequest({
        owner: parsed.owner,
        repo: parsed.repo,
        head: branch,
        base: repo.defaultBranch,
        title: swarm.title,
        body: viewsAsMarkdown(body),
        draft,
      });
      await ctx.db
        .insert(swarmPullRequests)
        .values({ swarmId: swarm.id, repositoryId: repo.id, repoUrl: repo.repoUrl, number: pr.prNumber, url: pr.url, headSha })
        .onConflictDoUpdate({
          target: [swarmPullRequests.swarmId, swarmPullRequests.repoUrl],
          set: { number: pr.prNumber, url: pr.url, headSha, updatedAt: new Date() },
        });
      published.push({ name: repo.name, repoUrl: repo.repoUrl, prNumber: pr.prNumber, url: pr.url });
    } catch (err) {
      failures.push({ name: repo.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const failure of failures) console.error(`swarm ${swarm.id}: could not publish ${failure.name}: ${failure.reason}`);
  if (published.length > 0) {
    ctx.bus.emitBoardEvent({ type: "swarm_updated", projectId: swarm.projectId, swarmId: swarm.id });
  }
  const skipped = published.length === 0 && failures.length === 0
    ? "the swarm's sandbox is gone and its branch was never pushed to GitHub"
    : null;
  return { published, failures, skipped, behind };
}

async function combinedPullRequestBody(ctx: AppContext, swarm: typeof swarms.$inferSelect): Promise<string> {
  const tasks = await ctx.db
    .select()
    .from(swarmTasks)
    .where(eq(swarmTasks.swarmId, swarm.id))
    .orderBy(asc(swarmTasks.position), asc(swarmTasks.createdAt));
  const landedIds = await ctx.db
    .select({ taskId: swarmLandings.taskId })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarm.id), eq(swarmLandings.status, "landed")));
  const [design] = await ctx.db
    .select({ content: runArtifacts.content })
    .from(runArtifacts)
    .where(and(eq(runArtifacts.swarmId, swarm.id), eq(runArtifacts.path, SWARM_DESIGN_PATH)))
    .orderBy(desc(runArtifacts.createdAt))
    .limit(1);
  const [document] = await ctx.db
    .select({ path: runArtifacts.path })
    .from(runArtifacts)
    .where(and(eq(runArtifacts.swarmId, swarm.id), eq(runArtifacts.stageSlug, "document")))
    .orderBy(desc(runArtifacts.createdAt))
    .limit(1);
  return swarmPullRequestBody({
    title: swarm.title,
    goal: swarm.goal,
    writeUp: design?.content ?? null,
    tasks,
    landedTaskIds: landedIds.map((row) => row.taskId),
    documentPath: document?.path ?? null,
    description: swarm.pullRequestDescription,
  });
}

/**
 * Rewrites the swarm's combined pull requests after every push and takes them
 * out of draft once the swarm is done. Best effort.
 */
export async function refreshSwarmPullRequests(
  ctx: AppContext,
  swarmId: string,
  publisher: GitHubPublisher,
): Promise<void> {
  const [swarm] = await ctx.db.select().from(swarms).where(eq(swarms.id, swarmId)).limit(1);
  if (!swarm) return;
  const rows = await ctx.db.select().from(swarmPullRequests).where(eq(swarmPullRequests.swarmId, swarm.id));
  if (rows.length === 0) return;
  const body = await combinedPullRequestBody(ctx, swarm);
  for (const row of rows) {
    const parsed = parseRepoUrl(row.repoUrl);
    if (!parsed) continue;
    const ref = { owner: parsed.owner, repo: parsed.repo, prNumber: row.number };
    try {
      await publisher.updatePullRequest({ ...ref, title: swarm.title, body: viewsAsMarkdown(body) });
      if (swarm.status === "done") await publisher.markPullRequestReady?.(ref);
    } catch (err) {
      console.error(`swarm ${swarm.id}: could not refresh pull request ${row.url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The pull request body: what was asked for, what the planner decided, and
 * what landed, as a tree. Text from agents or people sits under its own
 * heading.
 */
export function swarmPullRequestBody(input: {
  title: string;
  goal: string;
  writeUp: string | null;
  tasks: (typeof swarmTasks.$inferSelect)[];
  landedTaskIds: string[];
  documentPath?: string | null;
  description?: string | null;
}): string {
  const lines: string[] = [`Opened by Bento for the swarm "${input.title}".`, ""];

  const description = input.description?.trim();
  if (description) {
    lines.push("## Summary", "", description, "");
  } else {
    lines.push("## Goal", "", input.goal.trim() || "(none given)", "");
  }

  /* A document deliverable is named first. */
  if (input.documentPath) {
    lines.push(
      "## The document",
      "",
      `This swarm's deliverable is a document. It is assembled from the sections below and committed at ${input.documentPath} on this branch.`,
      "",
    );
  }

  if (input.writeUp?.trim()) {
    lines.push("## What the planner wrote", "", input.writeUp.trim(), "");
  }

  const byParent = new Map<string | null, (typeof swarmTasks.$inferSelect)[]>();
  for (const task of input.tasks) {
    const siblings = byParent.get(task.parentId) ?? [];
    siblings.push(task);
    byParent.set(task.parentId, siblings);
  }
  const plan: string[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const task of byParent.get(parentId) ?? []) {
      plan.push(`${"  ".repeat(depth)}- ${task.title} (${task.status})`);
      walk(task.id, depth + 1);
    }
  };
  walk(null, 0);
  if (plan.length > 0) lines.push("## The plan", "", ...plan, "");

  const landed = new Set(input.landedTaskIds);
  const landedTasks = input.tasks.filter((task) => landed.has(task.id));
  lines.push("## What was merged into this branch", "");
  if (landedTasks.length > 0) {
    lines.push(
      ...landedTasks.map((task) => `- ${task.title}`),
      "",
      "Each of those was worked on its own branch and merged into this one through Bento's merge queue, one branch at a time.",
    );
  } else {
    lines.push("Nothing was merged through the merge queue. The branch carries whatever the planner committed directly.");
  }

  return lines.join("\n");
}

export async function swarmPullRequestRows(ctx: Pick<AppContext, "db">, swarmId: string) {
  return ctx.db
    .select({
      id: swarmPullRequests.id,
      repoUrl: swarmPullRequests.repoUrl,
      number: swarmPullRequests.number,
      url: swarmPullRequests.url,
      headSha: swarmPullRequests.headSha,
    })
    .from(swarmPullRequests)
    .where(eq(swarmPullRequests.swarmId, swarmId))
    .orderBy(asc(swarmPullRequests.createdAt));
}
