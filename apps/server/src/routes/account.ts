import { zValidator } from "@hono/zod-validator";
import { PROVIDER_API_KEYS } from "@bento/core";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { agentAccounts, agentProfiles, pipelines, projects, repositories, secrets, stages, user, userSecrets } from "@bento/db";
import { getActiveOrganizationMembership, visibleProjectFilter } from "../access.js";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { actor, activeOrg } from "../middleware/actor.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import {
  captureOnboardingCompleted,
  captureOnboardingReenabled,
  captureOnboardingSkipped,
  onboardingDecision,
} from "../onboarding-analytics.js";

const patchOnboarding = z.object({
  walkthrough: z.boolean(),
  /** Finish is completed; Skip, the intro, and Settings are skipped. Older clients omit it. */
  outcome: z.enum(["completed", "skipped"]).optional(),
  source: z.enum(["intro", "walkthrough", "settings"]).optional(),
});
const patchMascots = z.object({ show: z.boolean() });
const patchBeta = z.object({ enabled: z.boolean() });

/**
 * The signed-in person's preferences. Keyed by the acting user alone, so a
 * request reaches only its own row and no access helper is needed.
 */
export function accountRoutes(ctx: AppContext) {
  return new Hono()
    .get("/onboarding", async (c) => {
      const [row] = await db(c, ctx)
        .select({ walkthrough: user.onboardingWalkthrough, decidedAt: user.onboardingDecidedAt })
        .from(user)
        .where(eq(user.id, actor(c)))
        .limit(1);
      if (!row) return c.json({ walkthrough: false });
      // A choice the person made, either way, is never overridden.
      if (row.walkthrough && !row.decidedAt && (await alreadySetUp(ctx, c))) {
        const [updated] = await db(c, ctx)
          .update(user)
          .set({ onboardingWalkthrough: false, updatedAt: new Date() })
          .where(and(eq(user.id, actor(c)), isNull(user.onboardingDecidedAt)))
          .returning({ id: user.id });
        if (updated) {
          const userId = actor(c);
          const organizationId = activeOrg(c);
          deferAfterCommit(c, async () => {
            captureOnboardingCompleted(ctx.analytics, { userId, organizationId, source: "already_set_up" });
          });
        }
        return c.json({ walkthrough: false });
      }
      return c.json({ walkthrough: row.walkthrough });
    })
    /** Off when it is skipped or finished; on again from Settings, Account. */
    .patch("/onboarding", zValidator("json", patchOnboarding), async (c) => {
      const { walkthrough, outcome, source } = c.req.valid("json");
      const now = new Date();
      const [row] = await db(c, ctx)
        .update(user)
        .set({ onboardingWalkthrough: walkthrough, onboardingDecidedAt: now, updatedAt: now })
        .where(eq(user.id, actor(c)))
        .returning({ walkthrough: user.onboardingWalkthrough });
      if (!row) return c.json({ error: "not found" }, 404);
      const userId = actor(c);
      const organizationId = activeOrg(c);
      const decision = onboardingDecision(walkthrough, outcome);
      deferAfterCommit(c, async () => {
        if (decision === "reenabled") {
          captureOnboardingReenabled(ctx.analytics, { userId, organizationId });
        } else if (decision === "completed") {
          captureOnboardingCompleted(ctx.analytics, { userId, organizationId, source: "walkthrough" });
        } else {
          captureOnboardingSkipped(ctx.analytics, {
            userId,
            organizationId,
            source: source ?? "unknown",
          });
        }
      });
      return c.json({ walkthrough: row.walkthrough });
    })
    .get("/mascots", async (c) => {
      const [row] = await db(c, ctx)
        .select({ show: user.boardMascots })
        .from(user)
        .where(eq(user.id, actor(c)))
        .limit(1);
      return c.json({ show: row?.show ?? false });
    })
    /** Off when they are dismissed on the board; on again from Settings, Account. */
    .patch("/mascots", zValidator("json", patchMascots), async (c) => {
      const { show } = c.req.valid("json");
      const [row] = await db(c, ctx)
        .update(user)
        .set({ boardMascots: show, updatedAt: new Date() })
        .where(eq(user.id, actor(c)))
        .returning({ show: user.boardMascots });
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ show: row.show });
    })
    /** The person's hosted beta switch, which counts only in a team that allows beta. */
    .patch("/beta", zValidator("json", patchBeta), async (c) => {
      if (ctx.env.BENTO_MODE !== "multi") return c.json({ error: "not found" }, 404);
      const { enabled } = c.req.valid("json");
      const [row] = await db(c, ctx)
        .update(user)
        .set({ betaFeatures: enabled, updatedAt: new Date() })
        .where(eq(user.id, actor(c)))
        .returning({ enabled: user.betaFeatures });
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ enabled: row.enabled });
    });
}

/**
 * Whether the person already has what the walkthrough sets up: a project with
 * a repository whose every stage has an agent, an agent of their own, a
 * model provider key or connected subscription, and GitHub able to publish.
 */
async function alreadySetUp(ctx: AppContext, c: Context): Promise<boolean> {
  const tx = db(c, ctx);
  const [profile] = await tx
    .select({ id: agentProfiles.id })
    .from(agentProfiles)
    .where(eq(agentProfiles.ownerId, actor(c)))
    .limit(1);
  if (!profile) return false;

  const projectStages = sql`${stages} JOIN ${pipelines} ON ${pipelines.id} = ${stages.pipelineId} WHERE ${pipelines.projectId} = ${projects.id}`;
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        await visibleProjectFilter(ctx, c),
        sql`EXISTS (SELECT 1 FROM ${repositories} WHERE ${repositories.projectId} = ${projects.id})`,
        sql`EXISTS (SELECT 1 FROM ${projectStages})`,
        sql`NOT EXISTS (SELECT 1 FROM ${projectStages} AND ${stages.defaultAgentProfileId} IS NULL)`,
      ),
    )
    .limit(1);
  if (!project) return false;

  const membership = await getActiveOrganizationMembership(ctx, c);
  const organizationId = membership?.organizationId ?? null;
  const [subscription] = await tx
    .select({ id: agentAccounts.id })
    .from(agentAccounts)
    .where(and(eq(agentAccounts.userId, actor(c)), eq(agentAccounts.reconnectRequired, false)))
    .limit(1);
  const [personalKey] = subscription
    ? []
    : await tx
        .select({ id: userSecrets.id })
        .from(userSecrets)
        .where(and(eq(userSecrets.userId, actor(c)), inArray(userSecrets.name, [...PROVIDER_API_KEYS])))
        .limit(1);
  // Matches the keys the console lists: a multi mode account outside a team has no shared ones.
  const sharedVisible = ctx.env.BENTO_MODE !== "multi" || organizationId;
  const [sharedKey] =
    subscription || personalKey || !sharedVisible
      ? []
      : await tx
          .select({ id: secrets.id })
          .from(secrets)
          .where(
            and(
              organizationId ? eq(secrets.organizationId, organizationId) : isNull(secrets.organizationId),
              inArray(secrets.name, [...PROVIDER_API_KEYS]),
            ),
          )
          .limit(1);
  if (!subscription && !personalKey && !sharedKey) return false;

  try {
    return Boolean(await githubConnectionFor(ctx, organizationId, tx));
  } catch {
    return false;
  }
}
