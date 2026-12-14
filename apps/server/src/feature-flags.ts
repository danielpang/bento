import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { member, organization, user } from "@bento/db";
import { getActiveOrganizationMembership } from "./access.js";
import type { AppContext } from "./context.js";
import { actor } from "./middleware/actor.js";

/**
 * Whether beta features are on. Local mode: the startup flag
 * `BENTO_BETA_FEATURES` only. Multi mode: the team allows beta and the person
 * turned it on. The team is the one the work belongs to, and work in no team
 * is never beta.
 */
export async function hasBetaFeatures(ctx: AppContext, userId: string, organizationId: string | null): Promise<boolean> {
  if (ctx.env.BENTO_MODE !== "multi") return ctx.env.BENTO_BETA_FEATURES === true;
  if (!organizationId) return false;
  const [row] = await ctx.db
    .select({ allowed: organization.betaFeaturesAllowed, chosen: user.betaFeatures })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
    .limit(1);
  return row?.allowed === true && row.chosen === true;
}

/** The person's switch and whether the open team allows it. Local mode has no switch. */
export async function betaFeaturesState(
  ctx: AppContext,
  c: Context,
): Promise<{ enabled: boolean; allowed: boolean } | null> {
  if (ctx.env.BENTO_MODE !== "multi") return null;
  const membership = await getActiveOrganizationMembership(ctx, c);
  const [row] = await ctx.db.select({ enabled: user.betaFeatures }).from(user).where(eq(user.id, actor(c))).limit(1);
  let allowed = false;
  if (membership) {
    const [team] = await ctx.db
      .select({ allowed: organization.betaFeaturesAllowed })
      .from(organization)
      .where(eq(organization.id, membership.organizationId))
      .limit(1);
    allowed = team?.allowed === true;
  }
  return { enabled: row?.enabled === true, allowed };
}

/**
 * The acting user when beta is on for them in the open team, or null. Beta
 * endpoints treat null as 404. GET /api/flags is the exception: the console
 * must hear "no".
 */
export async function getBetaTester(ctx: AppContext, c: Context): Promise<{ userId: string } | null> {
  const userId = actor(c);
  const membership = await getActiveOrganizationMembership(ctx, c);
  return (await hasBetaFeatures(ctx, userId, membership?.organizationId ?? null)) ? { userId } : null;
}

/**
 * Whether beta is on for one agent run. Asks about the acting member when
 * there is one and the project's owner when there is not, in the project's
 * team.
 */
export async function isBetaRun(
  ctx: AppContext,
  input: { actingUserId: string | null; projectOwnerId: string; organizationId: string | null },
): Promise<boolean> {
  return hasBetaFeatures(ctx, input.actingUserId ?? input.projectOwnerId, input.organizationId);
}

/**
 * Runs as a caller may read them. The sandbox provider is shown to beta
 * testers only and dropped here for everyone else.
 */
export async function runsForCaller<T extends { sandboxProvider?: string | null; sandboxExecution?: unknown }>(
  ctx: AppContext,
  c: Context,
  runs: T[],
): Promise<T[]> {
  if (runs.length === 0) return runs;
  const beta = await getBetaTester(ctx, c);
  // Native process identity is recovery bookkeeping, and its nested provider
  // must not bypass the beta-only field.
  return runs.map(({ sandboxExecution: _execution, ...run }) => {
    if (beta) return run as T;
    const { sandboxProvider: _provider, ...rest } = run;
    return rest as T;
  });
}
