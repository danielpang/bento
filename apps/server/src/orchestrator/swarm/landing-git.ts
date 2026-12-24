import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { taskTrailer, type LandingPolicy } from "./branches.js";
import { checkoutGitEnv, type RepositoryBundle } from "@bento/sandbox";

const exec = promisify(execFile);

/**
 * Putting one worker's branch onto the swarm's branch. No database here, so
 * it is tested against real repositories, where conflicts happen. The work is
 * done in a temporary checkout. The swarm's branch only moves by fast forward
 * from the head the landing was built on (the compare and swap); nothing is
 * force pushed. The repository's own commands never run here: that would
 * execute agent-written code as the server.
 */

export interface LandRequest {
  /**
   * One object store holds both branches: a worker's checkout is a worktree
   * of the same repository.
   */
  repoPath: string;
  swarmWorktree: string;
  swarmBranch: string;
  workerBranch: string;
  policy: LandingPolicy;
  mergeMessage: string;
  /** Names this landing's temporary ref. */
  landingId: string;
}

export type LandOutcome =
  | { ok: true; base: string; head: string; commits: number }
  /** The worker committed nothing. */
  | { ok: false; reason: "empty" }
  /** Git could not reconcile the two. A resolver or a person decides. */
  | { ok: false; reason: "conflict"; detail: string }
  /** The swarm's branch moved, or its checkout was locked. Try again. */
  | { ok: false; reason: "moved"; detail: string }
  /** Anything a retry cannot get past. */
  | { ok: false; reason: "error"; detail: string };

export type BundleLandOutcome =
  | { ok: true; base: string; head: string; commits: number; bundle: RepositoryBundle | null }
  | Exclude<LandOutcome, { ok: true }>;

function landingRef(landingId: string): string {
  return `refs/bento/landing/${landingId}`;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...(await checkoutGitEnv(cwd)),
      // A landing makes commits, and git needs an identity. The worker's
      // authorship is preserved by the rebase.
      GIT_AUTHOR_NAME: "Bento",
      GIT_AUTHOR_EMAIL: "bento@localhost",
      GIT_COMMITTER_NAME: "Bento",
      GIT_COMMITTER_EMAIL: "bento@localhost",
      // Never wait for a person: no editor, credential prompt, or pager.
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: "true",
      GIT_PAGER: "cat",
    },
  });
  return stdout.trim();
}

function detailOf(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  return (e?.stderr || e?.stdout || e?.message || String(err)).trim();
}

/**
 * A conflict starts a resolver; any other failure fails the landing. Matched
 * on git's words, because all of these exit non-zero.
 */
function isConflict(detail: string): boolean {
  return /conflict|could not apply|patch failed|fix conflicts|automatic merge failed/i.test(detail);
}

/**
 * Only a moved branch or a held index lock makes a refused fast forward worth
 * retrying. Anything else (such as uncommitted changes in the swarm checkout)
 * is permanent.
 */
export function isRetryableFastForward(detail: string): boolean {
  return /not possible to fast[- ]forward|diverging branches|non-fast[- ]forward|index\.lock|unable to create|another git process/i.test(
    detail,
  );
}

