import { zValidator } from "@hono/zod-validator";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { AGENT_CREDENTIAL_NAMES } from "@bento/core";
import { secrets, userSecrets } from "@bento/db";
import type { AppContext } from "../context.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { maskSecret } from "../secrets.js";
import { captureGithubConnected, captureProviderConnected, isProviderApiKey } from "../onboarding-analytics.js";

const createSecret = z.object({
  name: z.enum(AGENT_CREDENTIAL_NAMES as [string, ...string[]]),
  value: z.string().min(1).max(8192),
  scope: z.enum(["user", "org"]).default("user"),
});

/** Keys are saved per person (`user`) or for the machine (`org`, which GitHub always is). */
export function secretRoutes(ctx: AppContext) {
  return new Hono()
    .get("/", async (c) => {
      const shared = await db(c, ctx).select().from(secrets).where(isNull(secrets.organizationId));
      const personal = await db(c, ctx).select().from(userSecrets).where(eq(userSecrets.userId, actor(c)));
      const visible = (row: { id: string; name: string; hint: string; createdAt: Date }, scope: "user" | "org") => ({
        id: row.id, name: row.name, hint: row.hint, createdAt: row.createdAt, scope,
      });
      return c.json({
        secrets: [...personal.filter((row) => !row.name.startsWith("custom-provider:")).map((row) => visible(row, "user")), ...shared.map((row) => visible(row, "org"))],
        canManage: true, canManagePersonal: true, canManageOrg: true,
        canShareWithOrg: false,
      });
    })
    .post("/", zValidator("json", createSecret), async (c) => {
      const body = c.req.valid("json");
      const scope = body.name === "GITHUB_TOKEN" ? "org" : body.scope;
      const encrypted = { ciphertext: ctx.secretBox.encrypt(body.value), hint: maskSecret(body.value) };
      const reportSaved = (organizationId: string | null, savedScope: "user" | "org") => {
        const userId = actor(c);
        deferAfterCommit(c, async () => {
          if (body.name === "GITHUB_TOKEN") {
            captureGithubConnected(ctx.analytics, { userId, organizationId, method: "token" });
          } else if (isProviderApiKey(body.name)) {
            captureProviderConnected(ctx.analytics, {
              userId,
              organizationId,
              method: "api_key",
              provider: body.name,
              scope: savedScope,
            });
          }
        });
      };
      if (scope === "user") {
        const [row] = await db(c, ctx).insert(userSecrets).values({ userId: actor(c), name: body.name, ...encrypted })
          .onConflictDoUpdate({ target: [userSecrets.userId, userSecrets.name], set: { ...encrypted, updatedAt: new Date() } }).returning();
        reportSaved(null, "user");
        return c.json({ id: row!.id, name: row!.name, hint: row!.hint, scope }, 201);
      }
      const [row] = await db(c, ctx).insert(secrets).values({ ownerId: actor(c), organizationId: null, name: body.name, ...encrypted })
        .onConflictDoUpdate({ target: secrets.name, targetWhere: isNull(secrets.organizationId), set: { ...encrypted, updatedAt: new Date() } }).returning();
      reportSaved(null, "org");
      return c.json({ id: row!.id, name: row!.name, hint: row!.hint, scope }, 201);
    })
    .delete("/:id", async (c) => {
      const [own] = await db(c, ctx).delete(userSecrets).where(and(eq(userSecrets.id, c.req.param("id")), eq(userSecrets.userId, actor(c)))).returning({ id: userSecrets.id });
      if (own) return c.json({ ok: true });
      await db(c, ctx).delete(secrets).where(and(eq(secrets.id, c.req.param("id")), isNull(secrets.organizationId)));
      return c.json({ ok: true });
    });
}
