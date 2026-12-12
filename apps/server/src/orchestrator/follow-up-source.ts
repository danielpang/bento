export interface FollowUpWorkRun {
  stageId: string;
  agentProfileId: string;
  cliSessionId: string | null;
  executor: "server" | "runner";
  /** The machine the run worked in; absent or null for one on this host. */
  sandboxId?: string | null;
}

/**
 * Who answers a follow-up on this card.
 *
 * Same stage as the last work run: resume that session, so the agent
 * keeps its context. A different stage (an advance, a send-back, a
 * drag): the pipeline agent for the stage the card is in. It continues
 * the card's session when it can (`carriedSessionId`: the same agent,
 * in a machine that still holds the conversation; see sessionToCarry),
 * and starts a fresh one when it cannot.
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
