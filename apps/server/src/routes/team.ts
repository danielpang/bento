import { and, asc, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import {
  agentRuns,
  features,
  invitation,
  organization,
  organizationPolicies,
  projects,
  user,
  type Db,
} from "@bento/db";
import type { AppContext } from "../context.js";
import { parseAllowedHosts } from "@bento/core";
import { getPublicSuffix } from "tldts";
import { allCandidates, candidateDrivers } from "../orchestrator/sandbox-driver.js";
import { allowMcpHosts } from "../orchestrator/sandbox-network.js";
import { tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { getActiveOrganizationMembership } from "../access.js";
import { hoursByFeature } from "../hours-by-feature.js";

/**
 * The organization's policy and the caller's invitations. These are
 * better-auth's identity tables, which row-level security does not cover, so
 * every query is scoped by hand to the caller's membership.
 */
export function teamRoutes(ctx: AppContext) {
  return new Hono()
    /** The organization's policy. Any member reads; only an owner or admin writes. */
    .get("/policy", async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);
      const [row] = await db(c, ctx)
        .select()
        .from(organizationPolicies)
        .where(eq(organizationPolicies.organizationId, membership.organizationId))
        .limit(1);
      return c.json({
        restrictNetwork: row?.restrictNetwork === true,
        allowedHosts: row?.allowedHosts ?? [],
        // Only Modal takes a per run allowlist, so the field is offered only
        // when Modal may run the sandbox.
        customHosts: allCandidates(candidateDrivers(ctx.drivers, "auto")).some((d) => d.provider === "modal"),
        canEdit: membership.role === "owner" || membership.role === "admin",
        // Whether every driver this organization would run on can honour a
        // restricted network.
        supported: (await restrictedNetworkRefusal(ctx, db(c, ctx), membership.organizationId)) === null,
      });
    })
    .patch(
      "/policy",
      zValidator(
        "json",
        z
          .object({ restrictNetwork: z.boolean().optional(), allowedHosts: z.array(z.string().max(300)).max(500).optional() })
          .refine((body) => body.restrictNetwork !== undefined || body.allowedHosts !== undefined, "nothing to change"),
      ),
      async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);
      if (membership.role !== "owner" && membership.role !== "admin") {
        return c.json({ error: "only organization owners and admins can change this" }, 403);
      }
      const body = c.req.valid("json");
      const set: { restrictNetwork?: boolean; allowedHosts?: string[] } = {};
      if (body.allowedHosts !== undefined) {
        const parsed = parseAllowedHosts(body.allowedHosts, { isPublicSuffix });
        if ("errors" in parsed) return c.json({ error: parsed.errors.join(" ") }, 400);
        set.allowedHosts = parsed.hosts;
      }
      if (body.restrictNetwork !== undefined) {
        if (body.restrictNetwork) {
          const error = await restrictedNetworkRefusal(ctx, db(c, ctx), membership.organizationId);
          if (error) return c.json({ error }, 409);
        }
        set.restrictNetwork = body.restrictNetwork;
      }
      const [row] = await db(c, ctx)
        .insert(organizationPolicies)
        .values({ organizationId: membership.organizationId, ...set })
        .onConflictDoUpdate({
          target: organizationPolicies.organizationId,
          set: { ...set, updatedAt: new Date() },
        })
        .returning({ restrictNetwork: organizationPolicies.restrictNetwork, allowedHosts: organizationPolicies.allowedHosts });
      // Locking puts the team's MCP hosts on the list, where they are visible
      // and removable.
      if (body.restrictNetwork) {
        await allowMcpHosts(db(c, ctx), membership.organizationId);
        const [locked] = await db(c, ctx)
          .select({ allowedHosts: organizationPolicies.allowedHosts })
          .from(organizationPolicies)
          .where(eq(organizationPolicies.organizationId, membership.organizationId));
        return c.json({ restrictNetwork: true, allowedHosts: locked?.allowedHosts ?? [] });
      }
      return c.json({ restrictNetwork: row?.restrictNetwork === true, allowedHosts: row?.allowedHosts ?? [] });
      },
    )
    /** Whether members may turn on beta here. Only an owner or admin changes it. */
    .get("/beta", async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);
      const [row] = await db(c, ctx)
        .select({ allowed: organization.betaFeaturesAllowed })
        .from(organization)
        .where(eq(organization.id, membership.organizationId))
        .limit(1);
      return c.json({
        allowed: row?.allowed === true,
        canEdit: membership.role === "owner" || membership.role === "admin",
      });
    })
    .patch("/beta", zValidator("json", z.object({ allowed: z.boolean() })), async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);
      if (membership.role !== "owner" && membership.role !== "admin") {
        return c.json({ error: "only organization owners and admins can change this" }, 403);
      }
      const { allowed } = c.req.valid("json");
      await db(c, ctx)
        .update(organization)
        .set({ betaFeaturesAllowed: allowed })
        .where(eq(organization.id, membership.organizationId));
      return c.json({ allowed });
    })
    /**
     * Agent hours by card in a billing period. A run that straddles the
     * boundary counts only the overlap. `from` and `to` are required.
     */
    .get("/hours", async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);

      const fromRaw = c.req.query("from");
      const toRaw = c.req.query("to");
      const from = fromRaw ? new Date(fromRaw) : null;
      const to = toRaw ? new Date(toRaw) : null;
      if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
        return c.json({ error: "from and to must be the billing period" }, 400);
      }

      const now = new Date();
      const runs = await db(c, ctx)
        .select({
          featureId: features.id,
          title: features.title,
          startedAt: agentRuns.startedAt,
          endedAt: agentRuns.endedAt,
          billable: agentRuns.billable,
        })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(
          and(
            eq(features.organizationId, membership.organizationId),
            eq(agentRuns.billable, true),
            isNotNull(agentRuns.startedAt),
            lt(agentRuns.startedAt, to),
            or(isNull(agentRuns.endedAt), gt(agentRuns.endedAt, from)),
          ),
        );

      return c.json({ features: hoursByFeature(runs, from, to, now) });
    })
    /**
     * The caller's pending invitations. Exists because better-auth's own
     * listing refuses an unverified session, and a no-SMTP install never
     * verifies. Only ones accept would take.
     */
    .get("/invitations", async (c) => {
      if (ctx.env.BENTO_MODE !== "multi") return c.json([]);
      const userId = actor(c);
      const handle = db(c, ctx);
      const [me] = await handle.select({ email: user.email }).from(user).where(eq(user.id, userId)).limit(1);
      if (!me) return c.json([]);
      // Scoped by hand to the caller's address. Plain equality: better-auth
      // lowercases on write, and folding case here would skip the email
      // index.
      const rows = await handle
        .select({ id: invitation.id, organizationName: organization.name })
        .from(invitation)
        .innerJoin(organization, eq(organization.id, invitation.organizationId))
        .where(
          and(
            eq(invitation.email, me.email),
            eq(invitation.status, "pending"),
            gt(invitation.expiresAt, new Date()),
          ),
        )
        .orderBy(asc(invitation.createdAt));
      return c.json(rows);
    });
}

