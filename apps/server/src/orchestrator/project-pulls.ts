import { and, asc, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { NOT_MOVED } from "../handoff/lock.js";
import { agentRuns, featurePullRequests, features, projects, repositories, type Db } from "@bento/db";
import { parseRepoUrl, type GitHubClient, type GitHubPublisher } from "@bento/github";
import type { AppContext } from "../context.js";
import { pullRequestStateOf } from "../feature-prs.js";
import { githubConnectionFor } from "../github.js";
import { cardBranch } from "./branch-rotation.js";
import { finishFeature } from "./gate-evaluator.js";
import { afterRelease, releaseHeldRuns } from "./held-run.js";
import { NOT_COORDINATOR, isCoordinatorCard } from "./project-chat.js";
import { isSessionCard } from "./session-card.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/** How many of a project's pull requests a console is shown. */
const LIST_MAX = 100;
/** How many open ones one refresh asks GitHub about, least recently asked first. */
const REFRESH_MAX = 12;
/** A row GitHub answered for this recently is not asked about again. */
const REFRESH_EVERY_MS = 30_000;
const GITHUB_TIMEOUT_MS = 8000;

export interface ProjectPullRequest {
  id: string;
  featureId: string;
  /** The card's title, which is what the pull request was opened as. */
  title: string;
  /** False for a card on the board: the Project page has no thread to open. */
  thread: boolean;
  number: number;
  url: string;
  repository: string;
  state: "open" | "merged" | "closed";
  checks: "passed" | "pending" | "failed" | null;
  mergeable: "clean" | "conflicted" | null;
  /** An agent is working on the card now. */
  working: boolean;
  openedAt: string;
  updatedAt: string;
}

function repositoryName(name: string | null, repoUrl: string): string {
  return name ?? (repoUrl.replace(/\.git$/, "").split("/").slice(-1)[0] || repoUrl);
}

/** Every pull request the project's cards opened, newest first, as last read from GitHub. */
export async function listProjectPullRequests(db: Db, projectId: string): Promise<ProjectPullRequest[]> {
  const rows = await db
    .select({
      pr: featurePullRequests,
      feature: { title: features.title, standalone: features.standalone, currentStageId: features.currentStageId },
      repository: repositories.name,
      // As a thread's state: an agent held open between turns is not working.
      working: sql<boolean>`exists (
        select 1 from agent_runs r where r.feature_id = ${features.id} and r.status in ('queued', 'starting', 'running')
          and coalesce((select e.type from run_events e where e.run_id = r.id
            and (e.type <> 'message' or e.payload->>'role' <> 'system') order by e.id desc limit 1), '') <> 'result')`,
    })
    .from(featurePullRequests)
    .innerJoin(features, eq(features.id, featurePullRequests.featureId))
    .leftJoin(repositories, eq(repositories.id, featurePullRequests.repositoryId))
    .where(and(eq(features.projectId, projectId), NOT_COORDINATOR, NOT_MOVED))
    .orderBy(desc(featurePullRequests.createdAt))
    .limit(LIST_MAX);
  return rows.map(({ pr, feature, repository, working }) => ({
    id: pr.id,
    featureId: pr.featureId,
    title: pr.title ?? feature.title,
    thread: isSessionCard(feature),
    number: pr.number,
    url: pr.url,
    repository: repositoryName(repository, pr.repoUrl),
    state: pr.state === "merged" || pr.state === "closed" ? pr.state : "open",
    checks: pr.state === "open" && (pr.checks === "passed" || pr.checks === "pending" || pr.checks === "failed") ? pr.checks : null,
    mergeable: pr.state === "open" && (pr.mergeable === "clean" || pr.mergeable === "conflicted") ? pr.mergeable : null,
    working,
    openedAt: pr.createdAt.toISOString(),
    updatedAt: pr.updatedAt.toISOString(),
  }));
}

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("GitHub did not answer in time")), GITHUB_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks GitHub about the project's open pull requests and records the answers.
 * Outside any request transaction: it waits on GitHub. A session whose pull
 * requests all merged on GitHub, with no agent working, is finished, as a
 * merge from Bento finishes it. Returns whether any row changed.
 */
