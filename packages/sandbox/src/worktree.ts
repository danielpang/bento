import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Whether `worktree add` failed over a record of a worktree no longer on
 * disk. Git says it two ways: the path is registered, or the branch is
 * claimed by what was registered there.
 */
function isStaleRegistration(err: unknown): boolean {
  const text =
    err instanceof Error ? `${err.message}${"stderr" in err ? String(err.stderr) : ""}` : String(err);
  return /missing but (?:already registered|locked) worktree|already used by worktree/i.test(text);
}

/**
 * The ref a new branch starts at. origin/<name> first, because a merge lands
 * on GitHub and the local branch is only as fresh as the last fetch. The
 * local branch when there is no remote. An unresolvable named base is an
 * error: the host HEAD would import unrelated work.
 */
async function startPointIn(cwd: string, startFromBranch?: string): Promise<string | undefined> {
  if (!startFromBranch) return undefined;
  for (const ref of [`origin/${startFromBranch}`, startFromBranch]) {
    try {
      await run("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
    }
  }
  throw new Error(
    `Base branch ${startFromBranch} was not found in ${cwd}. Configure an existing repository base branch.`,
  );
}

/**
 * Fetches origin/<base>. True when there is no origin to be behind. The
 * tracking ref is explicit, for repositories with narrow fetch refspecs.
 */
async function refreshFromOrigin(repoPath: string, base: string): Promise<boolean> {
  const { stdout: remotes } = await run("git", ["-C", repoPath, "remote"]);
  if (!remotes.split("\n").includes("origin")) return true;
  const fetchBase = () =>
    run("git", ["-C", repoPath, "fetch", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 30_000,
    });
  try {
    await fetchBase().catch((err: unknown) => {
      // Threads started together fetch the same ref, and git lets one of them hold it.
      if (/cannot lock ref/i.test(String(err))) return fetchBase();
      throw err;
    });
    return true;
  } catch {
    return false;
  }
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await run("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * What a checkout has uncommitted, empty when nothing. Agents write these
 * checkouts and this git runs outside their sandbox: looking for edits inside
 * a nested repository runs programs that repository's config names, and only
 * the flag stops it, because .gitmodules overrides the config. So a nested
 * repository that is checked out counts as uncommitted without being read.
 */
export async function uncommittedChanges(checkout: string, ...args: string[]): Promise<string> {
  const git = (...rest: string[]) => run("git", ["-C", checkout, ...rest], { maxBuffer: 32 * 1024 * 1024 });
  const { stdout } = await git("status", "--porcelain=v1", "--ignore-submodules=dirty", ...args);
  const { stdout: index } = await git("ls-files", "--stage", "-z");
  const nested: string[] = [];
  for (const entry of index.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (await stat(path.join(checkout, name, ".git")).then(() => true, () => false)) nested.push(` ? ${name}`);
  }
  return [stdout.trim(), ...nested].filter(Boolean).join("\n");
}

export interface RepositorySpec {
  name: string;
  localPath: string;
  /** Base for new cards. Defaults to main for callers without repository metadata. */
  defaultBranch?: string;
  /** Explicit base for branch rotation; omitted to carry unpublished work forward. */
  startFromBranch?: string;
}

export interface PreparedRepository extends RepositorySpec {
  worktreePath: string;
  /** The branch was cut from a base origin could not refresh, so it may be behind. */
  staleBase?: boolean;
}

/**
 * Derived from the sandbox's own workdir: the local process driver's
 * workspace is a host path, a container's is /workspace.
 */
export function repositoryPathIn(sandboxWorkdir: string, repoName: string): string {
  return `${sandboxWorkdir.replace(/\/$/, "")}/${repoName}`;
}

/**
 * Per-workspace git worktrees on the host:
 * <dataDir>/worktrees/<workspaceKey>/<repoName>, one worktree per repository,
 * with the workspace directory mounted into the sandbox. The key is a card's
 * feature id or a swarm's own key.
 */
/**
 * `git worktree add` writes the repository's config (a new branch's upstream)
 * under a lock git does not wait for, so two at once in one repository fail.
 */
const queues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(repoPath: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(repoPath) ?? Promise.resolve()).then(work, work);
  const settled = next.catch(() => {});
  queues.set(repoPath, settled);
  void settled.then(() => {
    if (queues.get(repoPath) === settled) queues.delete(repoPath);
  });
  return next;
}

export class WorktreeManager {
  constructor(private dataDir: string) {}

  workspacePath(workspaceKey: string): string {
    return path.join(this.dataDir, "worktrees", workspaceKey);
  }

  worktreePath(workspaceKey: string, repoName: string): string {
    return path.join(this.workspacePath(workspaceKey), repoName);
  }

  /**
   * Creates or reuses a worktree for every repository in the project. An
   * existing worktree is moved only when `branchChanged` says the card
   * started another branch. Otherwise it stays on whatever branch the agent
   * left it on, so a run never fails over an uncommitted file.
   */
  async ensureAll(
    repos: RepositorySpec[],
    workspaceKey: string,
    branch: string,
    options: { branchChanged?: boolean } = {},
  ): Promise<PreparedRepository[]> {
    const workspace = this.workspacePath(workspaceKey);
    await mkdir(workspace, { recursive: true });

    const prepared: PreparedRepository[] = [];
    for (const repo of repos) {
      const worktreePath = this.worktreePath(workspaceKey, repo.name);
      const { staleBase } = await oneAtATime(path.resolve(repo.localPath), () =>
        this.ensureOne(repo.localPath, worktreePath, branch, {
          startFromBranch: repo.startFromBranch,
          defaultBranch: repo.defaultBranch ?? "main",
          moveExisting: options.branchChanged === true,
        }),
      );
      prepared.push({ ...repo, worktreePath, ...(staleBase ? { staleBase } : {}) });
    }
    await this.pruneOrphans(workspace, new Set(repos.map((r) => r.name)));
    return prepared;
  }

  /**
   * Drops worktrees for repositories the project no longer spans, so later
   * agents cannot read or write them. Only git worktrees are considered: what
   * agents left behind, and anything git declines to disown, stays.
   */
  private async pruneOrphans(workspace: string, keep: Set<string>): Promise<void> {
    let entries;
    try {
      entries = await readdir(workspace, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name)) continue;
      const candidate = path.join(workspace, entry.name);

      // Read out of the worktree itself: an orphan has no row to look its
      // source path up from.
      let mainRepo: string;
      try {
        const { stdout } = await run("git", [
          "-C",
          candidate,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ]);
        mainRepo = path.dirname(stdout.trim());
      } catch {
        continue;
      }

      try {
        // Unlocked first: ensure locks every workspace it makes, and a single
        // --force does not remove a locked worktree.
        await run("git", ["-C", mainRepo, "worktree", "unlock", candidate]).catch(() => {});
        await run("git", ["-C", mainRepo, "worktree", "remove", "--force", candidate]);
      } catch {
      }
    }
  }

  private async ensureOne(
    repoPath: string,
    worktreePath: string,
    branch: string,
    options: { startFromBranch?: string | undefined; defaultBranch: string; moveExisting: boolean },
  ): Promise<{ staleBase: boolean }> {
    const { startFromBranch } = options;
    let staleBase = false;
    // Checked on the filesystem, not via `git worktree list`: git prints
    // resolved paths (/private/var vs /var on macOS).
    if (await isDirectory(worktreePath)) {
      try {
        await run("git", ["-C", worktreePath, "rev-parse", "--git-dir"]);
        if (options.moveExisting) await this.switchBranch(worktreePath, branch, startFromBranch);
        await this.lock(repoPath, worktreePath);
        return { staleBase };
      } catch (error) {
        // Only a broken link is repaired, never a failed branch switch or a
        // lock error. An orphan can hold uncommitted agent work, so it is
        // moved aside intact.
        const stillValid = await run("git", ["-C", worktreePath, "rev-parse", "--git-dir"]).then(() => true, () => false);
        if (stillValid || !(await this.isOrphanedWorktree(repoPath, worktreePath))) throw error;
        await rename(worktreePath, `${worktreePath}.orphan-${randomUUID()}`);
      }
    }

    // Said outright: the usual cause is a server running where the checkout
    // is not mounted.
    if (!(await isDirectory(repoPath))) {
      throw new Error(
        `repository path ${repoPath} does not exist on the machine running the server. ` +
          `If the server runs in a container, mount the checkout at the same path.`,
      );
    }

    const branches = await run("git", ["-C", repoPath, "branch", "--list", branch]);
    if (branches.stdout.trim()) {
      await this.reclaimStaleCheckout(repoPath, worktreePath, branch);
      await this.add(repoPath, [worktreePath, branch]);
    } else {
      // No branch of that name any more (merged and deleted, or tidied up),
      // so the add below is the -b form.
      const base = startFromBranch ?? options.defaultBranch;
      const { stdout: local } = await run("git", ["-C", repoPath, "branch", "--list", base]);
      const isLocal = local.trim() !== "";
      // A local copy of the project's base branch is only as fresh as the last
      // pull, so it is refreshed too. Any other local base (a swarm's branch)
      // may exist nowhere else, and origin would refuse it.
      if (base === options.defaultBranch || !isLocal) {
        const refreshed = await refreshFromOrigin(repoPath, base);
        if (!refreshed && !isLocal) {
          throw new Error(
            `Could not refresh origin/${base} for ${repoPath}. Check the base branch and Git remote access, then retry.`,
          );
        }
        // Offline work goes on from the copy already here.
        staleBase = !refreshed;
      }
      const start = await startPointIn(repoPath, base);
      await this.add(repoPath, ["-b", branch, worktreePath, ...(start ? [start] : [])]);
    }
    await this.lock(repoPath, worktreePath);
    return { staleBase };
  }

  private async isOrphanedWorktree(repoPath: string, worktreePath: string): Promise<boolean> {
    const marker = await readFile(path.join(worktreePath, ".git"), "utf8").catch(() => "");
    const gitdir = /^gitdir: (.+)\s*$/m.exec(marker)?.[1];
    if (!gitdir) return false;
    const source = await run("git", ["-C", repoPath, "rev-parse", "--absolute-git-dir"]).then((r) => r.stdout.trim(), () => "");
    return Boolean(source) && path.resolve(gitdir).startsWith(`${path.resolve(source, "worktrees")}${path.sep}`);
  }

  /**
   * A Docker workspace may live in OrbStack's Linux /var/tmp while its .git
   * is on macOS, where git sees the worktree as missing and can prune it
   * under a working sandbox. The lock prevents that.
   */
  private async lock(repoPath: string, worktreePath: string): Promise<void> {
    try {
      await run("git", ["-C", repoPath, "worktree", "lock", "--reason", "Bento workspace", worktreePath]);
    } catch (err) {
      if (!/already locked/i.test(String(err))) throw err;
    }
  }

  /**
   * Puts an existing worktree on the branch this run works, since a reused
   * workspace does not notice the card's branch changing. The workspace is
   * kept: installed dependencies are untracked and survive the checkout. Git
   * refuses to overwrite an untracked file, the one case that stops it. A
   * branch already here with no commits of its own catches up with its base.
   */
  private async switchBranch(worktreePath: string, branch: string, startFromBranch?: string): Promise<void> {
    const { stdout } = await run("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
    const start = await startPointIn(worktreePath, startFromBranch);

    // Quiet, because a checkout that lists local changes looks inside nested
    // repositories, as uncommittedChanges explains.
    // -b only for a new branch. Resetting an existing one would move
    // somebody's work to the start point.
    if (await branchExists(worktreePath, branch)) {
      if (stdout.trim() !== branch) await run("git", ["-C", worktreePath, "checkout", "--quiet", branch]);
      // Refused when the branch has commits or an edit in the way, and both stay as they are.
      if (start) await run("git", ["-C", worktreePath, "merge", "--ff-only", start]).catch(() => {});
      return;
    }
    await run("git", ["-C", worktreePath, "checkout", "--quiet", "-b", branch, ...(start ? [start] : [])]);
  }

  /**
   * `git worktree add`, retried once after clearing leftover records of a
   * directory that is gone. `add` prunes by gc.worktreePruneExpire (three
   * months), so the retry uses `--expire=now`. Not pruned up front: prune
   * reads an unmounted volume as missing.
   */
  private async add(repoPath: string, args: string[]): Promise<void> {
    try {
      await run("git", ["-C", repoPath, "worktree", "add", ...args]);
    } catch (err) {
      if (!isStaleRegistration(err)) throw err;
      const { stdout } = await run("git", ["-C", repoPath, "worktree", "list", "--porcelain"]);
      for (const record of stdout.trim().split("\n\n")) {
        const at = /^worktree (.+)$/m.exec(record)?.[1];
        if (at && /^locked Bento workspace$/m.test(record) && !(await isDirectory(at))) {
          await run("git", ["-C", repoPath, "worktree", "unlock", at]);
        }
      }
      await run("git", ["-C", repoPath, "worktree", "prune", "--expire=now"]);
      await run("git", ["-C", repoPath, "worktree", "add", ...args]);
    }
  }

  /**
   * A branch can be checked out in only one worktree, and the old one
   * survives a change of BENTO_DATA_DIR. A clean or unreachable leftover is
   * removed. One with uncommitted changes is refused by name.
   */
  private async reclaimStaleCheckout(repoPath: string, worktreePath: string, branch: string): Promise<void> {
    const { stdout } = await run("git", ["-C", repoPath, "worktree", "list", "--porcelain"]);
    let current: string | null = null;
    let stale: string | null = null;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
      if (
        line === `branch refs/heads/${branch}` &&
        current &&
        path.resolve(current) !== path.resolve(worktreePath)
      ) {
        stale = current;
      }
    }
    if (!stale) return;

    // Unreachable from this process reads as absent. Removing the metadata
    // deletes no files.
    if (await isDirectory(stale)) {
      if (await uncommittedChanges(stale)) {
        throw new Error(
          `branch ${branch} is checked out at ${stale} with uncommitted changes. ` +
            `Commit or discard them, or remove that worktree, then run again.`,
        );
      }
    }
    await run("git", ["-C", repoPath, "worktree", "unlock", stale]).catch(() => {});
    await run("git", ["-C", repoPath, "worktree", "remove", "--force", stale]).catch(async () => {
      // remove refuses paths it cannot stat; prune clears the record.
      await run("git", ["-C", repoPath, "worktree", "prune"]);
    });
  }

  async remove(repoPath: string, workspaceKey: string, repoName: string): Promise<void> {
    try {
      await run("git", ["-C", repoPath, "worktree", "unlock", this.worktreePath(workspaceKey, repoName)]).catch(() => {});
      await run("git", [
        "-C",
        repoPath,
        "worktree",
        "remove",
        "--force",
        this.worktreePath(workspaceKey, repoName),
      ]);
    } catch {
    }
  }

  /**
   * Drops every worktree in a workspace, then the directory. `remove` first:
   * a plain `rm` leaves a stale registration that later `worktree add` calls
   * trip over. Idempotent.
   */
  async removeWorkspace(
    repos: { name: string; localPath: string }[],
    workspaceKey: string,
  ): Promise<void> {
    for (const repo of repos) {
      await this.remove(repo.localPath, workspaceKey, repo.name);
    }
    await rm(this.workspacePath(workspaceKey), { recursive: true, force: true });
  }
}