/** A suffix anyone can register under, private ones (`github.io`) included. */
function isPublicSuffix(name: string): boolean {
  return getPublicSuffix(name, { allowPrivateDomains: true }) === name;
}

/** What this deployment would need before it could honor a lock. */
function deploymentLockError(ctx: AppContext): string {
  const remedy =
    ctx.drivers.default.provider === "sprite"
      ? "Give the server Modal credentials first."
      : "Set BENTO_SANDBOX_RESTRICTED_NETWORK on the server first.";
  return `This deployment has no sandbox that can be locked down, so agents cannot be locked down yet. ${remedy}`;
}
const PROJECT_LOCK_ERROR =
  "This team has a project pinned to a sandbox provider that cannot lock its network, so the lock cannot be turned on. Ask your Bento operator to put the project back on automatic provider selection.";

/**
 * Why this organization cannot lock its network, or null. Reads what a new
 * card would provision with (candidateDrivers), not live sandbox rows.
 */
async function restrictedNetworkRefusal(ctx: AppContext, handle: Db, organizationId: string): Promise<string | null> {
  const newProject = allCandidates(candidateDrivers(ctx.drivers, "auto"));
  if (!newProject.some((driver) => driver.supportsRestrictedNetwork === true)) return deploymentLockError(ctx);

  const settings = await handle
    .select({ sandboxProvider: projects.sandboxProvider })
    .from(projects)
    .where(eq(projects.organizationId, organizationId));
  const seenProviders = new Set<string | null>();
  for (const row of settings) {
    const wanted = row.sandboxProvider;
    if (seenProviders.has(wanted)) continue;
    seenProviders.add(wanted);
    const could = allCandidates(candidateDrivers(ctx.drivers, wanted));
    if (!could.some((driver) => driver.supportsRestrictedNetwork === true)) return PROJECT_LOCK_ERROR;
  }
  return null;
}
