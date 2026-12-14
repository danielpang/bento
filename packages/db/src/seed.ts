import { DEFAULT_AGENTS, DEFAULT_STAGES, MODEL_GUIDANCE, SWARM_AGENTS } from "@bento/core";
import { eq } from "drizzle-orm";
import type { Db } from "./client.js";
import { agentProfiles, pipelines, stages } from "./schema/index.js";

const SEED_CLI = "claude-code" as const;
const SEED_MODEL = MODEL_GUIDANCE.find((tool) => tool.cli === SEED_CLI)?.defaultModel ?? "claude-sonnet-5";

/**
 * Seeds the default pipeline with an agent per stage. Agents are matched by
 * name, so a second project reuses them.
 */
export async function seedDefaultPipeline(
  db: Db,
  projectId: string,
  owner?: { ownerId: string; organizationId: string | null },
): Promise<string> {
  const [pipeline] = await db
    .insert(pipelines)
    .values({ projectId, name: "Default", isDefault: true })
    .returning({ id: pipelines.id });
  if (!pipeline) throw new Error("failed to create default pipeline");

  const agents = owner ? await ensureDefaultAgents(db, owner) : new Map<string, string>();

  await db.insert(stages).values(
    DEFAULT_STAGES.map((stage, i) => ({
      pipelineId: pipeline.id,
      position: i,
      name: stage.name,
      slug: stage.slug,
      description: stage.description,
      gateType: stage.gateType,
      gateCriteria: stage.gateCriteria as unknown[],
      createPr: stage.createPr,
      ...(agents.has(stage.slug) ? { defaultAgentProfileId: agents.get(stage.slug)! } : {}),
    })),
  );

  return pipeline.id;
}

/** Default agents by stage slug, matched on name so none is duplicated. */
async function ensureDefaultAgents(
  db: Db,
  owner: { ownerId: string; organizationId: string | null },
): Promise<Map<string, string>> {
  const existing = await db.select().from(agentProfiles).where(eq(agentProfiles.ownerId, owner.ownerId));
  const byName = new Map(existing.map((profile) => [profile.name, profile.id]));

  const missing = DEFAULT_AGENTS.filter((agent) => !byName.has(agent.name));
  if (missing.length > 0) {
    const created = await db
      .insert(agentProfiles)
      .values(
        missing.map((agent) => ({
          ownerId: owner.ownerId,
          organizationId: owner.organizationId,
          name: agent.name,
          cli: SEED_CLI,
          model: SEED_MODEL,
          skill: agent.skill,
        })),
      )
      .returning({ id: agentProfiles.id, name: agentProfiles.name });
    for (const profile of created) byName.set(profile.name, profile.id);
  }

  const bySlug = new Map<string, string>();
  for (const agent of DEFAULT_AGENTS) {
    const id = byName.get(agent.name);
    if (id) bySlug.set(agent.stageSlug, id);
  }
  return bySlug;
}

/** A swarm's planner and worker agents, by role. Matched on name. */
export async function ensureSwarmAgents(
  db: Db,
  owner: { ownerId: string; organizationId: string | null },
): Promise<{ planner: string | null; worker: string | null }> {
  const existing = await db.select().from(agentProfiles).where(eq(agentProfiles.ownerId, owner.ownerId));
  const byName = new Map(existing.map((profile) => [profile.name, profile.id]));

  const missing = SWARM_AGENTS.filter((agent) => !byName.has(agent.name));
  if (missing.length > 0) {
    const created = await db
      .insert(agentProfiles)
      .values(
        missing.map((agent) => ({
          ownerId: owner.ownerId,
          organizationId: owner.organizationId,
          name: agent.name,
          cli: SEED_CLI,
          model: SEED_MODEL,
          skill: agent.skill,
        })),
      )
      .returning({ id: agentProfiles.id, name: agentProfiles.name });
    for (const profile of created) byName.set(profile.name, profile.id);
  }

  const byRole = new Map<string, string>();
  for (const agent of SWARM_AGENTS) {
    const id = byName.get(agent.name);
    if (id) byRole.set(agent.role, id);
  }
  return { planner: byRole.get("planner") ?? null, worker: byRole.get("worker") ?? null };
}
