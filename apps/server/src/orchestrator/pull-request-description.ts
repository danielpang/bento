import { and, desc, eq, isNull } from "drizzle-orm";
import { WORKSPACE_PULL_REQUEST_FILE } from "@bento/core";
import { pullRequestUpdates, repositories, type features } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { featurePullRequestTargets } from "../feature-prs.js";
import { githubConnectionFor } from "../github.js";
import { cardBranch, workBranch } from "./branch-rotation.js";
import { applyPendingPullRequestUpdates } from "./pull-request-updates.js";

type Feature = typeof features.$inferSelect;

/** GitHub's limit. */
export const MAX_PULL_REQUEST_TITLE = 256;

/** GitHub's own limit is 65536; the rest is room for Bento's marker. */
export const MAX_PULL_REQUEST_DESCRIPTION = 65_000;

export function workspacePullRequestFile(workdir: string): string {
  return `${workdir}/${WORKSPACE_PULL_REQUEST_FILE}`;
}

/**
 * Keeps a run's title and description for the card's pull requests, one
 * pending row per repository, replacing what the same run said before. A part
 * left empty leaves the pull request's as it is.
 */
export async function recordPullRequestText(
  ctx: AppContext,
  input: { feature: Feature; runId: string; body?: string; title?: string },
): Promise<string[]> {
  const body = (input.body ?? "").trim().slice(0, MAX_PULL_REQUEST_DESCRIPTION);
  const title = (input.title ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_PULL_REQUEST_TITLE);
  if (!body && !title) return [];
  const names = await ctx.db
    .select({ name: repositories.name })
    .from(repositories)
    .where(eq(repositories.projectId, input.feature.projectId))
    .orderBy(repositories.position);
  const branch = workBranch(input.feature);
  const ids: string[] = [];
  for (const { name } of names) {
    // Read back unchanged (a description sent with open_pull_request, then captured as the run ends) is not applied twice.
    const [latest] = await ctx.db
      .select({ body: pullRequestUpdates.body, title: pullRequestUpdates.title })
      .from(pullRequestUpdates)
      .where(
        and(
          eq(pullRequestUpdates.runId, input.runId),
          eq(pullRequestUpdates.repository, name),
          eq(pullRequestUpdates.branch, branch),
          eq(pullRequestUpdates.kind, "description"),
        ),
      )
      .orderBy(desc(pullRequestUpdates.updatedAt))
      .limit(1);
    if (latest && (!body || latest.body === body) && (!title || latest.title === title)) continue;
    const [pending] = await ctx.db
      .select({ id: pullRequestUpdates.id })
      .from(pullRequestUpdates)
      .where(
        and(
          eq(pullRequestUpdates.runId, input.runId),
          eq(pullRequestUpdates.repository, name),
          eq(pullRequestUpdates.branch, branch),
          eq(pullRequestUpdates.kind, "description"),
          isNull(pullRequestUpdates.appliedAt),
        ),
      )
      .limit(1);
    if (pending) {
      await ctx.db
        .update(pullRequestUpdates)
        .set({ ...(body ? { body } : {}), ...(title ? { title } : {}), updatedAt: new Date() })
        .where(eq(pullRequestUpdates.id, pending.id));
      ids.push(pending.id);
      continue;
    }
    const [row] = await ctx.db
      .insert(pullRequestUpdates)
      .values({
        runId: input.runId,
        featureId: input.feature.id,
        organizationId: input.feature.organizationId,
        repository: name,
        branch,
        kind: "description",
        title: title || null,
        body,
      })
      .returning({ id: pullRequestUpdates.id });
    if (row) ids.push(row.id);
  }
  return ids;
}

/** Writes pending descriptions to pull requests the card already has. A card without one keeps them for its publish. */
export async function applyToOpenPullRequests(ctx: AppContext, feature: Feature, say?: (text: string) => Promise<void>) {
  // The recorded pull requests merged, and the description is for the next one.
  if (feature.followUpBranch) return;
  const publisher = await githubConnectionFor(ctx);
  if (!publisher) return;
  const targets = await featurePullRequestTargets(ctx.db, feature);
  if (targets.length === 0) return;
  await applyPendingPullRequestUpdates(ctx.db, publisher, {
    featureId: feature.id,
    branch: cardBranch(feature),
    targets: targets.map((t) => ({ name: t.name, repoUrl: t.repoUrl, prNumber: t.number, url: t.url })),
    ...(say ? { say } : {}),
  });
}

/**
 * Reads the description a run left in its workspace, keeps it for the card's
 * pull requests, and removes the file so the next run does not read it again.
 * Never fails the run.
 */
export async function captureRunPullRequestDescription(
  ctx: AppContext,
  input: { driver: SandboxDriver; handle: SandboxHandle; feature: Feature; runId: string },
): Promise<boolean> {
  const file = workspacePullRequestFile(input.handle.workdir);
  const quoted = `'${file.replaceAll("'", `'\\''`)}'`;
  try {
    const read = await collectExec(
      input.driver.exec(
        input.handle,
        ["sh", "-c", `[ -f ${quoted} ] || exit 3; head -c ${MAX_PULL_REQUEST_DESCRIPTION} ${quoted}; rm -f ${quoted}`],
        { timeoutMs: 30_000 },
      ),
    );
    if (read.exitCode !== 0 || !read.stdout.trim()) return false;
    const ids = await recordPullRequestText(ctx, { feature: input.feature, runId: input.runId, body: read.stdout });
    return ids.length > 0;
  } catch (err) {
    console.error(`pull request description capture failed for run ${input.runId}:`, err);
    return false;
  }
}
