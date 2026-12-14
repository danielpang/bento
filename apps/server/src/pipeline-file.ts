import { z } from "zod";
import { gateCriteria, gateType } from "@bento/core";
import { agentEntry } from "./agent-file.js";
import { firstZodProblem, parseYamlDocument, writeYamlDocument } from "./yaml-file.js";

/**
 * A project's pipeline as one YAML document. Agents are referenced by name,
 * because an id means nothing in the install the file lands in.
 */

const stageEntry = z.object({
  name: z.string().min(1).max(200),
  /** Identifies the stage across an import, and names its artifact file. */
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/, "a slug is lower case letters, numbers and dashes"),
  description: z.string().max(4000).default(""),
  gate: gateType.default("manual"),
  requirements: gateCriteria.default([]),
  /**
   * Omitted keeps a matched stage as it is, and a new one gets the column's
   * default (on). Not defaulted here, or an import would switch matched
   * stages on.
   */
  createPr: z.boolean().optional(),
  agent: z.string().max(200).nullish(),
});

const repositoryEntry = z.object({
  name: z.string().min(1).max(64),
  setup: z.string().max(4000).nullish(),
  test: z.string().max(4000).nullish(),
});

export const pipelineFile = z.object({
  /** Refused, not guessed at: a later version may describe stages this one drops. */
  version: z.literal(1).default(1),
  pipeline: z.object({
    name: z.string().min(1).max(200).default("Default"),
    stages: z.array(stageEntry).min(1).max(50),
  }),
  agents: z.array(agentEntry).max(50).default([]),
  /** Optional, matched by name: commands for a checkout not here do not apply. */
  repositories: z.array(repositoryEntry).max(20).default([]),
});

export type PipelineFile = z.infer<typeof pipelineFile>;

export function parsePipelineFile(text: string): { data: PipelineFile } | { error: string } {
  const raw = parseYamlDocument(text);
  if ("error" in raw) return raw;
  const parsed = pipelineFile.safeParse(raw.data);
  if (!parsed.success) return { error: firstZodProblem(parsed.error.issues) };
  // Slugs identify stages, so duplicates would make the result order
  // dependent.
  const slugs = new Set<string>();
  for (const stage of parsed.data.pipeline.stages) {
    if (slugs.has(stage.slug)) return { error: `two stages share the slug "${stage.slug}"` };
    slugs.add(stage.slug);
  }
  // Every named agent must be defined, or the stage arrives with nothing
  // assigned.
  const names = new Set(parsed.data.agents.map((agent) => agent.name));
  for (const stage of parsed.data.pipeline.stages) {
    if (stage.agent && !names.has(stage.agent)) {
      return { error: `stage "${stage.slug}" names the agent "${stage.agent}", which the file does not define` };
    }
  }
  return { data: parsed.data };
}

/** Serialises, with the long skills as readable block scalars. */
export function writePipelineFile(data: PipelineFile): string {
  return writeYamlDocument(data);
}
