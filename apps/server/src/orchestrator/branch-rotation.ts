import { and, eq } from "drizzle-orm";
import { featurePullRequests, features, type Db } from "@bento/db";
import { parseRepoUrl, type GitHubPublisher } from "@bento/github";

/**
 * A card whose pull request was merged runs next on the current base, on a
 * follow-up branch the card takes only once files change (follow-up-branch.ts).
 * Merge state is read from GitHub, not a webhook, because local deployments
 * have no public URL.
 */

/** The branch a card works on: its stored name, or the one derivation from its id. */
export function cardBranch(feature: { id: string; branchName: string | null }): string {
  return feature.branchName ?? `feature/${feature.id.slice(0, 8)}`;
}

/** The branch new work lands on: the follow-up branch while one waits for its first change. */
export function workBranch(feature: { id: string; branchName: string | null; followUpBranch: string | null }): string {
  return feature.followUpBranch ?? cardBranch(feature);
}

/** How long the merge reads get before the run goes on regardless. */
const MERGED_READ_TIMEOUT_MS = 8000;

export interface RunBranch {
  branch: string;
  /** The merged pull requests whose repositories restart from their base branch. */
  replaced: { number: number; url: string; repoUrl: string }[];
}

/** "Pull request #7 merged", or "Pull requests #7 and #9 merged". */
export function mergedSentence(pulls: { number: number }[]): string {
  const numbers = pulls.map((pr) => `#${pr.number}`);
  return numbers.length === 1
    ? `Pull request ${numbers[0]} merged`
    : `Pull requests ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)} merged`;
}

/**
 * The branch a card's next run works on: a follow-up branch when every pull
 * request on the card's own was merged. Nothing changes unless GitHub
 * positively says merged. The card keeps its branch and pull request here.
 */
export async function branchForRun(
  db: Db,
  publisher: GitHubPublisher | undefined,
  args: { featureId: string; branch: string; followUpBranch?: string | null },
  options: { timeoutMs?: number } = {},
): Promise<RunBranch> {
  const unchanged: RunBranch = { branch: args.branch, replaced: [] };

  const rows = await db
    .select({
      number: featurePullRequests.number,
      url: featurePullRequests.url,
      repoUrl: featurePullRequests.repoUrl,
      state: featurePullRequests.state,
    })
    .from(featurePullRequests)
    .where(
      and(
        eq(featurePullRequests.featureId, args.featureId),
        // This branch's pull requests, not the card's: asking about already
        // merged branches would rotate the card on every run.
        eq(featurePullRequests.branch, args.branch),
      ),
    );
  // Nothing published from this branch: a first run, or a card already
  // rotated and not yet republished.
  if (rows.length === 0) return unchanged;

  // Merged is final, so a recorded merge, or a follow-up branch cut for one, needs no read.
  const unread = args.followUpBranch ? [] : rows.filter((row) => row.state !== "merged");
  if (unread.length > 0) {
    if (!publisher) return unchanged;
    const merged = await withTimeout(allMerged(publisher, unread), options.timeoutMs ?? MERGED_READ_TIMEOUT_MS);
    if (!merged) return unchanged;
  }

  const branch = nextBranchName(args.branch);
  await db.update(features).set({ followUpBranch: branch }).where(eq(features.id, args.featureId));

  return { branch, replaced: rows.map(({ number, url, repoUrl }) => ({ number, url, repoUrl })) };
}

/**
 * The next branch name: feature/x-a1b2c3d4 becomes feature/x-a1b2c3d4-2, then
 * -3. The suffix is at most three digits, so the trailing id is never read as
 * a counter.
 */
export function nextBranchName(branch: string): string {
  const counted = /-(\d{1,3})$/.exec(branch);
  if (!counted) return `${branch}-2`;
  return `${branch.slice(0, counted.index)}-${Number(counted[1]) + 1}`;
}

/**
 * True only when every recorded pull request reads as merged. Read
 * concurrently: on the runner's claim path the wait holds a pooled
 * connection.
 */
async function allMerged(
  publisher: GitHubPublisher,
  rows: { number: number; repoUrl: string }[],
): Promise<boolean> {
  const answers = await Promise.all(
    rows.map(async (row) => {
      const parsed = parseRepoUrl(row.repoUrl);
      if (!parsed) return false;
      try {
        const pr = await publisher.getPullRequest({
          owner: parsed.owner,
          repo: parsed.repo,
          prNumber: row.number,
        });
        return pr.merged;
      } catch {
        // Deleted, moved, or unreadable is not merged: the card keeps its
        // branch and asks again next run.
        return false;
      }
    }),
  );
  return answers.every(Boolean);
}

/** False on timeout, never a throw: a slow GitHub must not hold up provisioning. */
async function withTimeout(work: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
