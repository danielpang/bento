/** Follow-up prompts and live session holds, shared by server and local runner. */

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AgentRunPromptInput {
  cli: string;
  /** Empty on a fresh stage run, which gets the stage prompt alone. */
  followUp: string | null;
  stagePrompt: string;
  /** True when resuming a CLI session: the follow-up is then the whole prompt. */
  resume: boolean;
  /** Prior turns, already compacted, for a run that cannot resume. */
  compacted?: string;
  /** Judge runs keep their own prompt and never take a compacted history. */
  role?: string;
  /**
   * True when the resumed session came from another stage: the stage prompt
   * goes before the follow-up, with no compacted history.
   */
  carried?: boolean;
}

/** Tools that cannot resume a CLI session, so a follow-up starts cold. */
export function forgetsBetweenRuns(cli: string): boolean {
  return cli === "pool" || cli === "dsh";
}

/**
 * Tools that resume a session on whatever model the command names, so a
 * switch of model keeps the conversation. Each passes its model on resume.
 */
export function switchesModelInSession(cli: string): boolean {
  return cli === "claude-code" || cli === "codex" || cli === "opencode" || cli === "pi";
}

/**
 * Whether a session on one model can be resumed on another. Only within one
 * provider: a session's history carries provider-specific parts (reasoning
 * signatures, encrypted reasoning) another provider refuses. The provider is
 * read from the model's prefix (`ollama/`, `openrouter/`, `anthropic/`), so
 * two models of one provider spelled differently start fresh, which is safe.
 */
export function resumesOnModel(cli: string, from: string, to: string): boolean {
  if (from === to) return true;
  const provider = (model: string) => (model.includes("/") ? model.slice(0, model.indexOf("/")) : "");
  return switchesModelInSession(cli) && provider(from) === provider(to);
}

/** Tools that print one final message after the process exits, nothing before. */
export function hasNoLiveTranscript(cli: string): boolean {
  return cli === "dsh" || cli === "fx";
}

/** The live pane's line for those tools. Names the tool: no heading sits beside it. */
export function quietRunMessage(label: string): string {
  return `${label} does not output messages while it is processing the prompt. ${label} prints one final message when the run ends.`;
}

/**
 * Whether a live session stays open after a turn: only a successful turn of
 * ordinary work on a manual stage or a session card. An automatic stage must
 * finish for its gate, and a rebase run's finish triggers the push. idleSec 0
 * disables.
 */
export function shouldHoldLiveSession(input: {
  ok: boolean;
  role: string;
  gateType: string;
  idleSec: number;
  session?: boolean;
}): boolean {
  const waitsForAPerson = input.session === true || input.gateType === "manual";
  return input.ok && input.role === "stage" && waitsForAPerson && input.idleSec > 0;
}

/** How long a held session waits on a machine that costs nothing to keep awake. */
export const LOCAL_LIVE_IDLE_SEC = 30 * 60;
/** How long it waits in a hosted sandbox, which bills for every minute it is awake. */
export const HOSTED_LIVE_IDLE_SEC = 90;

/**
 * Seconds a held session waits. A configured value wins. Else long where the
 * machine is free (local process, Docker) and short in a hosted sandbox,
 * which bills while held.
 */
export function liveIdleSeconds(input: { configured?: number | undefined; provider: string }): number {
  if (input.configured !== undefined) return input.configured;
  return input.provider === "local-process" || input.provider === "docker" ? LOCAL_LIVE_IDLE_SEC : HOSTED_LIVE_IDLE_SEC;
}

/** How long a hosted planner waits between turns: short, because the swarm's machine bills while it does. */
export const HOSTED_PLANNER_HOLD_SEC = 180;

/** Seconds a held planner waits, by the same rule as liveIdleSeconds. */
export function plannerHoldSeconds(input: { configured?: number | undefined; provider: string }): number {
  if (input.configured !== undefined) return input.configured;
  return input.provider === "local-process" || input.provider === "docker" ? LOCAL_LIVE_IDLE_SEC : HOSTED_PLANNER_HOLD_SEC;
}

