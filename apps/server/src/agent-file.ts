import { z } from "zod";
import { agentCli } from "@bento/core";
import { firstZodProblem, parseYamlDocument, writeYamlDocument } from "./yaml-file.js";

/**
 * The named agents as a file: the pipeline file's agent list without the
 * stages. Matched by name on import, because an id means nothing in another
 * install.
 */

export const agentEntry = z.object({
  name: z.string().min(1).max(200),
  tool: agentCli,
  model: z.string().min(1).max(200),
  skill: z.string().max(20000).nullish().default(null),
  extraArgs: z.array(z.string()).default([]),
});

export type AgentEntry = z.infer<typeof agentEntry>;

export const agentFile = z.object({
  /**
   * Refused, not guessed at: a file from a later Bento may describe fields
   * this one would silently drop.
   */
  version: z.literal(1).default(1),
  /**
   * Higher than the pipeline file's 50, because a roster can be larger than
   * the stages pointing at it, and export writes the whole list.
   */
  agents: z.array(agentEntry).max(200).default([]),
});

export type AgentFile = z.infer<typeof agentFile>;

export function parseAgentFile(text: string): { data: AgentFile } | { error: string } {
  const raw = parseYamlDocument(text);
  if ("error" in raw) return raw;
  const parsed = agentFile.safeParse(raw.data);
  if (!parsed.success) return { error: firstZodProblem(parsed.error.issues) };
  const names = new Set<string>();
  for (const agent of parsed.data.agents) {
    if (names.has(agent.name)) return { error: `two agents share the name "${agent.name}"` };
    names.add(agent.name);
  }
  return { data: parsed.data };
}

/** Serialises, with the long skills as readable block scalars. */
export function writeAgentFile(data: AgentFile): string {
  return writeYamlDocument(data);
}
