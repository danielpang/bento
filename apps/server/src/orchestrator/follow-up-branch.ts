import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { and, asc, eq } from "drizzle-orm";
import { featurePullRequests, features, type Db } from "@bento/db";
import { checkoutGitEnv, collectExec, repositoryPathIn, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { cardBranch, mergedSentence } from "./branch-rotation.js";

const run = promisify(execFile);

const CHECK_TIMEOUT_MS = 30_000;

/**
 * Exit 0 when the checkout holds work: a commit the base lacks, or an edit to
 * a tracked file. Untracked files do not count, because an earlier run may
 * have left them. Neither does a checkout still on the merged branch ($2),
 * whose commits a squash merge leaves outside the base.
 */
const HAS_WORK = [
  `git rev-parse --git-dir >/dev/null 2>&1 || exit 1`,
  `[ "$(git symbolic-ref --short -q HEAD)" != "$2" ] || exit 1`,
  `[ -z "$(git status --porcelain --untracked-files=no --ignore-submodules=dirty)" ] || exit 0`,
  `base="origin/$1"`,
  `git rev-parse --verify --quiet "$base^{commit}" >/dev/null || base="$1"`,
  `[ "$(git rev-list --count "$base..HEAD")" -gt 0 ]`,
].join("\n");

export interface Workspace {
  featureId: string;
  driver: SandboxDriver;
  /** Needed only by a clone driver, whose checkouts are inside its machine. */
  handle?: SandboxHandle | undefined;
  repositories: { name: string; defaultBranch: string }[];
}

/**
 * Moves the card onto its follow-up branch once a checkout holds work, and
 * returns the line that says so. Null when no branch is waiting or nothing
 * changed. Called wherever work may have appeared: a turn's end, a run's end,
 * a publish, the start of the next run, and an idle card's save.
 */
export async function takeFollowUpBranch(ctx: AppContext, db: Db, workspace: Workspace): Promise<{ branch: string; note: string } | null> {
  const [feature] = await db.select().from(features).where(eq(features.id, workspace.featureId)).limit(1);
  const branch = feature?.followUpBranch;
  if (!feature || !branch) return null;
  if (!(await anyHasWork(ctx, workspace, cardBranch(feature)))) return null;

  // Its pull request rows stay as the card's record, under the branch that merged.
  const [taken] = await db
    .update(features)
    .set({ branchName: branch, followUpBranch: null, prNumber: null })
    .where(and(eq(features.id, feature.id), eq(features.followUpBranch, branch)))
    .returning({ id: features.id });
  if (!taken) return null;

  const merged = await db
    .select({ number: featurePullRequests.number })
    .from(featurePullRequests)
    .where(and(eq(featurePullRequests.featureId, feature.id), eq(featurePullRequests.branch, cardBranch(feature))))
    .orderBy(asc(featurePullRequests.createdAt));
  ctx.bus.emitBoardEvent({
    type: "feature_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    status: feature.status,
    currentStageId: feature.currentStageId,
  });
  return {
    branch,
    note: `${mergedSentence(merged)}, so these changes are on a new branch, ${branch}. The next publish opens a new pull request.`,
  };
}

async function anyHasWork(ctx: AppContext, workspace: Workspace, mergedBranch: string): Promise<boolean> {
  const answers = await Promise.all(
    workspace.repositories.map(async (repo) => {
      const argv = ["-c", HAS_WORK, "sh", repo.defaultBranch, mergedBranch];
      try {
        if (workspace.driver.workspace === "host") {
          const cwd = ctx.worktrees.worktreePath(workspace.featureId, repo.name);
          await run("sh", argv, { cwd, env: await checkoutGitEnv(cwd), timeout: CHECK_TIMEOUT_MS });
          return true;
        }
        if (!workspace.handle) return false;
        const cwd = repositoryPathIn(workspace.handle.workdir, repo.name);
        const result = await collectExec(workspace.driver.exec(workspace.handle, ["sh", ...argv], { cwd, timeoutMs: CHECK_TIMEOUT_MS }));
        return result.exitCode === 0;
      } catch {
        // Unanswered reads as unchanged: the branch still waits, and the next turn or run asks again.
        return false;
      }
    }),
  );
  return answers.some(Boolean);
}
