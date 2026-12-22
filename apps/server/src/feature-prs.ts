import { and, asc, desc, eq } from "drizzle-orm";
import { featurePullRequests, projects, repositories, type Db } from "@bento/db";
import { parseRepoUrl } from "@bento/github";
import { cardBranch } from "./orchestrator/branch-rotation.js";

export interface FeaturePullRequestTarget {
  repoUrl: string;
  number: number;
  url: string;
  /** Null when the repository left the project, or for a hand-linked number. */
  name: string | null;
  defaultBranch: string | null;
}

/**
 * The pull requests of the branch the card is on now: a gate must not pass on
 * a merged pull request from a branch the card left. A hand-linked number
 * falls back to the project's repoUrl. The gate evaluator and the
 * merge-status and resolve-conflicts routes all read this list.
 */
export async function featurePullRequestTargets(
  db: Db,
  feature: { id: string; projectId: string; prNumber: number | null; branchName: string | null },
): Promise<FeaturePullRequestTarget[]> {
  const rows = await db
    .select({
      repoUrl: featurePullRequests.repoUrl,
      number: featurePullRequests.number,
      url: featurePullRequests.url,
      name: repositories.name,
      defaultBranch: repositories.defaultBranch,
    })
    .from(featurePullRequests)
    .leftJoin(repositories, eq(repositories.id, featurePullRequests.repositoryId))
    // The derived branch name, not only the stored one: a card can publish
    // before anything names its branch.
    .where(and(eq(featurePullRequests.featureId, feature.id), eq(featurePullRequests.branch, cardBranch(feature))))
    .orderBy(asc(featurePullRequests.createdAt));
  if (rows.length > 0) return rows;
  if (!feature.prNumber) return [];

  const [project] = await db.select().from(projects).where(eq(projects.id, feature.projectId));
  if (!project?.repoUrl) return [];
  const parsed = parseRepoUrl(project.repoUrl);
  if (!parsed) return [];
  // The project mirrors its first repository, whose row carries the base
  // branch.
  const [first] = await db
    .select({ name: repositories.name, defaultBranch: repositories.defaultBranch })
    .from(repositories)
    .where(eq(repositories.projectId, feature.projectId))
    .orderBy(asc(repositories.position))
    .limit(1);
  return [
    {
      repoUrl: project.repoUrl,
      number: feature.prNumber,
      url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${feature.prNumber}`,
      name: first?.name ?? null,
      defaultBranch: first?.defaultBranch ?? null,
    },
  ];
}

export interface FeaturePullRequestRecord extends FeaturePullRequestTarget {
  state: string;
  branch: string;
  /** True for the pull requests of the branch the card is on now. */
  current: boolean;
}

/**
 * Every pull request the card has opened, newest first, read without touching
 * GitHub. The hand-linked fallback is excluded: the card did not open it.
 */
export async function featurePullRequestHistory(
  db: Db,
  feature: { id: string; branchName: string | null },
): Promise<FeaturePullRequestRecord[]> {
  const rows = await db
    .select({
      repoUrl: featurePullRequests.repoUrl,
      number: featurePullRequests.number,
      url: featurePullRequests.url,
      branch: featurePullRequests.branch,
      state: featurePullRequests.state,
      name: repositories.name,
      defaultBranch: repositories.defaultBranch,
    })
    .from(featurePullRequests)
    .leftJoin(repositories, eq(repositories.id, featurePullRequests.repositoryId))
    .where(eq(featurePullRequests.featureId, feature.id))
    .orderBy(desc(featurePullRequests.createdAt))
    /** Bounded because the drawer asks GitHub about each row on every settled run. */
    .limit(50);
  const live = cardBranch(feature);
  return rows.map((row) => ({ ...row, current: row.branch === live }));
}

/**
 * "merged" only on the merged flag: a pull request closed without merging is
 * also state "closed".
 */
export function pullRequestStateOf(pr: { state: string; merged: boolean }): "merged" | "open" | "closed" {
  if (pr.merged) return "merged";
  return pr.state === "open" ? "open" : "closed";
}
