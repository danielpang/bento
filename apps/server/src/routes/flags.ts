import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { user } from "@bento/db";
import type { AppContext } from "../context.js";
import { betaFeaturesState, getBetaTester } from "../feature-flags.js";
import { actor, actorMiddleware } from "../middleware/actor.js";
import { swarmAccessFor } from "../swarm-access.js";

/**
 * The acting user's beta state, the hosted switch behind it (`betaFeatures`),
 * and whether swarms open or show the waitlist. The actor middleware is the
 * whole check.
 */
export function flagRoutes(ctx: AppContext) {
  return new Hono()
    .use("*", actorMiddleware(ctx))
    .get("/", async (c) => {
      const [betaFeatures, beta, swarms, waitlist] = await Promise.all([
        betaFeaturesState(ctx, c),
        getBetaTester(ctx, c),
        swarmAccessFor(ctx, actor(c)),
        ctx.db.select({ at: user.swarmWaitlistRequestedAt }).from(user).where(eq(user.id, actor(c))).limit(1),
      ]);
      return c.json({
        betaTesters: beta !== null,
        swarms,
        ...(swarms === "waitlist" ? { swarmWaitlistJoined: Boolean(waitlist[0]?.at) } : {}),
        ...(betaFeatures ? { betaFeatures } : {}),
      });
    });
}
