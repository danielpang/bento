import { zValidator } from "@hono/zod-validator";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { skillFolder, skillInput, skillStore, type SkillStore } from "../skills.js";
import { firstZodProblem } from "../yaml-file.js";
import { isLoopbackHost } from "./settings.js";

const inFolder = zValidator("query", z.object({ folder: skillFolder }), (r, c) =>
  r.success ? undefined : c.json({ error: "say which folder the skill is in: agents or claude" }, 400),
);
const updateInput = skillInput.omit({ name: true }).extend({ version: z.string() });

/** Loopback only: skills are files on this machine. */
export const onThisMachine: MiddlewareHandler = async (c, next) => {
  if (!isLoopbackHost(c.req.url)) return c.json({ error: "not found" }, 404);
  // The JSON validator accepts a form post, which a cross-origin page can send without a preflight.
  if (c.req.method === "POST" && !/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return c.json({ error: "send JSON" }, 415);
  }
  await next();
};

/** The skills in the person's home directory. */
export function skillRoutes(ctx: AppContext, store: SkillStore = skillStore({ dataDir: ctx.env.BENTO_DATA_DIR })) {
  return new Hono()
    .use("*", onThisMachine)
    .get("/", async (c) =>
      c.json({
        skills: await store.list(),
        // A container has its own home directory, so its agents see none of these.
        reachAgents: ctx.drivers.default.provider === "local-process",
      }),
    )
    .get("/:name", inFolder, async (c) => {
      const skill = await store.read({ name: c.req.param("name"), ...c.req.valid("query") });
      return skill ? c.json(skill) : c.json({ error: "not found" }, 404);
    })
    .post(
      "/",
      zValidator("json", skillInput, (r, c) => (r.success ? undefined : c.json({ error: firstZodProblem(r.error.issues) }, 400))),
      async (c) => {
        const result = await store.create(c.req.valid("json"));
        return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result.data, 201);
      },
    )
    .put(
      "/:name",
      inFolder,
      zValidator("json", updateInput, (r, c) => (r.success ? undefined : c.json({ error: firstZodProblem(r.error.issues) }, 400))),
      async (c) => {
        const result = await store.update({ name: c.req.param("name"), ...c.req.valid("query") }, c.req.valid("json"));
        return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result.data);
      },
    )
    .delete("/:name", inFolder, async (c) => {
      const removed = await store.remove({ name: c.req.param("name"), ...c.req.valid("query") });
      return removed ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
    });
}
