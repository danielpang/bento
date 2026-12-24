import { Hono } from "hono";
import type { AppContext } from "../context.js";
import { hasBetaFeatures } from "../feature-flags.js";
import { actorMiddleware } from "../middleware/actor.js";

/** Whether beta features are on. `swarms` is always open; the field is kept for the desktop app. */
export function flagRoutes(ctx: AppContext) {
  return new Hono()
    .use("*", actorMiddleware(ctx))
    .get("/", (c) => c.json({ betaTesters: hasBetaFeatures(ctx), swarms: "open" }));
}
