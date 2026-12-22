import { and, eq } from "drizzle-orm";
import { featurePullRequests, type repositories } from "@bento/db";
import type { PreparedRepository, SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import type { githubConnectionFor } from "../github.js";
import { shouldIncludeStageNotes } from "../settings.js";
import type { LiveConversation } from "./live-session.js";
import { publishFeatureBranches, type PublishableRepository } from "./publish.js";
import { applyPendingPullRequestUpdates } from "./pull-request-updates.js";

/**
 * Follow-up commits on a card that already has a pull request are pushed to
 * it when a turn ends and when the run ends, under the card's usual lease. No
 * new pull request is opened, and one that merged or closed takes no push.
 */
export interface CardPublishTarget {
  feature: { id: string; title: string; organizationId: string | null };
  publisher: Awaited<ReturnType<typeof githubConnectionFor>>;
  branch: string;
  repoRows: (typeof repositories.$inferSelect)[];
  prepared: PreparedRepository[];
  handle: SandboxHandle;
  driver: Pick<SandboxDriver, "exportRepository">;
  say: (text: string) => Promise<unknown>;
}

export function publishableRepositories(
  target: Pick<CardPublishTarget, "repoRows" | "prepared" | "handle" | "driver">,
): PublishableRepository[] {
  const { repoRows, prepared, handle, driver } = target;
  return repoRows.map((row) => {
    const preparedRepo = prepared.find((p) => p.name === row.name);
    const githubRepoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
    return {
      id: row.id,
      name: row.name,
      repoUrl: row.repoUrl,
      githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
      defaultBranch: row.defaultBranch,
      ...(preparedRepo?.worktreePath ? { worktreePath: preparedRepo.worktreePath } : {}),
      ...(driver.exportRepository
        ? { exportBundle: () => driver.exportRepository!(handle, row.name, row.defaultBranch) }
        : {}),
    };
  });
}

async function openPullRequests(
  db: AppContext["db"],
  featureId: string,
  branch: string,
): Promise<Map<string, { number: number; headSha: string | null }>> {
  const rows = await db
    .select({ repoUrl: featurePullRequests.repoUrl, number: featurePullRequests.number, headSha: featurePullRequests.headSha })
    .from(featurePullRequests)
    .where(and(eq(featurePullRequests.featureId, featureId), eq(featurePullRequests.branch, branch)));
  return new Map(rows.map((r) => [r.repoUrl, { number: r.number, headSha: r.headSha }]));
}

export async function hasOpenPullRequest(db: AppContext["db"], featureId: string, branch: string): Promise<boolean> {
  return (await openPullRequests(db, featureId, branch)).size > 0;
}

/**
 * Pushes the branch to the card's existing pull requests. A push with nothing
 * new says nothing.
 */
export async function pushToOpenPullRequests(
  ctx: AppContext,
  target: CardPublishTarget,
  /** Tests point the push at a local bare repository. */
  options: { remoteUrl?: (owner: string, repo: string) => string } = {},
): Promise<void> {
  const { feature, publisher, branch } = target;
  if (!publisher) return;
  const before = await openPullRequests(ctx.db, feature.id, branch);
  if (before.size === 0) return;
  const publishables = publishableRepositories(target).filter((r) => r.repoUrl !== null && before.has(r.repoUrl));
  if (publishables.length === 0) return;
  const includeStageNotes = await shouldIncludeStageNotes(ctx, feature.organizationId);
  const { published, failures } = await publishFeatureBranches(
    ctx.db,
    publisher,
    { featureId: feature.id, featureTitle: feature.title, branch, repositories: publishables },
    { ...options, includeStageNotes, onlyRepositories: publishables.map((r) => r.name), existingOnly: true },
  );
  if (published.length > 0) {
    await applyPendingPullRequestUpdates(ctx.db, publisher, {
      featureId: feature.id,
      branch,
      targets: published,
      say: async (text) => {
        await target.say(text);
      },
    });
  }
  const after = await openPullRequests(ctx.db, feature.id, branch);
  for (const pr of published) {
    const was = before.get(pr.repoUrl);
    const now = after.get(pr.repoUrl);
    if (was && now && was.headSha === now.headSha && was.number === pr.prNumber) continue;
    await target.say(
      was && was.number === pr.prNumber
        ? `Pushed the new commits to pull request #${pr.prNumber}: ${pr.url}`
        : `Opened pull request #${pr.prNumber} in ${pr.repoUrl}: ${pr.url}`,
    );
  }
  for (const failure of failures) {
    await target.say(`Could not push to the pull request in ${failure.name}: ${failure.reason}`);
  }
}

/** The push each finished turn started, so the run's own publish waits for it. */
const turnPushes = new Map<string, Promise<void>>();

export async function settleTurnPushes(runId: string): Promise<void> {
  await turnPushes.get(runId);
  turnPushes.delete(runId);
}

/**
 * Pushes new commits after each turn, beside the hold. A failure is logged,
 * never thrown into the hold.
 */
export function pushAfterEachTurn(
  ctx: AppContext,
  runId: string,
  conversation: LiveConversation,
  target: CardPublishTarget,
): LiveConversation {
  return {
    ...conversation,
    onWaiting: async () => {
      await conversation.onWaiting?.();
      const previous = turnPushes.get(runId) ?? Promise.resolve();
      const next = previous.then(() =>
        pushToOpenPullRequests(ctx, target).catch((err: unknown) => {
          console.warn(`could not push run ${runId}'s commits to its pull request after a turn:`, err);
          ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "turn_push" });
        }),
      );
      turnPushes.set(runId, next);
    },
  };
}
