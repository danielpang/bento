import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { CloneJobs, validateCloneUrl } from "../clone-repository.js";
import type { AppContext } from "../context.js";

/**
 * `POST /api/clones` starts cloning a remote into this machine's data folder
 * and answers at once; `GET /api/clones/:id` says how far it got. The client
 * then creates the project (or adds the repository) with the clone's path.
 * Outside the tenant transaction, because a clone can take minutes. Local
 * mode only: a shared server has no folder of its own to clone into.
 */
export function cloneRoutes(ctx: AppContext) {
  const jobs = () => (ctx.clones ??= new CloneJobs(ctx.env.BENTO_DATA_DIR));
  return new Hono()
    .post(
      "/",
      zValidator("json", z.object({ url: z.string().max(2000), name: z.string().max(64).nullish() })),
      async (c) => {
        if (ctx.env.BENTO_MODE !== "local") return c.json({ error: "not found" }, 404);
        const body = c.req.valid("json");
        const valid = validateCloneUrl(body.url);
        if ("error" in valid) return c.json({ error: valid.error }, 400);
        return c.json(await jobs().start(valid.url, body.name), 202);
      },
    )
    .get("/:id", (c) => {
      if (ctx.env.BENTO_MODE !== "local") return c.json({ error: "not found" }, 404);
      const job = jobs().get(c.req.param("id"));
      if (!job) return c.json({ error: "not found" }, 404);
      return c.json(job);
    });
}
