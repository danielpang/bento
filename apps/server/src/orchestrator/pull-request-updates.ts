import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { pullRequestUpdates } from "@bento/db";
import type { Db } from "@bento/db";
import { fitPullRequestBody, parseRepoUrl, pullRequestMarker, type GitHubPublisher } from "@bento/github";
import { viewsAsMarkdown } from "../views/check.js";

export interface PullRequestUpdateTarget {
  /** The repository's name in the project. Null for a hand-linked pull request. */
  name: string | null;
  repoUrl: string;
  prNumber: number;
  url: string;
}

export interface ApplyPullRequestUpdatesResult {
  updated: number;
  commented: number;
  /** Ids of the rows marked applied. */
  appliedIds: string[];
  failures: string[];
}

/**
 * Writes what the card's agents asked for onto its pull requests. Only this
 * branch's rows, oldest first, so the later description wins. Comments are
 * checked by marker before posting, so a crash cannot post one twice.
 * Unapplied rows stay pending, and refusals are reported, not thrown.
 */
export async function applyPendingPullRequestUpdates(
  db: Db,
  publisher: GitHubPublisher,
  input: {
    featureId: string;
    /** Rows for other branches are left alone. */
    branch: string;
    targets: PullRequestUpdateTarget[];
    say?: (text: string) => Promise<void>;
  },
): Promise<ApplyPullRequestUpdatesResult> {
  const result: ApplyPullRequestUpdatesResult = { updated: 0, commented: 0, appliedIds: [], failures: [] };
  if (input.targets.length === 0) return result;

  const pending = await db
    .select()
    .from(pullRequestUpdates)
    .where(
      and(
        eq(pullRequestUpdates.featureId, input.featureId),
        eq(pullRequestUpdates.branch, input.branch),
        isNull(pullRequestUpdates.appliedAt),
      ),
    )
    .orderBy(asc(pullRequestUpdates.createdAt));
  if (pending.length === 0) return result;

  for (const target of input.targets) {
    const parsed = parseRepoUrl(target.repoUrl);
    if (!parsed) continue;
    const ref = { owner: parsed.owner, repo: parsed.repo, prNumber: target.prNumber };
    const rows = pending.filter((row) => row.repository === target.name);
    if (rows.length === 0) continue;
    const label = target.name ?? `${parsed.owner}/${parsed.repo}`;

    try {
      const descriptions = rows.filter((row) => row.kind === "description");
      if (descriptions.length > 0) {
        const title = descriptions.map((row) => row.title).filter((t): t is string => !!t).at(-1);
        const body = descriptions.map((row) => row.body).filter((b) => b.length > 0).at(-1);
        if (title !== undefined || body !== undefined) {
          await publisher.updatePullRequest({
            ...ref,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body: viewsAsMarkdown(body) } : {}),
          });
          result.updated += 1;
        }
        result.appliedIds.push(...descriptions.map((row) => row.id));
      }

      for (const row of rows) {
        if (row.kind !== "comment") continue;
        const marker = pullRequestMarker(row.id);
        if (!(await publisher.pullRequestHasComment(ref, marker))) {
          await publisher.createPullRequestComment(ref, fitPullRequestBody(viewsAsMarkdown(row.body.trim()), `\n\n${marker}`));
          result.commented += 1;
        }
        result.appliedIds.push(row.id);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      result.failures.push(`${label}: ${reason}`);
      await input.say?.(`Could not update the pull request for ${label}: ${reason}`);
    }
  }

  if (result.appliedIds.length > 0) {
    await db
      .update(pullRequestUpdates)
      .set({ appliedAt: new Date(), updatedAt: new Date() })
      .where(inArray(pullRequestUpdates.id, result.appliedIds));
  }

  if (result.updated > 0) {
    await input.say?.(
      result.updated === 1
        ? "Applied the agent's title and description to the pull request."
        : `Applied the agent's title and description to ${result.updated} pull requests.`,
    );
  }
  if (result.commented > 0) {
    await input.say?.(
      result.commented === 1
        ? "Posted the agent's comment on the pull request."
        : `Posted ${result.commented} comments from the agent on the pull requests.`,
    );
  }
  return result;
}
