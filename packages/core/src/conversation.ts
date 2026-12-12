/**
 * How a follow-up prompt is built, and when a live session should stay
 * open after a turn. Shared by the server orchestrator and the local
 * runner so the two cannot drift.
 */

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AgentRunPromptInput {
  cli: string;
  /**
   * The user-typed (or queued) message for this run. Empty on a fresh
   * stage run, in which case the agent receives the stage prompt alone.
   */
  followUp: string | null;
  stagePrompt: string;
  /**
   * True when this run resumes a CLI session that still holds the
   * conversation. The follow-up is then the whole prompt: the tool
   * already has everything that came before.
   */
  resume: boolean;
  /** Prior turns, already compacted, for a run that cannot resume. */
  compacted?: string;
  /** Judge runs keep their own prompt and never take a compacted history. */
  role?: string;
  /**
   * True when the resumed session was carried in from another stage of
   * the card: the tool holds the conversation so far, but has never
   * been given this stage's instructions. A follow-up then travels
   * with the stage prompt in front of it, and with no compacted
   * history, which the session already has in full.
   */
  carried?: boolean;
}

/**
 * Tools that cannot continue a previous CLI session. A follow-up on
 * these starts cold, so it needs the stage prompt and any compacted
 * history rather than the user's latest line alone.
 */
export function forgetsBetweenRuns(cli: string): boolean {
  return cli === "pool" || cli === "dsh";
}

/**
 * Tools that print one final message after the process exits, and
 * nothing before it. A live pane that shows "Waiting for output..."
 * for these looks stalled for the length of the run.
 */
export function hasNoLiveTranscript(cli: string): boolean {
  return cli === "dsh" || cli === "fx";
}

/**
 * What the live pane says while one of those tools is still running.
 * The name is repeated because the sentence has to stand alone under
 * the thinking orb, with no heading beside it.
 */
export function quietRunMessage(label: string): string {
  return `${label} does not output messages while it is processing the prompt. ${label} prints one final message when the run ends.`;
}

/**
 * Whether a live stdin session should stay open after a finished turn,
 * waiting for the user to keep talking.
 *
 * Only a successful turn, only ordinary work, and only where a person
 * is who the card waits for next: a manual stage, or a session, which
 * is a conversation and nothing else. An automatic stage must finish
 * so its gate can run, a failed turn has nothing left to wait for, a
 * judge is not a conversation, and a rebase run's finish is what
 * triggers the push, so holding it open would delay the publish it
 * exists for. idleSec 0 disables the hold.
 *
 * `session` matters because a session's runs name the pipeline's first
 * stage only as bookkeeping. Read from that stage's gate, a session on
 * a pipeline that opens with an automatic stage closed its agent after
 * every answer, and each reply to it started a new run.
 */
