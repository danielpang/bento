import { eq, inArray } from "drizzle-orm";
import { gateCriteria, type AgentCli } from "@bento/core";
import { agentProfiles, stages, type Db } from "@bento/db";
import { toolchainBinaries, type AgentBinary } from "@bento/sandbox";

/**
 * The agent binaries a card's pipeline uses, for a Modal image (cached per
 * set, and the only source of a later stage's agent on a locked network). Not
 * what a sprite run waits for. Includes gate judges and always `runCli`.
 */
export async function pipelineAgentBinaries(
  db: Db,
  input: { pipelineId: string; runCli: AgentCli },
): Promise<AgentBinary[]> {
  const pipelineStages = await db
    .select({ defaultAgentProfileId: stages.defaultAgentProfileId, gateCriteria: stages.gateCriteria })
    .from(stages)
    .where(eq(stages.pipelineId, input.pipelineId));

  const profileIds = new Set<string>();
  for (const stage of pipelineStages) {
    if (stage.defaultAgentProfileId) profileIds.add(stage.defaultAgentProfileId);
    // A gate's judge is an agent named nowhere else. Criteria are parsed, not
    // trusted: an unknown shape contributes nothing.
    const parsed = gateCriteria.safeParse(stage.gateCriteria);
    if (!parsed.success) continue;
    for (const criterion of parsed.data) {
      if (criterion.type === "agent_judge") profileIds.add(criterion.agentProfileId);
    }
  }

  const clis: AgentCli[] = [input.runCli];
  if (profileIds.size > 0) {
    const profiles = await db
      .select({ cli: agentProfiles.cli })
      .from(agentProfiles)
      .where(inArray(agentProfiles.id, [...profileIds]));
    for (const profile of profiles) clis.push(profile.cli);
  }
  return toolchainBinaries(clis);
}
