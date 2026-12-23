import { and, eq, isNull } from "drizzle-orm";
import { secrets } from "@bento/db";
import { GitHubTokenClient, type GitHubClient, type GitHubPublisher, type ReviewThread } from "@bento/github";
import type { AppContext } from "./context.js";

/**
 * The GitHub connection for publishing: the saved GITHUB_TOKEN, else the
 * environment's. A server credential, never part of an agent's environment.
 */
export async function githubConnectionFor(ctx: AppContext): Promise<(GitHubClient & GitHubPublisher) | undefined> {
  if (ctx.github) return ctx.github;
  const token = await savedGitHubToken(ctx);
  return token ? new GitHubTokenClient(token) : undefined;
}

export async function savedGitHubToken(ctx: AppContext): Promise<string | undefined> {
  const [row] = await ctx.db
    .select({ ciphertext: secrets.ciphertext })
    .from(secrets)
    .where(and(isNull(secrets.organizationId), eq(secrets.name, "GITHUB_TOKEN")))
    .limit(1);
  if (row) {
    try {
      return ctx.secretBox.decrypt(row.ciphertext);
    } catch {
      // Encrypted under a rotated key: fall through to the environment.
    }
  }
  return ctx.env.GITHUB_TOKEN;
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
  branch: string,
  repositories: { name: string; repoUrl: string | null }[],
): Promise<BranchReview[]> {
  const client = await githubConnectionFor(ctx);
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
