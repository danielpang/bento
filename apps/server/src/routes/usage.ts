import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { visibleProjectFilter } from "../access.js";
import type { AppContext } from "../context.js";
import { tenantDb as db } from "../middleware/tenant.js";
import { resolveUsageWindow, usageSummary } from "../usage-summary.js";

/** Counts of what the caller started in a window, over the projects they can see. */
export function usageRoutes(ctx: AppContext) {
  return new Hono().get(
    "/",
    zValidator("query", z.object({ from: z.string().optional(), to: z.string().optional() })),
    async (c) => {
      const window = resolveUsageWindow(c.req.valid("query"));
      if ("error" in window) return c.json({ error: window.error }, 400);
      const visible = await visibleProjectFilter(ctx, c);
      return c.json(await usageSummary(db(c, ctx), visible, window.from, window.to));
    },
  );
}
