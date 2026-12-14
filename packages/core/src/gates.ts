import { z } from "zod";

/**
 * Exit criteria for automatic stages, which advance when all pass. A legacy
 * "manual" criterion makes the stage manual whatever its mode says.
 */
export const gateCriterion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual") }),
  /** The stage's agent succeeded. An empty list on an automatic stage means this. */
  z.object({ type: z.literal("run_succeeded") }),
  /**
   * A second agent rules on the work, ending "VERDICT: COMPLETE" or "VERDICT:
   * INCOMPLETE". Judged again when newer work lands.
   */
  z.object({ type: z.literal("agent_judge"), agentProfileId: z.string().uuid() }),
  z.object({ type: z.literal("pr_comments_resolved") }),
  z.object({ type: z.literal("checks_pass") }),
  z.object({
    type: z.literal("command"),
    cmd: z.string().min(1),
    timeoutSec: z.number().int().positive().max(3600).default(600),
  }),
]);
export type GateCriterion = z.infer<typeof gateCriterion>;

export const gateCriteria = z.array(gateCriterion);
export type GateCriteria = z.infer<typeof gateCriteria>;
