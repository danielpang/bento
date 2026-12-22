import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { repositories, type Db } from "@bento/db";
import { parseRepoUrl } from "@bento/github";

const run = promisify(execFile);

/**
 * The GitHub remote a checkout has, as canonical https, or null. Read from
 * the repository row's path, never a feature worktree, whose origin an agent
 * can choose: a push credential must not follow it.
 */
export async function githubRemoteOf(localPath: string): Promise<string | null> {
  for (const name of await remoteNames(localPath)) {
    try {
      const { stdout } = await run("git", ["-C", localPath, "remote", "get-url", name], { env: gitEnv() });
      const parsed = parseRepoUrl(stdout.trim());
      // Canonical https: ssh and https forms of one repository must not
      // become two rows.
      if (parsed) return `https://github.com/${parsed.owner}/${parsed.repo}`;
    } catch {
    }
  }
  return null;
}

/** Origin first. */
async function remoteNames(localPath: string): Promise<string[]> {
  try {
    const { stdout } = await run("git", ["-C", localPath, "remote"], { env: gitEnv() });
    const names = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    return names.sort((a, b) => (a === "origin" ? -1 : b === "origin" ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * The branch a checkout's work starts from: origin's default as origin says
 * it now, then as the checkout last heard it, then a conventional name, then
 * the current branch.
 */
export async function detectDefaultBranch(localPath: string): Promise<string | null> {
  const remoteHead = await gitOutput(localPath, ["ls-remote", "--symref", "origin", "HEAD"], 10_000);
  const named = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remoteHead ?? "")?.[1];
  if (named) return named;
  const originHead = await gitOutput(localPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead?.startsWith("origin/")) return originHead.slice("origin/".length);
  for (const candidate of ["main", "master"]) {
    if (await branchExists(localPath, candidate)) return candidate;
  }
  return await gitOutput(localPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
}

/** Whether the checkout has the branch locally or as origin's. Nothing is fetched. */
export async function branchExists(localPath: string, branch: string): Promise<boolean> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if ((await gitOutput(localPath, ["rev-parse", "--verify", "--quiet", ref])) !== null) return true;
  }
  return false;
}

/** The .git directory behind a path, which every folder and worktree of one repository shares. */
export async function gitCommonDir(localPath: string): Promise<string | null> {
  return gitOutput(localPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

async function gitOutput(localPath: string, args: string[], timeout = 0): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", localPath, ...args], { env: gitEnv(), timeout });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** A git that asked for a password would hang the request. */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Best effort refresh of origin/<base> in host checkouts before a conflict
 * run, for a sandbox that cannot fetch.
 */
export async function refreshBaseBranches(
  repos: { localPath: string; defaultBranch: string }[],
): Promise<void> {
  for (const repo of repos) {
    try {
      await run("git", ["-C", repo.localPath, "fetch", "origin", repo.defaultBranch], {
        env: gitEnv(),
        timeout: 30_000,
      });
    } catch {
      // Stale is survivable. Hanging the button press is not.
    }
  }
}

interface LinkableRepository {
  id: string;
  localPath: string;
  repoUrl: string | null;
  githubRepoId: string | null;
}

/** Fills in and persists the remote for repositories added before their URL was read. */
export async function linkGitHubRemotes<T extends LinkableRepository>(db: Db, rows: T[]): Promise<T[]> {
  const linked: T[] = [];
  for (const row of rows) {
    if (row.repoUrl || row.githubRepoId) {
      linked.push(row);
      continue;
    }
    const repoUrl = await githubRemoteOf(row.localPath);
    if (!repoUrl) {
      linked.push(row);
      continue;
    }
    await db.update(repositories).set({ repoUrl }).where(eq(repositories.id, row.id));
    linked.push({ ...row, repoUrl });
  }
  return linked;
}
