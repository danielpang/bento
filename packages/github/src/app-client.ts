import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import type {
  CheckSummary,
  GitHubClient,
  GitHubPublisher,
  GitHubRepository,
  MergeStateSummary,
  OpenPullRequest,
  OpenPullRequestOnBranch,
  MergeOutcome,
  PullRequestDetails,
  PullRequestInput,
  PullRequestRef,
  PullRequestUpdateInput,
  ReviewThread,
  ReviewThreadSummary,
} from "./client.js";
import {
  createPullRequestCommentVia,
  getPullRequestVia,
  markPullRequestReadyVia,
  mergePullRequestVia,
  pullRequestHasCommentVia,
  updatePullRequestVia,
  fitPullRequestBody,
} from "./pr-sync.js";

export interface AppConfig {
  appId: string;
  privateKey: string;
  installationId: string;
}

export type GitHubAppConfig = Omit<AppConfig, "installationId">;

/** Server-side GitHub App. Installations are per organization, never global. */
export class GitHubApp {
  private octokit: Octokit;
  /**
   * One kept client per installation: Octokit caches the installation token
   * in it, and a fresh client per call would mint a token per call.
   */
  private clients = new Map<string, GitHubAppClient>();

  constructor(private config: GitHubAppConfig) {
    this.octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: config,
    });
  }

  forInstallation(installationId: string): GitHubAppClient {
    let client = this.clients.get(installationId);
    if (!client) {
      client = new GitHubAppClient({ ...this.config, installationId });
      this.clients.set(installationId, client);
    }
    return client;
  }

  async installation(
    installationId: string,
  ): Promise<{ id: string; accountLogin: string; accountType: string }> {
    const response = await this.octokit.apps.getInstallation({ installation_id: installationNumber(installationId) });
    const account = response.data.account as { login?: string; name?: string; type?: string } | null;
    return {
      id: String(response.data.id),
      accountLogin: account?.login ?? account?.name ?? "GitHub account",
      accountType: account?.type ?? "Account",
    };
  }
}

interface ReviewThreadsResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: { isResolved: boolean }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  } | null;
}

interface OpenThreadsResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: {
          isResolved: boolean;
          isOutdated: boolean;
          path: string | null;
          line: number | null;
          comments: { nodes: { author: { login: string } | null; body: string }[] };
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  } | null;
}

/**
 * REVIEW_THREADS_QUERY with contents, ten comments per thread. Separate so
 * the gate's count stays cheap.
 */