export async function landWorkerBranch(request: LandRequest): Promise<LandOutcome> {
  const { repoPath, swarmBranch, workerBranch } = request;
  let base: string;
  let workHead: string;
  try {
    base = await git(repoPath, ["rev-parse", `refs/heads/${swarmBranch}^{commit}`]);
    workHead = await git(repoPath, ["rev-parse", `refs/heads/${workerBranch}^{commit}`]);
  } catch (err) {
    return { ok: false, reason: "error", detail: detailOf(err) };
  }

  /** Already an ancestor: a landing run twice, or a worker that committed nothing. */
  if (workHead === base) return { ok: false, reason: "empty" };
  try {
    await git(repoPath, ["merge-base", "--is-ancestor", workHead, base]);
    return { ok: true, base, head: base, commits: 0 };
  } catch {
  }

  /**
   * The swarm's checkout must be on the swarm's branch: `merge --ff-only` on
   * a detached head succeeds and moves nothing.
   */
  let checkedOut = await git(request.swarmWorktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
  if (!checkedOut) {
    // A detached checkout is reattached only when it is clean and at the
    // branch's commit. Anything else needs a person.
    try {
      const [head, dirty] = await Promise.all([
        git(request.swarmWorktree, ["rev-parse", "HEAD"]),
        git(request.swarmWorktree, ["status", "--porcelain", "--ignore-submodules=dirty"]),
      ]);
      if (head === base && !dirty) {
        await git(request.swarmWorktree, ["checkout", "--quiet", swarmBranch]);
        checkedOut = await git(request.swarmWorktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      }
    } catch {
    }
  }
  if (checkedOut !== swarmBranch) {
    /** An error, not a retry: nothing moves that checkout back onto its branch. */
    return {
      ok: false,
      reason: "error",
      detail: `the swarm's checkout is on ${checkedOut || "a detached head"} rather than ${swarmBranch}, so the landing cannot move the branch.`,
    };
  }

  const root = await mkdtemp(path.join(tmpdir(), "bento-landing-"));
  const work = path.join(root, "checkout");
  try {
    await exec("git", ["init", "--quiet", work]);
    /** Both branches are fetched under names of our own. */
    await git(work, [
      "fetch",
      "--no-tags",
      "--quiet",
      repoPath,
      `+refs/heads/${swarmBranch}:refs/heads/base`,
      `+refs/heads/${workerBranch}:refs/heads/work`,
    ]);
    await git(work, ["checkout", "--quiet", "base"]);

    if (request.policy === "merge") {
      await git(work, ["merge", "--no-ff", "-m", request.mergeMessage, "work"]);
    } else {
      /**
       * Rebase keeps the branch linear and each commit's trailer. Without
       * --keep-empty, a change already on the swarm's branch is dropped.
       */
      await git(work, ["checkout", "--quiet", "work"]);
      await git(work, ["rebase", "base"]);
      await git(work, ["checkout", "--quiet", "base"]);
      await git(work, ["merge", "--ff-only", "work"]);
    }

    const landed = await git(work, ["rev-parse", "HEAD"]);
    const countOut = await git(work, ["rev-list", "--count", `${base}..${landed}`]);
    const commits = Number(countOut) || 0;

    /**
     * The built commit goes to the source repository under this landing's own
     * ref, so the fast forward below is only a ref update.
     */
    await git(work, ["push", "--quiet", repoPath, `HEAD:${landingRef(request.landingId)}`]);

    try {
      /**
       * The compare and swap: --ff-only succeeds only if the swarm's branch
       * is still the commit this was built on. Done in the swarm's checkout
       * so its working tree moves with the branch.
       */
      await git(request.swarmWorktree, ["merge", "--ff-only", landed]);
    } catch (err) {
      const detail = detailOf(err);
      return isRetryableFastForward(detail)
        ? { ok: false, reason: "moved", detail }
        : { ok: false, reason: "error", detail };
    } finally {
      await git(repoPath, ["update-ref", "-d", landingRef(request.landingId)]).catch(() => {});
    }

    return { ok: true, base, head: landed, commits };
  } catch (err) {
    const detail = detailOf(err);
    return isConflict(detail) ? { ok: false, reason: "conflict", detail } : { ok: false, reason: "error", detail };
  } finally {
    // ENOTEMPTY while git is still writing: retry.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

/**
 * Reconciles two bundles when both repositories live in sandboxes. Stops
 * before moving the swarm branch: it returns an incremental bundle the driver
 * imports with the read head as the compare-and-swap precondition.
 */
export async function landWorkerBundles(request: {
  swarm: RepositoryBundle;
  worker: RepositoryBundle;
  policy: LandingPolicy;
  mergeMessage: string;
}): Promise<BundleLandOutcome> {
  const root = await mkdtemp(path.join(tmpdir(), "bento-bundle-landing-"));
  const work = path.join(root, "checkout");
  const swarmPath = path.join(root, "swarm.bundle");
  const workerPath = path.join(root, "worker.bundle");
  const resultPath = path.join(root, "landed.bundle");
  try {
    await Promise.all([writeFile(swarmPath, request.swarm.data), writeFile(workerPath, request.worker.data)]);
    await exec("git", ["init", "--quiet", work]);
    await git(work, ["fetch", "--no-tags", "--quiet", swarmPath, "+HEAD:refs/heads/base"]);
    await git(work, ["fetch", "--no-tags", "--quiet", workerPath, "+HEAD:refs/heads/work"]);

    const base = await git(work, ["rev-parse", "refs/heads/base^{commit}"]);
    const workHead = await git(work, ["rev-parse", "refs/heads/work^{commit}"]);
    if (base !== request.swarm.headSha || workHead !== request.worker.headSha) {
      return { ok: false, reason: "error", detail: "a repository bundle did not contain the head it advertised." };
    }
    if (workHead === base) return { ok: false, reason: "empty" };
    try {
      await git(work, ["merge-base", "--is-ancestor", workHead, base]);
      return { ok: true, base, head: base, commits: 0, bundle: null };
    } catch {
    }

    await git(work, ["checkout", "--quiet", "base"]);
    if (request.policy === "merge") {
      await git(work, ["merge", "--no-ff", "-m", request.mergeMessage, "work"]);
    } else {
      await git(work, ["checkout", "--quiet", "work"]);
      await git(work, ["rebase", "base"]);
      await git(work, ["checkout", "--quiet", "base"]);
      await git(work, ["merge", "--ff-only", "work"]);
    }

    const head = await git(work, ["rev-parse", "HEAD^{commit}"]);
    const countOut = await git(work, ["rev-list", "--count", `${base}..${head}`]);
    const commits = Number(countOut) || 0;
    if (head === base || commits === 0) return { ok: true, base, head: base, commits: 0, bundle: null };
    await git(work, ["bundle", "create", resultPath, "HEAD", `^${base}`]);
    return {
      ok: true,
      base,
      head,
      commits,
      bundle: { baseSha: base, headSha: head, data: await readFile(resultPath) },
    };
  } catch (err) {
    const detail = detailOf(err);
    return isConflict(detail) ? { ok: false, reason: "conflict", detail } : { ok: false, reason: "error", detail };
  } finally {
    // ENOTEMPTY while git is still writing: retry.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

/** The commits one task contributed, found by trailer: a rebase changes every sha. */
export async function commitsForTask(
  repoPath: string,
  branch: string,
  taskId: string,
  limit = 100,
): Promise<{ sha: string; subject: string; at: string }[]> {
  // Only a uuid goes into the grep pattern.
  if (!/^[0-9a-f-]{36}$/i.test(taskId)) return [];
  try {
    const out = await git(repoPath, [
      "log",
      `--max-count=${limit}`,
      // Fields are separated by bytes a commit message cannot contain.
      "--format=%H%x1f%s%x1f%aI%x1e",
      "--fixed-strings",
      `--grep=${taskTrailer(taskId)}`,
      branch,
      "--",
    ]);
    if (!out) return [];
    return out
      .split("\u001e")
      .map((record) => record.replace(/^\n/, ""))
      .filter((record) => record.length > 0)
      .map((record) => {
        const [sha, subject, at] = record.split("\u001f");
        return sha && subject !== undefined && at ? { sha, subject, at } : null;
      })
      .filter((row): row is { sha: string; subject: string; at: string } => row !== null);
  } catch {
    return [];
  }
}
