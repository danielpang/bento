import { and, eq, isNull } from "drizzle-orm";
import { githubInstallations, secrets, type Db } from "@bento/db";
import { GitHubTokenClient, type GitHubClient, type GitHubPublisher, type ReviewThread } from "@bento/github";
import type { GitHubAppClient } from "@bento/github";
import type { AppContext } from "./context.js";

/**
 * Resolves the server-owned GitHub client for one tenant. HTTP routes pass
 * their request's `db(c, ctx)`, because a nested `ctx.db` read inside the
 * tenant transaction would check out a second pooled connection. Workers omit
 * it.
 */
export async function githubForOrganization(
  ctx: AppContext,
  organizationId: string | null,
  db: Db = ctx.db,
): Promise<GitHubAppClient | undefined> {
  if (!ctx.githubApp || !organizationId) return undefined;
  const [row] = await db
    .select({ installationId: githubInstallations.installationId })
    .from(githubInstallations)
    .where(eq(githubInstallations.organizationId, organizationId))
    .limit(1);
  return row ? ctx.githubApp.forInstallation(row.installationId) : undefined;
}

/**
 * The GitHub connection for gates and publishing: the organization's App
 * installation, otherwise a stored GITHUB_TOKEN. The token is a server
 * credential and never part of an agent's environment.
 */
export async function githubConnectionFor(
  ctx: AppContext,
  organizationId: string | null,
  db: Db = ctx.db,
): Promise<(GitHubClient & GitHubPublisher) | undefined> {
  const app = await githubForOrganization(ctx, organizationId, db);
  if (app) return app;
  const token = await savedGitHubToken(ctx, organizationId, db);
  return token ? new GitHubTokenClient(token) : undefined;
}

/** A stored GITHUB_TOKEN for the organization, or in local mode the environment's. */
export async function savedGitHubToken(ctx: AppContext, organizationId: string | null, db: Db = ctx.db): Promise<string | undefined> {
  const [row] = await db
    .select({ ciphertext: secrets.ciphertext })
    .from(secrets)
    .where(
      and(
        organizationId ? eq(secrets.organizationId, organizationId) : isNull(secrets.organizationId),
        eq(secrets.name, "GITHUB_TOKEN"),
      ),
    )
    .limit(1);
  if (row) {
    try {
      return ctx.secretBox.decrypt(row.ciphertext);
    } catch {
      // Encrypted under a rotated key: fall through to the environment.
    }
  }

  // Local mode trusts its own environment. Multi mode does not: the
  // operator's token must never publish a tenant's branches.
  if (ctx.env.BENTO_MODE !== "multi" && ctx.env.GITHUB_TOKEN) return ctx.env.GITHUB_TOKEN;
  return undefined;
}

export interface BranchReview {
  repository: string;
  prNumber: number;
  url: string;
  title: string;
  base: string;
  isDraft: boolean;
  /** Unresolved threads, as written. Quoted by whoever puts them in a prompt. */
  threads: ReviewThread[];
}

/** How many review threads one branch contributes to a prompt. */
const THREADS_PER_REPOSITORY = 20;

/**
 * Reads the unresolved review threads on a branch, in every repository of the
 * project, for a swarm that starts from an existing branch. Read through the
 * server's GitHub connection, so only the text reaches the sandbox. Failures
 * are swallowed per repository and the swarm starts anyway.
 */
export async function reviewForBranch(
  ctx: AppContext,
  organizationId: string | null,
  branch: string,
  repositories: { name: string; repoUrl: string | null }[],
  db?: Db,
): Promise<BranchReview[]> {
  const client = await githubConnectionFor(ctx, organizationId, db ?? ctx.db);
  if (!client?.pullRequestForBranch || !client.openReviewThreads) return [];

  const found: BranchReview[] = [];
  for (const repository of repositories) {
    const parsed = repository.repoUrl ? parseOwnerRepo(repository.repoUrl) : null;
    if (!parsed) continue;
    try {
      const pr = await client.pullRequestForBranch({ ...parsed, branch });
      if (!pr) continue;
      const threads = await client.openReviewThreads(
        { ...parsed, prNumber: pr.prNumber },
        THREADS_PER_REPOSITORY,
      );
      found.push({
        repository: repository.name,
        prNumber: pr.prNumber,
        url: pr.url,
        title: pr.title,
        base: pr.base,
        isDraft: pr.isDraft,
        threads,
      });
    } catch (err) {
      console.error(
        `could not read the review on ${branch} in ${repository.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return found;
}

/**
 * The owner and repository a stored url names, or null. Parsed as an identity
 * only, never as a server to call.
 */
function parseOwnerRepo(repoUrl: string): { owner: string; repo: string } | null {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(repoUrl.trim());
  if (!match?.[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}
