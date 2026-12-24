import { resumesOnModel } from "@bento/core";
import { agentProfiles, type Db } from "@bento/db";
import { and, eq } from "drizzle-orm";
import type { FollowUpWorkRun } from "./conversation-run.js";

type Profile = typeof agentProfiles.$inferSelect;

export const AGENT_SWITCH_WHILE_WORKING =
  "The agent is still working. Stop it or wait for its turn to end, then send the message to the other agent.";
export const UNKNOWN_AGENT = "That agent no longer exists. Pick another one.";

/** One of the caller's own agents, the only ones a conversation may be handed to. */
export async function ownedProfile(db: Db, ownerId: string, id: string): Promise<Profile | null> {
  const [row] = await db
    .select()
    .from(agentProfiles)
    .where(and(eq(agentProfiles.id, id), eq(agentProfiles.ownerId, ownerId)))
    .limit(1);
  return row ?? null;
}

/**
 * A CLI session survives a change of agent only on the same tool, and on
 * another model only when that tool resumes onto it at the same provider.
 * Otherwise the run starts fresh on the compacted history, which is what the
 * console warns about.
 */
export function keepsSession(from: Pick<Profile, "cli" | "model">, to: Pick<Profile, "cli" | "model">): boolean {
  return from.cli === to.cli && resumesOnModel(to.cli, from.model, to.model);
}

/** The follow-up a message names its own agent for: that agent, on the same session only when it can keep it. */
export async function switchedFollowUp(db: Db, source: FollowUpWorkRun, to: Profile): Promise<FollowUpWorkRun> {
  if (source.agentProfileId === to.id) return source;
  const [from] = await db
    .select({ cli: agentProfiles.cli, model: agentProfiles.model })
    .from(agentProfiles)
    .where(eq(agentProfiles.id, source.agentProfileId))
    .limit(1);
  const keep = from !== undefined && keepsSession(from, to);
  return { ...source, agentProfileId: to.id, cliSessionId: keep ? source.cliSessionId : null };
}
