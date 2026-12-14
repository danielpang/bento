export interface ReviewThreadSummary {
  total: number;
  unresolved: number;
}

/**
 * An unresolved review thread, as written. Every string is from outside
 * Bento: quote it as untrusted before it reaches a model.
 */
export interface ReviewThread {
  path: string | null;
  /** The line in the current diff, when GitHub still knows it. */
  line: number | null;
  /** True when the thread is on a line the branch has since changed. */
  outdated: boolean;
  comments: { author: string | null; body: string }[];
}

export interface OpenPullRequestOnBranch {
  prNumber: number;
  url: string;
  title: string;
  body: string | null;
  base: string;
  isDraft: boolean;
}

export interface CheckSummary {
  total: number;
  pending: number;
  failed: number;
}

export interface PullRequestRef {
  owner: string;
  repo: string;
  prNumber: number;
}

/**
 * "unknown" is a real answer (GitHub computes mergeability lazily, or the
 * pull request is closed): not known to conflict, ask again later.
 */
export interface MergeStateSummary {
  state: "clean" | "conflicted" | "unknown";
}

/** What the gates need from GitHub, narrow enough for a stub or token client. */
export interface GitHubClient {
  /** PR review threads. Resolution state is GraphQL-only; REST omits it. */
  reviewThreads(ref: PullRequestRef): Promise<ReviewThreadSummary>;
  /** The unresolved threads themselves. Optional for stubs. The caller caps it. */
  openReviewThreads?(ref: PullRequestRef, limit?: number): Promise<ReviewThread[]>;
  /** The open pull request on a branch. Optional for stubs. */
  pullRequestForBranch?(input: { owner: string; repo: string; branch: string }): Promise<OpenPullRequestOnBranch | null>;
  checks(ref: PullRequestRef): Promise<CheckSummary>;
  /** Whether it merges cleanly. Optional for stubs. */
  mergeState?(ref: PullRequestRef): Promise<MergeStateSummary>;
}

export interface PullRequestInput {
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  /** When true, opens a draft pull request. Ignored when one is already open. */
  draft?: boolean;
}

export interface OpenPullRequest {
  prNumber: number;
  url: string;
}

export interface PullRequestDetails {
  title: string;
  body: string | null;
  /** GitHub's own word: "open" or "closed". A merged one is closed. */
  state: string;
  /** True only if merged. Closed without merging is not merged. */
  merged: boolean;
}

/** `reason` is GitHub's own sentence, for the person. `closed` marks one closed without merging. */
export type MergeOutcome = { merged: true } | { merged: false; reason: string; closed?: true };

export interface PullRequestUpdateInput extends PullRequestRef {
  title?: string;
  body?: string;
}

export interface GitHubRepository {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  url: string;
  cloneUrl: string;
  defaultBranch: string;
}

/**
 * The write half, separate so gates can stay read-only. Never handed to a
 * sandbox: the agent commits and the server pushes.
 */
export interface GitHubPublisher {
  /** Opens the branch's pull request or returns the open one. Never a second. */
  ensurePullRequest(input: PullRequestInput): Promise<OpenPullRequest>;
  getPullRequest(ref: PullRequestRef): Promise<PullRequestDetails>;
  updatePullRequest(input: PullRequestUpdateInput): Promise<void>;
  /** Takes a draft out of draft; nothing when it is not one. */
  markPullRequestReady?(ref: PullRequestRef): Promise<void>;
  /** Merges an open pull request, a draft included. Optional for stubs. */
  mergePullRequest?(ref: PullRequestRef): Promise<MergeOutcome>;
  /** True when a comment containing the marker is already on the pull request. */
  pullRequestHasComment(ref: PullRequestRef, marker: string): Promise<boolean>;
  createPullRequestComment(ref: PullRequestRef, body: string): Promise<void>;
  /**
   * A short lived push credential. Stays on the server, narrowed to one
   * repository where GitHub allows.
   */
  pushToken(repositoryId?: number): Promise<string>;
}
