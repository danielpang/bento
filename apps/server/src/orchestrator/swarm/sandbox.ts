import type { SandboxDriver, SandboxHandle } from "@bento/sandbox";

/**
 * Names for a swarm's workspace, machines and branch. The planner and the
 * merge queue share the swarm's machine; each worker gets its own machine and
 * branch. Nothing is provisioned until the first planner run.
 */

/** Prefixed, because cards and swarms name machines in one namespace. */
export function swarmWorkspaceKey(swarmId: string): string {
  return `swarm-${swarmId}`;
}

/**
 * The swarm's key plus eight characters of the task id. The reaper must name
 * exactly the workspace the executor made, so the rule lives here.
 */
export function swarmTaskWorkspaceKey(swarmId: string, taskId: string): string {
  return `${swarmWorkspaceKey(swarmId)}-${taskId.slice(0, 8)}`;
}

/** `swarm/<slug>`: legible on the remote, and the slug is unique per project. */
export function swarmBranchName(slug: string): string {
  return `swarm/${slug}`;
}

/**
 * "worktree" is a git worktree of the project's checkout on this server;
 * "sandbox" is a machine per agent with its own clone.
 */
export type WorkerIsolation = "sandbox" | "worktree";

/**
 * Why this deployment cannot run a swarm with this isolation, or null. Only
 * "worktree" can fail: a clone driver has no worktrees on this server for the
 * merge queue to move.
 */
export function isolationRefusal(isolation: WorkerIsolation, workspace: "host" | "clone"): string | null {
  if (isolation !== "worktree") return null;
  if (workspace !== "clone") return null;
  return (
    "This swarm was created to run its agents in worktrees of the repository on the server, and this deployment runs agents on machines that hold their own clones. " +
    "A new swarm started here gives each agent its own machine. To carry on with this one, run it on a deployment that keeps the checkouts."
  );
}

/**
 * Exports the swarm's unpushed branch from the machine that holds it, as one
 * incremental bundle per repository, so a worker on a clone driver starts
 * from it. A failure is thrown: the fallback would be the default branch,
 * silently.
 */
export async function exportSwarmBranch(
  driver: Pick<SandboxDriver, "exportRepository">,
  handle: SandboxHandle,
  repos: { name: string; defaultBranch: string }[],
  branch: string,
): Promise<Map<string, { branch: string; data: Buffer }>> {
  const bundles = new Map<string, { branch: string; data: Buffer }>();
  if (!driver.exportRepository) return bundles;
  for (const repo of repos) {
    let exported;
    try {
      exported = await driver.exportRepository(handle, repo.name, repo.defaultBranch);
    } catch (err) {
      throw new Error(
        `could not read ${branch} out of this swarm's sandbox for ${repo.name}, so a worker would have started from ${repo.defaultBranch} instead of from the swarm's branch`,
        { cause: err },
      );
    }
    // The swarm has no commits in this repository.
    if (!exported) continue;
    bundles.set(repo.name, { branch, data: exported.data });
  }
  return bundles;
}
