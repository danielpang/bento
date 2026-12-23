import type { AppContext } from "../../context.js";
import { githubConnectionFor } from "../../github.js";
import { parseRepoUrl } from "@bento/github";

/** Why a swarm request is refused, as the status and body the route sends. */
export type SwarmRefusal = { status: 409; body: { error: string; code: "SWARM_GITHUB_REQUIRED" } };

/**
 * For routes that start agents. On a clone driver the machine is the only
 * copy of the work until it is pushed, so a swarm there needs a GitHub
 * connection.
 */
export async function requireSwarmCompute(ctx: AppContext): Promise<SwarmRefusal | null> {
  if (clonesRepositories(ctx) && !(await githubConnectionFor(ctx))) {
    return { status: 409, body: { error: SWARM_GITHUB_REQUIRED, code: "SWARM_GITHUB_REQUIRED" } };
  }
  return null;
}

function clonesRepositories(ctx: AppContext): boolean {
  return ctx.drivers?.default?.workspace === "clone";
}

export const SWARM_GITHUB_REQUIRED = "Connect GitHub under Settings, GitHub to run swarms.";

/**
 * Repositories with no GitHub remote, where a hosted swarm's branch has
 * nowhere to go.
 */
export function swarmRepositoriesWithoutRemote(
  ctx: AppContext,
  repos: { name: string; repoUrl: string | null }[],
): string[] {
  if (!clonesRepositories(ctx)) return [];
  return repos.filter((repo) => !repo.repoUrl || !parseRepoUrl(repo.repoUrl)).map((repo) => repo.name);
}