/**
 * Whether a planner's live session stays open after a turn: only while the
 * swarm runs and a leaf is assigned or working, since a held process keeps
 * the machine billing. idleSec 0 disables.
 */
export function shouldHoldPlannerSession(input: {
  ok: boolean;
  swarmStatus: string;
  leavesInProgress: number;
  idleSec: number;
}): boolean {
  return input.ok && input.swarmStatus === "running" && input.leavesInProgress > 0 && input.idleSec > 0;
}

export interface ConversationRun {
  id: string;
  role?: string | null;
  prompt?: string | null;
  agentProfileId: string;
  cliSessionId?: string | null;
}

/**
 * Runs that continue a conversation: a follow-up answered by the same agent
 * in the previous run's session. `runs` are one card's, oldest first. Judges
 * never count as the run before.
 */
export function continuedRunIds(runs: readonly ConversationRun[]): Set<string> {
  const continued = new Set<string>();
  let previous: ConversationRun | undefined;
  for (const run of runs) {
    if (run.role === "judge") continue;
    const followUp = (run.role ?? "stage") === "stage" && Boolean(run.prompt?.trim());
    if (followUp && previous && previous.agentProfileId === run.agentProfileId && previous.cliSessionId) {
      continued.add(run.id);
    }
    previous = run;
  }
  return continued;
}

/**
 * Drops boot steps from a continued run. While it is still coming up
 * (`settled` false) trailing steps stay as the only sign of life.
 */
export function withoutBootSteps<T extends { type: string; progress?: boolean | undefined }>(
  events: readonly T[],
  settled: boolean,
): T[] {
  const isStep = (event: T) => event.type === "message" && event.progress === true;
  let keepFrom = events.length;
  if (!settled) while (keepFrom > 0 && isStep(events[keepFrom - 1]!)) keepFrom -= 1;
  return events.filter((event, index) => !isStep(event) || index >= keepFrom);
}

/**
 * Fresh stage run: the stage prompt. Resumed session: the follow-up alone,
 * after the stage prompt if carried from another stage. Otherwise stage
 * prompt, compacted history, then the latest message.
 */
export function agentRunPrompt(input: AgentRunPromptInput): string {
  const followUp = input.followUp?.trim() ? input.followUp : null;
  if (!followUp) return input.stagePrompt;
  // Judge and rebase prompts are complete: the stage prompt would repeat the
  // stage's work.
  if (input.role === "judge" || input.role === "rebase") return followUp;
  if (input.resume && !forgetsBetweenRuns(input.cli)) {
    if (!input.carried) return followUp;
    // The session knows the card, not this stage: stage instructions first.
    return [input.stagePrompt, "", "User follow-up:", followUp].join("\n");
  }

  const parts = [input.stagePrompt];
  const compacted = input.compacted?.trim();
  if (compacted) {
    parts.push("", "Previous conversation on this card, compacted:", compacted);
  }
  parts.push("", "User follow-up:", followUp);
  return parts.join("\n");
}

/** Soft cap so a long card cannot blow the next run's context window. */
export const COMPACT_TRANSCRIPT_BUDGET = 12_000;

/**
 * Packs prior turns for a cold follow-up, newest first. Past the budget the
 * oldest drop, and an oversize turn is trimmed from the front.
 */
export function compactTranscript(
  turns: ConversationTurn[],
  budget: number = COMPACT_TRANSCRIPT_BUDGET,
): string {
  const lines: string[] = [];
  for (const turn of turns) {
    const text = turn.text.trim();
    if (!text) continue;
    const label = turn.role === "user" ? "you" : "agent";
    lines.push(`${label}: ${collapseSpace(text)}`);
  }
  if (lines.length === 0) return "";

  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost <= budget) {
      kept.unshift(line);
      used += cost;
      continue;
    }
    const remaining = budget - used - (kept.length > 0 ? 1 : 0);
    if (remaining > 24) {
      // Trim from the front: the tail is the latest words.
      kept.unshift(`${line.slice(0, Math.max(0, remaining - 3))}...`);
    }
    break;
  }
  return kept.join("\n");
}

function collapseSpace(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}
