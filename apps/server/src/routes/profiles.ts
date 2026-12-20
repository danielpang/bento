import { zValidator } from "@hono/zod-validator";
import { and, asc, count, eq, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { MODEL_GUIDANCE, agentCli, checkAgentPairing } from "@bento/core";
import { agentProfiles, agentRuns, projects, stages } from "@bento/db";
import type { SandboxDriver } from "@bento/sandbox";
import { canAccessProject, getActiveOrganizationMembership } from "../access.js";
import { driverForProject } from "../orchestrator/sandbox-driver.js";
import { parseAgentFile, writeAgentFile } from "../agent-file.js";
import type { AppContext } from "../context.js";
import { actor, activeOrg } from "../middleware/actor.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { FREE_AGENT, freeModelsApply, moveDefaultAgentsToFreeModels } from "../free-models.js";
import { missingAgentTool, toolAvailability } from "../tool-availability.js";
import { upsertAgentsFromFile } from "../upsert-agents.js";

/** projects.id is a uuid. Anything else must not be sent to Postgres. */
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * No project, a non-uuid id, or one the caller cannot access all use the
 * default driver, so the route does not reveal whether a project exists. An
 * accessible project asks driverForProject.
 */
async function toolsDriver(ctx: AppContext, c: Context): Promise<SandboxDriver> {
  const projectId = c.req.query("projectId");
  if (!projectId || !PROJECT_ID.test(projectId)) return ctx.drivers.default;
  if (!(await canAccessProject(ctx, c, projectId))) return ctx.drivers.default;
  const [project] = await db(c, ctx)
    .select({ sandboxProvider: projects.sandboxProvider, ownerId: projects.ownerId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) return ctx.drivers.default;
  return driverForProject(ctx, project, actor(c));
}

const createProfile = z.object({
  name: z.string().min(1),
  cli: agentCli,
  model: z.string().min(1),
  extraArgs: z.array(z.string()).default([]),
  /** Operating instructions fed into every stage prompt this agent runs. */
  skill: z.string().max(20000).optional(),
});

/** No default on extraArgs: an empty one would clear the flags on a rename. */
const updateProfile = z
  .object({
    name: z.string().min(1).optional(),
    cli: agentCli.optional(),
    model: z.string().min(1).optional(),
    extraArgs: z.array(z.string()).optional(),
    // Nullable so a skill can be cleared, not only replaced.
    skill: z.string().max(20000).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "nothing to change" });

/**
 * Alphabetical, case-folded, id as tie break. Unordered, an update would move
 * the row to the end of the list.
 */
const byName = [sql`lower(${agentProfiles.name})`, asc(agentProfiles.id)];

export function profileRoutes(ctx: AppContext) {
  return new Hono()
    .get("/", async (c) => {
      const rows = await db(c, ctx)
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.ownerId, actor(c)))
        .orderBy(...byName);
      return c.json(rows);
    })
    /**
     * Which coding agents this deployment can start, asked of the sandbox,
     * not the server. `installed: null` means unanswered, not "no". Cached
     * for a minute: each probe costs a throwaway container.
     */
    .get("/tools", async (c) => {
      const tools = MODEL_GUIDANCE.filter((tool) => tool.cli !== "fake");
      const driver = await toolsDriver(ctx, c);
      const available = await toolAvailability(ctx, driver, tools.map((tool) => tool.binary));
      return c.json(
        tools.map((tool) => ({
          cli: tool.cli,
          label: tool.label,
          binary: tool.binary,
          installed: available ? (available[tool.binary] ?? false) : null,
          installUrl: tool.installUrl,
          installCommand: tool.installCommand,
        })),
      );
    })
    /**
     * Whether this person runs on OpenCode Zen's free models because nothing
     * else is set up, and on which tool and model.
     */
    .get("/free-models", async (c) => {
      const active = await freeModelsApply(ctx, db(c, ctx), actor(c), activeOrg(c));
      return c.json({ active, cli: FREE_AGENT.cli, model: FREE_AGENT.model });
    })
    /**
     * Setup was skipped with no provider: agents still on Bento's untouched
     * default move to Zen's free model, and opencode is installed when this
     * computer lacks it. Refused once a provider exists, so it never replaces
     * a working setup.
     */
    .post("/free-models", async (c) => {
      if (!(await freeModelsApply(ctx, db(c, ctx), actor(c), activeOrg(c)))) {
        return c.json({ error: "Agents already have a model provider to run on." }, 409);
      }
      const moved = await moveDefaultAgentsToFreeModels(db(c, ctx), actor(c));
      // A download is no reason to hold the request's transaction open.
      deferAfterCommit(c, async () => {
        await missingAgentTool(ctx, ctx.drivers.default, FREE_AGENT.cli);
      });
      return c.json({ moved, cli: FREE_AGENT.cli, model: FREE_AGENT.model });
    })
    /** Every named agent as a file: the pipeline file's agents without the stages. */
    .get("/export", async (c) => {
      const rows = await db(c, ctx)
        .select()
        .from(agentProfiles)
        .where(eq(agentProfiles.ownerId, actor(c)))
        .orderBy(...byName);
      // Written from the rows, not re-validated against the import cap, so a
      // roster too large to import can still be exported.
      return c.text(
        writeAgentFile({
          version: 1,
          agents: rows.map((agent) => ({
            name: agent.name,
            tool: agent.cli,
            model: agent.model,
            skill: agent.skill ?? null,
            extraArgs: Array.isArray(agent.extraArgs) ? agent.extraArgs : [],
          })),
        }),
        200,
        {
          "content-type": "application/yaml; charset=utf-8",
          "content-disposition": 'attachment; filename="bento-agents.yaml"',
        },
      );
    })
    /**
     * Applies an agents file, matched by name. Agents it leaves out are kept:
     * deleting one takes its recorded runs with it.
     */
    .post("/import", async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && activeOrg(c) && !membership) {
        return c.json({ error: "not found" }, 404);
      }

      const parsed = parseAgentFile(await c.req.text());
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);

      const applied = await upsertAgentsFromFile(db(c, ctx), parsed.data.agents, {
        ownerId: actor(c),
        organizationId: membership?.organizationId ?? null,
      });
      if ("error" in applied) return c.json({ error: applied.error }, 400);
      return c.json({ agents: parsed.data.agents.length });
    })
    /**
     * Refuses a pairing the tool cannot run, for a typed model or the API.
     * Only the provably impossible: the catalog trails the tools, so an
     * unknown model passes.
     */
    .post("/", zValidator("json", createProfile), async (c) => {
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && activeOrg(c) && !membership) {
        return c.json({ error: "not found" }, 404);
      }
      const body = c.req.valid("json");
      const pairing = checkAgentPairing(body.cli, body.model);
      if (pairing.status === "impossible") {
        return c.json({ error: pairing.detail, cli: body.cli, model: body.model }, 400);
      }
      const [profile] = await db(c, ctx)
        .insert(agentProfiles)
        .values({ ownerId: actor(c), organizationId: membership?.organizationId ?? null, ...body })
        .returning();
      if (!profile) return c.json({ error: "something went wrong saving the agent; try again" }, 500);
      return c.json(profile, 201);
    })
    /**
     * The pairing is checked against the merged row, so changing only the
     * model is still checked. Stages point at the agent by id, so an edit
     * reaches them all.
     */
    .patch("/:id", zValidator("json", updateProfile), async (c) => {
      const body = c.req.valid("json");
      const [existing] = await db(c, ctx)
        .select()
        .from(agentProfiles)
        .where(and(eq(agentProfiles.id, c.req.param("id")), eq(agentProfiles.ownerId, actor(c))));
      // 404 rather than 403, so a probe cannot learn whether an id exists.
      if (!existing) return c.json({ error: "not found" }, 404);

      const cli = body.cli ?? existing.cli;
      const model = body.model ?? existing.model;
      // Only a change of tool or model is judged, so a pairing saved under an
      // older rule can still be renamed.
      const pairing = cli !== existing.cli || model !== existing.model ? checkAgentPairing(cli, model) : null;
      if (pairing?.status === "impossible") {
        return c.json({ error: pairing.detail, cli, model }, 400);
      }

      const [updated] = await db(c, ctx)
        .update(agentProfiles)
        .set({ ...body, updatedAt: new Date() })
        .where(and(eq(agentProfiles.id, c.req.param("id")), eq(agentProfiles.ownerId, actor(c))))
        .returning();
      return c.json(updated);
    })
    .delete("/:id", async (c) => {
      const id = c.req.param("id");
      /** Ownership first: a 409 for runs would tell a stranger the id exists. */
      const [owned] = await db(c, ctx)
        .select({ id: agentProfiles.id })
        .from(agentProfiles)
        .where(and(eq(agentProfiles.id, id), eq(agentProfiles.ownerId, actor(c))))
        .limit(1);
      if (!owned) return c.json({ error: "not found" }, 404);

      // The stages pointing at it are released first, or the delete hits
      // their foreign key.
      await db(c, ctx)
        .update(stages)
        .set({ defaultAgentProfileId: null, updatedAt: new Date() })
        .where(eq(stages.defaultAgentProfileId, id));

      /** Counted before the delete, because the runs cascade with the agent. */
      const [used] = await db(c, ctx)
        .select({ runs: count(agentRuns.id) })
        .from(agentRuns)
        .where(eq(agentRuns.agentProfileId, id));

      const deleted = await db(c, ctx)
        .delete(agentProfiles)
        .where(and(eq(agentProfiles.id, id), eq(agentProfiles.ownerId, actor(c))))
        .returning();
      // 404 for a row nothing touched: success would say the same to "deleted
      // it" and "that is not yours".
      if (deleted.length === 0) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true, deletedRuns: Number(used?.runs ?? 0) });
    });
}
