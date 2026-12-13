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
 * Follow-up commits on a card that already has a pull request.
 *
 * A run publishes when its stage is set to create a pull request, and a
 * session card publishes only when its person presses Create PR. Both
 * rules are about opening one. Once a pull request is open, the person
 * has already chosen to publish this branch, and every commit the agent
 * makes after that belongs on it: a session card whose pull request
 * was opened by hand used to keep every later commit in the sandbox,
 * while its agent, told that Bento publishes, said "the server will push
 * it to update the PR" and nothing did.
 *
 * So the commits go to the pull requests the card has on this branch,
 * and only those (no new pull request is opened in a repository that has
 * none): when a turn ends and the agent waits for the next message, and
 * again when the run ends. The push holds the same lease as every other
 * publish of the card.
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

/** The repositories as publishing reads them: a host checkout's worktree, or a bundle the driver exports. */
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

/** The pull requests this card has from `branch`, keyed by repository URL. */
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

/** Whether the card has a pull request from this branch, which is what makes its commits publish. */
export async function hasOpenPullRequest(db: AppContext["db"], featureId: string, branch: string): Promise<boolean> {
  return (await openPullRequests(db, featureId, branch)).size > 0;
}

/**
 * Pushes the branch to the pull requests the card already has from it.
 * Says one line per pull request that received new commits and one per
 * failure; a push with nothing new says nothing, because a turn that
 * only answered a question should not leave a line in the transcript.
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
    { ...options, includeStageNotes, onlyRepositories: publishables.map((r) => r.name) },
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

/**
 * The push each finished turn started, per run, so the run's own
 * publish waits for it rather than racing it for the same lease.
 */
const turnPushes = new Map<string, Promise<void>>();

/** Waits for any push a finished turn of this run started. */
export async function settleTurnPushes(runId: string): Promise<void> {
  await turnPushes.get(runId);
  turnPushes.delete(runId);
}

/**
 * A card conversation that, each time its agent finishes a turn and
 * waits, pushes the new commits to the card's open pull requests. The
 * hold is not delayed by it: the push runs beside the wait, one at a
 * time per run, and a failure is said in the transcript and logged,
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
