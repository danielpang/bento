/** The stored name unless empty or the email repeated, otherwise the email. */
export function actorDisplayName(
  name: string | null | undefined,
  email: string | null | undefined,
): string | null {
  const named = name?.trim() ?? "";
  const mailed = email?.trim() ?? "";
  if (named && named !== mailed) return named;
  if (mailed) return mailed;
  return null;
}

/** Who or what moved the card, in words. Generic for rows with no stored actor. */
export function historyTriggerLabel(trigger: string, actor: string | null): string {
  switch (trigger) {
    case "manual":
      return actor ? `by ${actor}` : "by a person";
    case "manual_back":
      return actor ? `sent back by ${actor}` : "sent back";
    case "gate_auto":
      return "by a gate";
    case "gate_auto_back":
      return "returned by a gate";
    case "agent_run":
      return "by an agent";
    case "linear_auto":
      return "on arrival from Linear";
    case "system":
      return "automatic";
    default:
      return trigger;
  }
}

/** Shown after a person sends a card back: the agent there does not auto-start. */
export const SEND_BACK_NOTICE = "Card moved back, please tell the agent what to do next";

/**
 * True when a person just sent the card back here and no work run has started
 * since. A gate's send-back starts the agent itself.
 */
export function needsSendBackPrompt(input: {
  status: string;
  currentStageId: string | null;
  history: { kind: string; trigger: string; at: string | Date }[];
  runs: { role?: string | null; stageId: string; queuedAt: string | Date }[];
}): boolean {
  if (input.status === "done" || input.status === "cancelled") return false;

  let latest: { trigger: string; at: number } | null = null;
  for (const event of input.history) {
    if (event.kind !== "stage_moved") continue;
    const at = Date.parse(typeof event.at === "string" ? event.at : event.at.toISOString());
    if (Number.isNaN(at)) continue;
    if (!latest || at >= latest.at) latest = { trigger: event.trigger, at };
  }
  if (!latest || latest.trigger !== "manual_back") return false;
  const movedAt = latest.at;

  return !input.runs.some((run) => {
    // Only real work answers the prompt, not a judge or rebase. Older
    // payloads omit role and are work.
    if (run.role === "judge" || run.role === "rebase") return false;
    if (input.currentStageId && run.stageId !== input.currentStageId) return false;
    const queued = Date.parse(typeof run.queuedAt === "string" ? run.queuedAt : run.queuedAt.toISOString());
    return !Number.isNaN(queued) && queued >= movedAt;
  });
}
