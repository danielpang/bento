import type { Octokit } from "@octokit/rest";
import type { MergeOutcome, PullRequestDetails, PullRequestRef, PullRequestUpdateInput } from "./client.js";

/** A hidden marker naming what a comment is for, so a retry never reposts it. */
export function pullRequestMarker(id: string): string {
  return `<!-- bento-pr-update:${id} -->`;
}

/** GitHub refuses a pull request or comment body past 65536 characters. */
export const GITHUB_BODY_MAX_CHARS = 65536;
const TRUNCATED_NOTE = "\n\n(Cut short: the full text is longer than GitHub allows.)";

/** Cuts a body to what GitHub takes, keeping `tail` (a marker, say) whole at the end. */
export function fitPullRequestBody(body: string, tail = ""): string {
  if (body.length + tail.length <= GITHUB_BODY_MAX_CHARS) return body + tail;
  let end = GITHUB_BODY_MAX_CHARS - TRUNCATED_NOTE.length - tail.length;
  const last = body.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return body.slice(0, end) + TRUNCATED_NOTE + tail;
}

export async function getPullRequestVia(octokit: Octokit, ref: PullRequestRef): Promise<PullRequestDetails> {
  const pr = await octokit.pulls.get({
    owner: ref.owner,
    repo: ref.repo,
    pull_number: ref.prNumber,
  });
  return {
    title: pr.data.title,
    body: pr.data.body,
    state: pr.data.state,
    merged: pr.data.merged === true,
  };
}

export async function updatePullRequestVia(octokit: Octokit, input: PullRequestUpdateInput): Promise<void> {
  await octokit.pulls.update({
    owner: input.owner,
    repo: input.repo,
    pull_number: input.prNumber,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.body !== undefined ? { body: fitPullRequestBody(input.body) } : {}),
  });
}

/** Takes a draft pull request out of draft. GitHub offers this only through GraphQL. */
export async function markPullRequestReadyVia(octokit: Octokit, ref: PullRequestRef): Promise<void> {
  const pr = await octokit.pulls.get({ owner: ref.owner, repo: ref.repo, pull_number: ref.prNumber });
  if (!pr.data.draft || pr.data.state !== "open") return;
  await octokit.graphql(
    "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }",
    { id: pr.data.node_id },
  );
}

/**
 * Merges with the first method the repository allows, squash first. A draft
 * is taken out of draft for the attempt and put back when GitHub refuses.
 */
export async function mergePullRequestVia(octokit: Octokit, ref: PullRequestRef): Promise<MergeOutcome> {
  const target = { owner: ref.owner, repo: ref.repo, pull_number: ref.prNumber };
  const pr = await octokit.pulls.get(target);
  if (pr.data.merged) return { merged: true };
  if (pr.data.state !== "open") return { merged: false, closed: true, reason: "The pull request is closed." };
  const draft = pr.data.draft === true;
  if (draft) await markPullRequestReadyVia(octokit, ref);
  let reason = "GitHub refused the merge.";
  for (const method of ["squash", "merge", "rebase"] as const) {
    try {
      await octokit.pulls.merge({ ...target, merge_method: method });
      return { merged: true };
    } catch (err) {
      const refusal = err as { status?: number; message?: string };
      reason = refusal.message?.trim() || reason;
      if (refusal.status !== 405 || !/not allowed on this repository/i.test(reason)) break;
    }
  }
  if (draft) {
    await octokit
      .graphql("mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }", { id: pr.data.node_id })
      .catch(() => {});
  }
  return { merged: false, reason };
}

export async function pullRequestHasCommentVia(
  octokit: Octokit,
  ref: PullRequestRef,
  marker: string,
): Promise<boolean> {
  const comments = await octokit.paginate(octokit.issues.listComments, {
    owner: ref.owner,
    repo: ref.repo,
    issue_number: ref.prNumber,
    per_page: 100,
  });
  return comments.some((comment) => comment.body?.includes(marker));
}

export async function createPullRequestCommentVia(
  octokit: Octokit,
  ref: PullRequestRef,
  body: string,
): Promise<void> {
  await octokit.issues.createComment({
    owner: ref.owner,
    repo: ref.repo,
    issue_number: ref.prNumber,
    body: fitPullRequestBody(body),
  });
}
