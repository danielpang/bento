export interface FollowUpWorkRun {
  stageId: string;
  agentProfileId: string;
  cliSessionId: string | null;
  executor: "server" | "runner";
  /** The machine the run worked in; absent or null for one on this host. */
  sandboxId?: string | null;
}

/**
 * Who answers a follow-up. Same stage as the last work run: resume its
 * session. Another stage: that stage's agent, continuing the card's session
 * when it can (`carriedSessionId`, see sessionToCarry).
 */
export function followUpSource(input: {
  currentStageId: string | null;
  assignedAgentProfileId: string | null;
  lastWorkRun: FollowUpWorkRun;
  /** The last run's session, when the stage's agent can continue it. */
  carriedSessionId?: string | null;
}): FollowUpWorkRun {
  const { currentStageId, assignedAgentProfileId, lastWorkRun } = input;
  if (currentStageId && lastWorkRun.stageId !== currentStageId) {
    return {
      stageId: currentStageId,
      agentProfileId: assignedAgentProfileId ?? lastWorkRun.agentProfileId,
      cliSessionId: input.carriedSessionId ?? null,
      executor: lastWorkRun.executor,
    };
  }
  return lastWorkRun;
}
