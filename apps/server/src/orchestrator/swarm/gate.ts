import type { Context } from "hono";
import { getActiveOrganizationMembership } from "../../access.js";
import type { AppContext } from "../../context.js";
import { githubConnectionFor } from "../../github.js";
import { requestSwarmAccess } from "../../swarm-access.js";
import { parseRepoUrl } from "@bento/github";

/** Why a swarm request is refused, as the status and body the route sends. */
export type SwarmRefusal =
  | { status: 403; body: { error: string; code: "SWARM_WAITLIST" } }
  | { status: 503; body: { error: string; code: "SWARM_ACCESS_UNAVAILABLE" } }
  | { status: 402; body: { error: string; message: string; code: "PLAN_LIMIT" } }
  | { status: 409; body: { error: string; code: "SWARM_GITHUB_REQUIRED" } };

/**
 * The plan check every swarm route goes through: 402 PLAN_LIMIT, or null when
 * allowed. Reading, stopping and deleting ask only this, so they never wait
 * on PostHog.
 */
export async function requireSwarms(
  ctx: AppContext,
  c: Context,
  /**
   * Defaults to the session's active organization. A route that loaded an
   * entity passes that entity's organization.
   */
  organizationId?: string | null,
): Promise<SwarmRefusal | null> {
  const canUseSwarms = ctx.entitlements?.canUseSwarms;
  if (!canUseSwarms) return null;
  const organization =
    organizationId === undefined ? (await getActiveOrganizationMembership(ctx, c))?.organizationId ?? null : organizationId;
  // Plans are per team.
  const refusal = organization ? await canUseSwarms.call(ctx.entitlements, organization) : null;
  // message and error carry the same sentence, for older clients.
  return refusal ? { status: 402, body: { error: refusal.reason, message: refusal.reason, code: "PLAN_LIMIT" } } : null;
}

/**
 * For routes that start agents: the plan, then the hosted waitlist (see
 * swarmAccessFor) as 403 SWARM_WAITLIST, or 503 when the flag could not be
 * read.
 */
export async function requireSwarmCompute(
  ctx: AppContext,
  c: Context,
  organizationId?: string | null,
): Promise<SwarmRefusal | null> {
  const plan = await requireSwarms(ctx, c, organizationId);
  if (plan) return plan;
  const access = await requestSwarmAccess(ctx, c);
  if (access === "waitlist") {
    return { status: 403, body: { error: "swarms are waitlisted on this server", code: "SWARM_WAITLIST" } };
  }
  if (access === "unavailable") {
    return { status: 503, body: { error: "swarm access could not be checked, try again", code: "SWARM_ACCESS_UNAVAILABLE" } };
  }
  /*
   * On a clone driver the machine is the only copy of the work until it is
   * pushed, so a hosted swarm needs a GitHub connection.
   */
  if (clonesRepositories(ctx) && !(await githubConnectionFor(ctx, organizationId ?? null))) {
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
