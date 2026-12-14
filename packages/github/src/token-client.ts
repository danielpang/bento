import { Octokit } from "@octokit/rest";
import {
  checksVia,
  ensurePullRequestVia,
  mergeStateVia,
  openReviewThreadsVia,
  pullRequestForBranchVia,
  reviewThreadsVia,
} from "./app-client.js";
import type {
  CheckSummary,
  GitHubClient,
  GitHubPublisher,
  MergeStateSummary,
  OpenPullRequest,
  MergeOutcome,
  PullRequestDetails,
  PullRequestInput,
  PullRequestRef,
  PullRequestUpdateInput,
  ReviewThread,
  ReviewThreadSummary,
  OpenPullRequestOnBranch,
} from "./client.js";
import {
  createPullRequestCommentVia,
  getPullRequestVia,
  markPullRequestReadyVia,
  mergePullRequestVia,
  pullRequestHasCommentVia,
  updatePullRequestVia,
} from "./pr-sync.js";

/**
 * A personal access token, for self-hosters without an App. Broader than an
 * installation token, so it stays on the server and never enters a sandbox.
 */
export class GitHubTokenClient implements GitHubClient, GitHubPublisher {
  private octokit: Octokit;

  constructor(private token: string) {
    this.octokit = new Octokit({ auth: token });
  }

  reviewThreads(ref: PullRequestRef): Promise<ReviewThreadSummary> {
    return reviewThreadsVia(this.octokit, ref);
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

  openReviewThreads(ref: PullRequestRef, limit?: number): Promise<ReviewThread[]> {
    return openReviewThreadsVia(this.octokit, ref, limit);
  }

  pullRequestForBranch(input: { owner: string; repo: string; branch: string }): Promise<OpenPullRequestOnBranch | null> {
    return pullRequestForBranchVia(this.octokit, input);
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

  /** The token itself: a PAT cannot be narrowed per push the way an installation token can. */
  async pushToken(): Promise<string> {
    return this.token;
  }
}
