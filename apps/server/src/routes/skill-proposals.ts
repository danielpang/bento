import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { getAccessibleFeature } from "../access.js";
import type { AppContext } from "../context.js";
import { tenantDb as db } from "../middleware/tenant.js";
import { dismissProposedSkill, pendingSkills, saveProposedSkill } from "../orchestrator/skill-proposals.js";
import { skillInput, skillStore, type SkillStore } from "../skills.js";
import { firstZodProblem } from "../yaml-file.js";
import { onThisMachine } from "./skills.js";

const isId = (value: string) => z.string().uuid().safeParse(value).success;

/** The skills a conversation's agent suggested. Saving one writes the text the request carries, which is what the person saw. */
export function skillProposalRoutes(ctx: AppContext, store: SkillStore = skillStore({ dataDir: ctx.env.BENTO_DATA_DIR })) {
  return new Hono()
    .use("/:id/skill-proposals/*", onThisMachine)
    .get("/:id/skill-proposals", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      return feature ? c.json(await pendingSkills(db(c, ctx), feature.id)) : c.json({ error: "not found" }, 404);
    })
    .post(
      "/:id/skill-proposals/:proposalId/save",
      zValidator("json", skillInput, (r, c) => (r.success ? undefined : c.json({ error: firstZodProblem(r.error.issues) }, 400))),
      async (c) => {
        const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
        if (!feature || !isId(c.req.param("proposalId"))) return c.json({ error: "not found" }, 404);
        const result = await saveProposedSkill(db(c, ctx), store, feature.id, c.req.param("proposalId"), c.req.valid("json"));
        return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result.data);
      },
    )
    .post("/:id/skill-proposals/:proposalId/dismiss", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature || !isId(c.req.param("proposalId"))) return c.json({ error: "not found" }, 404);
      return (await dismissProposedSkill(db(c, ctx), feature.id, c.req.param("proposalId"))) ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
    });
}
