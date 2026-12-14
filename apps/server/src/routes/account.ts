import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { user } from "@bento/db";
import type { AppContext } from "../context.js";
import { actor } from "../middleware/actor.js";
import { tenantDb as db } from "../middleware/tenant.js";

const patchOnboarding = z.object({ walkthrough: z.boolean() });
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
        .select({ walkthrough: user.onboardingWalkthrough })
        .from(user)
        .where(eq(user.id, actor(c)))
        .limit(1);
      return c.json({ walkthrough: row?.walkthrough ?? false });
    })
    /** Off when it is skipped or finished; on again from Settings, Account. */
    .patch("/onboarding", zValidator("json", patchOnboarding), async (c) => {
      const { walkthrough } = c.req.valid("json");
      const [row] = await db(c, ctx)
        .update(user)
        .set({ onboardingWalkthrough: walkthrough, updatedAt: new Date() })
        .where(eq(user.id, actor(c)))
        .returning({ walkthrough: user.onboardingWalkthrough });
      if (!row) return c.json({ error: "not found" }, 404);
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