export async function refreshProjectPullRequests(
  ctx: AppContext,
  projectId: string,
  by: string,
  /** A test's stand-in for the project's GitHub connection. */
  using?: Pick<GitHubClient, "checks" | "mergeState"> & Pick<GitHubPublisher, "getPullRequest">,
): Promise<boolean> {
  const [project] = await ctx.db.select({ organizationId: projects.organizationId }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) return false;
  const due = await ctx.db
    .select({ pr: featurePullRequests })
    .from(featurePullRequests)
    .innerJoin(features, eq(features.id, featurePullRequests.featureId))
    .where(
      and(
        eq(features.projectId, projectId),
        NOT_COORDINATOR,
        NOT_MOVED,
        eq(featurePullRequests.state, "open"),
        or(isNull(featurePullRequests.stateCheckedAt), lt(featurePullRequests.stateCheckedAt, new Date(Date.now() - REFRESH_EVERY_MS))),
      ),
    )
    .orderBy(sql`${featurePullRequests.stateCheckedAt} asc nulls first`)
    .limit(REFRESH_MAX);
  if (due.length === 0) return false;
  const connection = using ?? (await githubConnectionFor(ctx, project.organizationId));
  if (!connection) return false;

  let changed = false;
  const merged = new Set<string>();
  await Promise.all(
    due.map(async ({ pr }) => {
      const parsed = parseRepoUrl(pr.repoUrl);
      if (!parsed) return;
      const ref = { owner: parsed.owner, repo: parsed.repo, prNumber: pr.number };
      try {
        const details = await bounded(connection.getPullRequest(ref));
        const state = pullRequestStateOf(details);
        let checks: string | null = null;
        let mergeable: string | null = null;
        if (state === "open") {
          const [summary, merge] = await Promise.all([
            bounded(connection.checks(ref)).catch(() => null),
            connection.mergeState ? bounded(connection.mergeState(ref)).catch(() => null) : null,
          ]);
          checks = summary ? (summary.failed > 0 ? "failed" : summary.pending > 0 ? "pending" : "passed") : pr.checks;
          mergeable = merge && merge.state !== "unknown" ? merge.state : null;
        }
        const same = state === pr.state && checks === pr.checks && mergeable === pr.mergeable && details.title === pr.title;
        await ctx.db
          .update(featurePullRequests)
          .set({ state, checks, mergeable, title: details.title, stateCheckedAt: new Date(), ...(same ? {} : { updatedAt: new Date() }) })
          .where(and(eq(featurePullRequests.id, pr.id), eq(featurePullRequests.number, pr.number)));
        if (!same) changed = true;
        if (state === "merged") merged.add(pr.featureId);
      } catch {
        // Unreadable now: the stored answer stands and the next refresh asks again.
      }
    }),
  );
  for (const featureId of merged) await finishMergedSession(ctx, featureId, by);
  return changed;
}

/** Records what a merge from Bento did, so the list need not wait for a refresh. */
export async function recordMerged(db: Db, featureId: string, numbers: number[]): Promise<void> {
  await recordEnded(db, featureId, numbers, "merged");
}

/** Records pull requests that GitHub says ended, read anywhere other than the refresh. */
export async function recordEnded(db: Db, featureId: string, numbers: number[], state: "merged" | "closed"): Promise<void> {
  if (numbers.length === 0) return;
  await db
    .update(featurePullRequests)
    .set({ state, checks: null, mergeable: null, stateCheckedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(featurePullRequests.featureId, featureId), inArray(featurePullRequests.number, numbers), ne(featurePullRequests.state, state)));
}

/**
 * Finishes every unfinished session whose recorded pull requests all merged.
 * The refresh finishes one only as it sees the merge, which a session whose
 * agent was mid turn then let pass.
 */
export async function finishMergedSessions(ctx: AppContext): Promise<void> {
  const rows = await ctx.db
    .selectDistinct({ id: features.id })
    .from(features)
    .innerJoin(featurePullRequests, eq(featurePullRequests.featureId, features.id))
    .where(
      and(
        eq(features.standalone, true),
        isNull(features.currentStageId),
        NOT_COORDINATOR,
        notInArray(features.status, ["done", "cancelled"]),
        eq(featurePullRequests.state, "merged"),
      ),
    );
  for (const row of rows) {
    try {
      await finishMergedSession(ctx, row.id);
    } catch (err) {
      console.warn(`could not finish merged session ${row.id}:`, err);
    }
  }
}

/** A session whose pull requests all merged, with no agent working, is finished. */
export async function finishMergedSession(ctx: AppContext, featureId: string, by?: string): Promise<void> {
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, featureId)).limit(1);
  if (!feature || feature.status === "done" || feature.status === "cancelled" || !isSessionCard(feature) || isCoordinatorCard(feature)) return;
  const live = await ctx.db
    .select({ state: featurePullRequests.state })
    .from(featurePullRequests)
    .where(and(eq(featurePullRequests.featureId, featureId), eq(featurePullRequests.branch, cardBranch(feature))))
    .orderBy(asc(featurePullRequests.createdAt));
  // A pull request closed without merging is not waited for: another repository's may carry the work.
  const waited = live.filter((row) => row.state !== "closed");
  if (waited.length === 0 || waited.some((row) => row.state !== "merged")) return;
  const [active] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
    .limit(1);
  if (active) {
    const agent = await releaseHeldRuns(ctx, featureId);
    // Mid turn: the reap's sweep asks again once the turn is over.
    if (agent === "working") return;
    if (agent === "releasing") {
      afterRelease(ctx, featureId, () => finishMergedSession(ctx, featureId, by));
      return;
    }
  }
  await finishFeature(ctx, featureId, by);
}
