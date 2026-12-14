import type { AgentProfile } from "@bento/api-client";

/** What each requirement means in words. The same list the web console renders. */
export const CRITERION_WORDS: Record<string, string> = {
  // Still rendered for stages built before the manual/automatic mode, but
  // never offered: the stage's mode says this now.
  manual: "A person approves",
  run_succeeded: "The agent finished",
  agent_judge: "An agent verifies the work is complete",
  pr_comments_resolved: "No unresolved review comments",
  checks_pass: "GitHub checks pass",
  command: "A command succeeds",
};

export const CRITERION_KINDS = [
  { type: "run_succeeded", label: CRITERION_WORDS.run_succeeded! },
  { type: "command", label: CRITERION_WORDS.command! },
  { type: "checks_pass", label: CRITERION_WORDS.checks_pass! },
  { type: "pr_comments_resolved", label: CRITERION_WORDS.pr_comments_resolved! },
  { type: "agent_judge", label: CRITERION_WORDS.agent_judge! },
] as const;

/** One line per requirement, for a gate check's loose shape too. */
export function describeCriterion(
  criterion: { type: string; cmd?: string | undefined; agentProfileId?: string | undefined },
  profiles: AgentProfile[] = [],
): string {
  if (criterion.type === "command") return `${CRITERION_WORDS.command}: ${criterion.cmd}`;
  if (criterion.type === "agent_judge") {
    const judge = profiles.find((p) => p.id === criterion.agentProfileId);
    return judge ? `${judge.name} verifies the work is complete` : CRITERION_WORDS.agent_judge!;
  }
  // A criterion this build does not know still gets a sentence rather than a
  // bare token.
  return CRITERION_WORDS[criterion.type] ?? `${criterion.type} (edit this requirement in the web console)`;
}