const OPEN_THREADS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 50, after: $cursor) {
          nodes {
            isResolved
            isOutdated
            path
            line
            comments(first: 10) { nodes { author { login } body } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

/**
 * Unresolved threads only, as written, capped at `limit` in GitHub's order
 * because each goes into a prompt.
 */
export async function openReviewThreadsVia(
  octokit: Octokit,
  ref: PullRequestRef,
  limit = 40,
): Promise<ReviewThread[]> {
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;

  for (;;) {
    const response: OpenThreadsResponse = await octokit.graphql(OPEN_THREADS_QUERY, {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.prNumber,
      cursor,
    });
    const page = response.repository?.pullRequest?.reviewThreads;
    if (!page) break;
    for (const node of page.nodes) {
      if (node.isResolved) continue;
      threads.push({
        path: node.path ?? null,
        line: node.line ?? null,
        outdated: Boolean(node.isOutdated),
        comments: node.comments.nodes.map((comment) => ({
          author: comment.author?.login ?? null,
          body: comment.body,
        })),
      });
      if (threads.length >= limit) return threads;
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    if (!cursor) break;
  }
  return threads;
}

/** The open pull request on a branch, or null. */
export async function pullRequestForBranchVia(
  octokit: Octokit,
  input: { owner: string; repo: string; branch: string },
): Promise<OpenPullRequestOnBranch | null> {
  const open = await octokit.pulls.list({
    owner: input.owner,
    repo: input.repo,
    head: `${input.owner}:${input.branch}`,
    state: "open",
    per_page: 1,
  });
  const found = open.data[0];
  if (!found) return null;
  return {
    prNumber: found.number,
    url: found.html_url,
    title: found.title,
    body: found.body ?? null,
    base: found.base.ref,
    isDraft: Boolean(found.draft),
  };
}

const REVIEW_THREADS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          nodes { isResolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

/** Reads and writes over any authenticated Octokit, shared by both clients. */
export async function reviewThreadsVia(octokit: Octokit, ref: PullRequestRef): Promise<ReviewThreadSummary> {
  let total = 0;
  let unresolved = 0;
  let cursor: string | null = null;

  for (;;) {
    const response: ReviewThreadsResponse = await octokit.graphql(REVIEW_THREADS_QUERY, {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.prNumber,
      cursor,
    });
    const threads = response.repository?.pullRequest?.reviewThreads;
    if (!threads) break;
    for (const node of threads.nodes) {
      total += 1;
      if (!node.isResolved) unresolved += 1;
    }
    if (!threads.pageInfo.hasNextPage) break;
    cursor = threads.pageInfo.endCursor;
    if (!cursor) break;
  }

  return { total, unresolved };
}

export async function checksVia(octokit: Octokit, ref: PullRequestRef): Promise<CheckSummary> {
  const pr = await octokit.pulls.get({
    owner: ref.owner,
    repo: ref.repo,
    pull_number: ref.prNumber,
  });
  const runs = await octokit.checks.listForRef({
    owner: ref.owner,
    repo: ref.repo,
    ref: pr.data.head.sha,
    per_page: 100,
  });
  return summarizeChecks(runs.data.check_runs);
}

export async function mergeStateVia(octokit: Octokit, ref: PullRequestRef): Promise<MergeStateSummary> {
  const read = () =>
    octokit.pulls.get({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: ref.prNumber,
    });
  let pr = await read();
  // GitHub computes mergeability lazily and the read starts it, so the first
  // answer after a push is null. One re-read, then "unknown".
  if (pr.data.state === "open" && !pr.data.merged && pr.data.mergeable === null) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    pr = await read();
  }
  return summarizeMergeState({
    state: pr.data.state,
    merged: pr.data.merged,
    mergeable: pr.data.mergeable,
  });
}

export async function ensurePullRequestVia(octokit: Octokit, input: PullRequestInput): Promise<OpenPullRequest> {
  // Every stage commits to one branch, so find the pull request the first
  // stage opened.
  const open = await octokit.pulls.list({
    owner: input.owner,
    repo: input.repo,
    head: `${input.owner}:${input.head}`,
    state: "open",
    per_page: 1,
  });
  const existing = open.data[0];
  if (existing) return { prNumber: existing.number, url: existing.html_url };

  const created = await octokit.pulls.create({
    owner: input.owner,
    repo: input.repo,
    head: input.head,
    base: input.base,
    title: input.title,
    body: fitPullRequestBody(input.body),
    ...(input.draft ? { draft: true } : {}),
  });
  return { prNumber: created.data.number, url: created.data.html_url };
}

/** GitHub App backed client. Installation tokens are short lived and repo scoped. */
export class GitHubAppClient implements GitHubClient, GitHubPublisher {
  private octokit: Octokit;

  constructor(config: AppConfig) {
    this.octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId: config.appId,
        privateKey: config.privateKey,
        installationId: config.installationId,
      },
    });
  }

  reviewThreads(ref: PullRequestRef): Promise<ReviewThreadSummary> {
    return reviewThreadsVia(this.octokit, ref);
  }

  openReviewThreads(ref: PullRequestRef, limit?: number): Promise<ReviewThread[]> {
    return openReviewThreadsVia(this.octokit, ref, limit);
  }

  pullRequestForBranch(input: { owner: string; repo: string; branch: string }): Promise<OpenPullRequestOnBranch | null> {
    return pullRequestForBranchVia(this.octokit, input);
  }

  checks(ref: PullRequestRef): Promise<CheckSummary> {
    return checksVia(this.octokit, ref);
  }

  mergeState(ref: PullRequestRef): Promise<MergeStateSummary> {
    return mergeStateVia(this.octokit, ref);
  }

  ensurePullRequest(input: PullRequestInput): Promise<OpenPullRequest> {
    return ensurePullRequestVia(this.octokit, input);
  }

  getPullRequest(ref: PullRequestRef): Promise<PullRequestDetails> {
    return getPullRequestVia(this.octokit, ref);
  }

  updatePullRequest(input: PullRequestUpdateInput): Promise<void> {
    return updatePullRequestVia(this.octokit, input);
  }

  markPullRequestReady(ref: PullRequestRef): Promise<void> {
    return markPullRequestReadyVia(this.octokit, ref);
  }

  mergePullRequest(ref: PullRequestRef): Promise<MergeOutcome> {
    return mergePullRequestVia(this.octokit, ref);
  }

  pullRequestHasComment(ref: PullRequestRef, marker: string): Promise<boolean> {
    return pullRequestHasCommentVia(this.octokit, ref, marker);
  }

  createPullRequestComment(ref: PullRequestRef, body: string): Promise<void> {
    return createPullRequestCommentVia(this.octokit, ref, body);
  }

  async listRepositories(): Promise<GitHubRepository[]> {
    const rows = await this.octokit.paginate(this.octokit.apps.listReposAccessibleToInstallation, {
      per_page: 100,
    });
    return rows.map((repo) => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      owner: repo.owner.login,
      url: repo.html_url,
      cloneUrl: repo.clone_url,
      defaultBranch: repo.default_branch,
    }));
  }

  async pushToken(repositoryId?: number): Promise<string> {
    const auth = (await this.octokit.auth({
      type: "installation",
      ...(repositoryId !== undefined ? { repositoryIds: [repositoryId] } : {}),
    })) as { token: string };
    return auth.token;
  }
}

function installationNumber(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("invalid GitHub installation id");
  return id;
}

export interface CheckRunLike {
  status: string;
  conclusion: string | null;
}

export function summarizeChecks(runs: CheckRunLike[]): CheckSummary {
  let pending = 0;
  let failed = 0;
  for (const run of runs) {
    if (run.status !== "completed") {
      pending += 1;
      continue;
    }
    // neutral, success, and skipped are all acceptable outcomes.
    if (run.conclusion && !["success", "neutral", "skipped"].includes(run.conclusion)) {
      failed += 1;
    }
  }
  return { total: runs.length, pending, failed };
}

export interface PullRequestMergeLike {
  state: string;
  merged: boolean;
  /** GitHub computes this lazily; null means it has not finished yet. */
  mergeable: boolean | null;
}

export function summarizeMergeState(pr: PullRequestMergeLike): MergeStateSummary {
  // Closed and merged pull requests have nothing left to resolve, so
  // they can never answer "conflicted".
  if (pr.state !== "open" || pr.merged) return { state: "unknown" };
  if (pr.mergeable === null) return { state: "unknown" };
  return { state: pr.mergeable ? "clean" : "conflicted" };
}

export function parseRepoUrl(url: string): { owner: string; repo: string } | null {
  // The repo group allows dots (acme/design.system is a real name);
  // only a literal trailing ".git" is stripped, non-greedily.
  const match = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!match || !match[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}
