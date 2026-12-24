import { zValidator } from "@hono/zod-validator";
import { PROVIDER_API_KEYS } from "@bento/core";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { agentAccounts, agentProfiles, pipelines, projects, repositories, secrets, stages, user, userSecrets } from "@bento/db";
import { visibleProjectFilter } from "../access.js";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { actor } from "../middleware/actor.js";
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

/** The person's preferences, keyed by the acting user alone. */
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
          const organizationId = null;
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
      const organizationId = null;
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
    });
}

/**
 * Whether the person already has what the walkthrough sets up: a project with
 * a repository, an agent of their own, a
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

  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        await visibleProjectFilter(ctx, c),
        sql`EXISTS (SELECT 1 FROM ${repositories} WHERE ${repositories.projectId} = ${projects.id})`,
      ),
    )
    .limit(1);
  if (!project) return false;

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
  const [sharedKey] =
    subscription || personalKey
      ? []
      : await tx
          .select({ id: secrets.id })
          .from(secrets)
          .where(and(isNull(secrets.organizationId), inArray(secrets.name, [...PROVIDER_API_KEYS])))
          .limit(1);
  if (!subscription && !personalKey && !sharedKey) return false;

  try {
    return Boolean(await githubConnectionFor(ctx));
  } catch {
    return false;
  }
}