export function shouldHoldLiveSession(input: {
  ok: boolean;
  role: string;
  gateType: string;
  idleSec: number;
  /** The card is a session (see isSessionCard on the server). */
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
 * How long a held session waits for the next message, in seconds.
 *
 * A configured value wins. Otherwise it follows what the wait costs: a
 * process on the person's own machine (the local process driver, or a
 * Docker container) is free to keep, so it waits half an hour, long
 * enough that a reply after reading what the agent wrote reaches the
 * same process. A hosted sandbox stays awake, and billed, for as long
 * as a process in it is held, so it keeps the short wait and the next
 * message resumes the session in a new run instead.
 */
export function liveIdleSeconds(input: { configured?: number | undefined; provider: string }): number {
  if (input.configured !== undefined) return input.configured;
  return input.provider === "local-process" || input.provider === "docker" ? LOCAL_LIVE_IDLE_SEC : HOSTED_LIVE_IDLE_SEC;
}

/** How long a hosted planner waits between turns: short, because the swarm's machine bills while it does. */
export const HOSTED_PLANNER_HOLD_SEC = 180;

/**
 * How long a held planner waits for the next report or message, in
 * seconds. The same rule as liveIdleSeconds, for the same reason: on
 * the person's own machine the wait costs nothing, and a worker takes
 * far longer than three minutes, so a local planner waits half an hour
 * and is usually still there when its workers report.
 */
export function plannerHoldSeconds(input: { configured?: number | undefined; provider: string }): number {
  if (input.configured !== undefined) return input.configured;
  return input.provider === "local-process" || input.provider === "docker" ? LOCAL_LIVE_IDLE_SEC : HOSTED_PLANNER_HOLD_SEC;
}

/**
 * Whether a swarm planner's live session stays open after a finished
 * turn, so the next report from a worker, and the next message from a
 * person, reach the same process instead of starting a run.
 *
 * Only while there is somebody to wait for: the swarm is running and a
 * leaf is assigned or being worked. A held process keeps the swarm's
 * machine awake, and the machine bills for every minute of it, so a
 * planner whose swarm is paused on a question, or has no worker left,
 * closes and the next wake starts a run the ordinary way. A failed
 * turn has nothing to wait for. idleSec 0 disables the hold.
 */
export function shouldHoldPlannerSession(input: {
  ok: boolean;
  swarmStatus: string;
  leavesInProgress: number;
  idleSec: number;
}): boolean {
  return input.ok && input.swarmStatus === "running" && input.leavesInProgress > 0 && input.idleSec > 0;
}

/** What continuedRunIds reads off a run. */
export interface ConversationRun {
  id: string;
  role?: string | null;
  prompt?: string | null;
  agentProfileId: string;
  cliSessionId?: string | null;
}

/**
 * The runs that are the next message of a conversation rather than the
 * start of one: a person's follow-up, answered by the agent that was
 * already talking, in the session the run before it left.
 *
 * A held agent closes after its idle window and the next message
 * reopens the session in a new run. That run is bookkeeping. Drawn as
 * a run of its own, with a header and the sandbox's boot lines, it made
 * every late reply look like the agent had been restarted, which is
 * what the person was told would not happen. A console draws these
 * runs as more of the exchange above them.
 *
 * `runs` are one card's, oldest first. Judges are skipped as "the run
 * before", since their sessions are the gate's and never continued. A
 * run with no follow-up (a stage's own start) is a new piece of work
 * and keeps its header, and so does one answered by a different agent.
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
 * A run's events with its boot steps taken out, for a run that
 * continues a conversation: "Starting sandbox." and "Agent started."
 * under a reply are the restart the person should not have to see.
 * While the run is still coming up (`settled` false) a trailing run of
 * steps stays, because it is the only sign that anything is happening.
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
 * The prompt an agent process actually receives.
 *
 * A fresh stage run (no follow-up) is the stage prompt. A resumed
 * session is the follow-up alone, unless the session came from another
 * stage, which gets this stage's prompt first. Everything else (a tool that forgets
 * between runs, a lost session, a first message with no session id)
 * gets the stage prompt, then a compacted history when one exists,
 * then the user's latest message.
 */
export function agentRunPrompt(input: AgentRunPromptInput): string {
  const followUp = input.followUp?.trim() ? input.followUp : null;
  if (!followUp) return input.stagePrompt;
  // Judge and rebase prompts are complete instructions of their own.
  // Prepending the stage prompt would tell the agent to do the stage's
  // work again, and a cold-session rebase run that obeyed would push a
  // stage's worth of new code onto a pull request nobody asked to grow.
  if (input.role === "judge" || input.role === "rebase") return followUp;
  if (input.resume && !forgetsBetweenRuns(input.cli)) {
    if (!input.carried) return followUp;
    // The session knows the card and not this stage: the stage's
    // instructions first, then what the person said about them.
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
 * Packs prior turns into a short transcript for a cold follow-up.
 *
 * Newest turns are kept first. When the budget is exceeded, the oldest
 * are dropped, and a single oversize turn is trimmed from the front so
 * the latest words (the ones the next agent needs) survive. Empty when
 * there is nothing to carry.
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
      // Trim the oldest surviving line from the front: the tail is the
      // latest words, which is what the next prompt needs.
      kept.unshift(`${line.slice(0, Math.max(0, remaining - 3))}...`);
    }
    break;
  }
  return kept.join("\n");
}

function collapseSpace(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}
