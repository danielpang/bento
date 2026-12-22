import { DEFAULT_AGENTS, DEFAULT_STAGES, MODEL_GUIDANCE, SWARM_AGENTS, type AgentCli } from "@bento/core";
import { eq } from "drizzle-orm";
import type { Db } from "./client.js";
import { agentProfiles, pipelines, stages } from "./schema/index.js";

export const SEED_CLI = "claude-code" as const;
export const SEED_MODEL = MODEL_GUIDANCE.find((tool) => tool.cli === SEED_CLI)?.defaultModel ?? "claude-sonnet-5";

/** The tool and model new default agents get. */
export interface SeedAgent {
  cli: AgentCli;
  model: string;
}

export interface SeedOwner {
  ownerId: string;
  organizationId: string | null;
  /** Claude Code on its default model when absent. */
  agent?: SeedAgent | undefined;
}

/**
 * Seeds the default pipeline with an agent per stage. Agents are matched by
 * name, so a second project reuses them.
 */
export async function seedDefaultPipeline(
  db: Db,
  projectId: string,
  owner?: SeedOwner,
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
  owner: SeedOwner,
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
          cli: owner.agent?.cli ?? SEED_CLI,
          model: owner.agent?.model ?? SEED_MODEL,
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
  owner: SeedOwner,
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
          cli: owner.agent?.cli ?? SEED_CLI,
          model: owner.agent?.model ?? SEED_MODEL,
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
