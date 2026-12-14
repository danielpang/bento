import type { LeafReview, NodeType, SwarmStatus, TaskAttention, TaskStatus } from "./types.js";

/** A reported leaf's badge, by where its review stands. The terminal uses the same words. */
export function reviewWords(review: LeafReview | null): string {
  if (review === "reviewing") return "planner reviewing";
  if (review === "restarting") return "planner restarting";
  if (review === "stopped") return "planner stopped";
  if (review === "undecided") return "not reviewed";
  return "waiting for review";
}

export function reviewNextStep(review: LeafReview | null): string {
  if (review === "reviewing") return "The worker finished. The planner is reviewing its report and will accept it or send it back.";
  if (review === "restarting") {
    return "The worker finished. The planner stopped before it could review the report, and Bento is restarting it.";
  }
  if (review === "stopped") {
    return "The worker finished. The planner was stopped before deciding on this report, so the report goes to the planner the next time it starts.";
  }
  if (review === "undecided") {
    return "The worker finished. The planner was handed its report several times and never decided. Mark it done, retry it, or cancel it.";
  }
  return "The worker finished. Its report is waiting for the planner, which reviews it as soon as it is free.";
}

/**
 * Every status resolves to one of five hues: running, succeeded, failed,
 * attention, idle. Attention is painted over the status, never instead of it.
 */
export type Tone = "running" | "succeeded" | "failed" | "gated" | "idle";

const BUDGET_LIMIT_LABEL = "Budget limit reached";
const BUDGET_LIMIT_WARNING = "This swarm has reached its budget limit. Raise the limit to start more agents. Work already committed stays on the branch.";
const TIME_LIMIT_WARNING = "This swarm reached its time limit. Work already committed stays on the branch. Raise the limit to continue.";
const AGENT_HOURS_WARNING = "This team has used all of its agent hours. New agents will start when more hours are available.";

/** A task's own status as one of the five hues. Attention is not consulted. */
export function taskTone(status: TaskStatus): Tone {
  switch (status) {
    case "assigned":
    case "working":
    // Landed is merged but not finished: only `done` is green.
    case "landed":
      return "running";
    case "done":
      return "succeeded";
    case "failed":
      return "failed";
    case "blocked":
      return "gated";
    default:
      return "idle";
  }
}

export function swarmTone(status: SwarmStatus): Tone {
  switch (status) {
    case "planning":
    case "running":
      return "running";
    case "done":
      return "succeeded";
    case "failed":
      return "failed";
    // Paused, holding a question, and out of budget all need a person.
    case "paused":
    case "waiting":
    case "budget_exhausted":
    case "timed_out":
      return "gated";
    default:
      return "idle";
  }
}

export function swarmWords(status: SwarmStatus): string {
  switch (status) {
    case "planning":
      return "planning";
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "waiting":
      return "waiting for you";
    case "done":
      return "done";
    case "stopped":
      return "stopped";
    case "budget_exhausted":
      return BUDGET_LIMIT_LABEL;
    case "timed_out":
      return "out of time";
    case "failed":
      return "failed";
    default:
      return status;
  }
}

export function taskWords(status: TaskStatus): string {
  switch (status) {
    case "open":
      return "open";
    case "assigned":
      return "assigned";
    case "working":
      return "working";
    case "landed":
      return "waiting to merge";
    case "done":
      return "done";
    case "blocked":
      return "blocked";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return status;
  }
}

/**
 * "working" is only an agent in a sandbox now; anything not picked up is
 * pending. A failed plan is stalled: a retry below can still move it.
 */
export function diagramTaskWords(
  status: TaskStatus,
  nodeType: NodeType,
  agentActive = false,
  landing: "waiting" | "failed" | "review" | null = null,
  review: LeafReview | null = null,
): string {
  // An active agent is working whatever the row says: a resolver keeps the
  // leaf landed, a subplanner keeps a plan failed.
  if (agentActive) return "working";
  // Accepted is not pending: it is in the merge queue or failed to land.
  if (landing === "failed") return "merge failed";
  if (landing === "waiting") return "waiting to merge";
  // Reported and not yet accepted: the planner has the report.
  if (landing === "review") return reviewWords(review);
  if (nodeType === "plan" && status === "failed") return "stalled";
  if (status === "done") return "completed";
  if (status === "open" || status === "assigned" || status === "working") return "pending";
  return taskWords(status);
}

/** Pending is idle, not running's blue. Landed stays in motion. */
export function diagramTaskTone(
  status: TaskStatus,
  nodeType: NodeType,
  agentActive = false,
  landing: "waiting" | "failed" | "review" | null = null,
  review: LeafReview | null = null,
): Tone {
  if (agentActive) return "running";
  if (landing === "failed") return "failed";
  if (landing === "waiting") return taskTone("landed");
  if (landing === "review") return review === "reviewing" ? "running" : "idle";
  if (nodeType === "plan" && status === "failed") return "gated";
  if (status === "open" || status === "assigned" || status === "working") return "idle";
  return taskTone(status);
}

/** "Still running" is printed only for an agent that has started. */
export function diagramAttentionWords(
  status: TaskStatus,
  nodeType: NodeType,
  attention: TaskAttention,
  agentActive = false,
): string | null {
  if (attention === "long_running" && !agentActive) return null;
  const words = attentionWords(attention);
  return words === diagramTaskWords(status, nodeType, agentActive) ? null : words;
}

/**
 * One sentence per reason, since each wants a different action. Null when
 * nothing asks.
 */
export function attentionWords(attention: TaskAttention): string | null {
  switch (attention) {
    case "long_running":
      return "Still running";
    case "escalated":
      return "Planner notified of long run task";
    case "question":
      return "Waiting for your answer";
    case "failed":
      return "failed";
    case "conflict":
      return "Merge conflict";
    case "budget":
      return BUDGET_LIMIT_LABEL;
    case "plan_limit":
      return "Out of Bento agent hours, enable overage billing to continue";
    default:
      return null;
  }
}

export function attentionNote(attention: TaskAttention): string | null {
  switch (attention) {
    case "long_running":
      return "The agent has been running past the warning threshold. Check worker logs to verify.";
    case "escalated":
      return "This agent is taking longer than expected. The planner has been notified. Check the logs for progress.";
    case "question":
      return "The planner is waiting for your answer before continuing.";
    case "failed":
      return "The worker failed. Retry the task to start another attempt.";
    case "conflict":
      return "This branch cannot be merged yet. An agent will try to resolve the conflict. If it conflicts again, the task will fail.";
    case "budget":
      return BUDGET_LIMIT_WARNING;
    case "plan_limit":
      return AGENT_HOURS_WARNING;
    default:
      return null;
  }
}

export function isAttention(attention: TaskAttention): boolean {
  return attention !== "none";
}

export function isSwarmOver(status: SwarmStatus): boolean {
  return status === "done" || status === "stopped" || status === "failed";
}

export function pausedWords(
  status: SwarmStatus,
  reason: "manual" | "budget" | "time_limit" | "attention" | "plan_limit" | "error" | "usage_limit" | null,
  until: string | null = null,
): string | null {
  if (status === "budget_exhausted") {
    return BUDGET_LIMIT_WARNING;
  }
  if (status === "timed_out") {
    return TIME_LIMIT_WARNING;
  }
  if (status !== "paused") return null;
  switch (reason) {
    case "plan_limit":
      return AGENT_HOURS_WARNING;
    case "budget":
      return BUDGET_LIMIT_WARNING;
    case "time_limit":
      return TIME_LIMIT_WARNING;
    case "attention":
      return "Something in this swarm is waiting on you.";
    case "error":
      return "This swarm stopped on an error. Its plan and everything that was committed are still here.";
    case "usage_limit": {
      const at = until ? new Date(until) : null;
      return at && !Number.isNaN(at.getTime())
        ? `Your agents hit their usage limit. This swarm starts again by itself at ${at.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}.`
        : "Your agents hit their usage limit. This swarm starts again by itself once it resets.";
    }
    default:
      return "This swarm is paused. Resume it to continue.";
  }
}

/** A finished swarm keeps these controls visible and disabled. */
export function canPause(status: SwarmStatus): boolean {
  return status === "planning" || status === "running" || status === "waiting";
}

/**
 * A paused swarm only. The start route refuses the two ceilings; the header
 * offers raising one instead (`ceilingAction`).
 */
export function canResume(status: SwarmStatus): boolean {
  return status === "paused";
}

/** The setting to raise for a swarm stopped by a ceiling, or null. */
export function ceilingAction(status: SwarmStatus): string | null {
  if (status === "budget_exhausted") return "Raise budget";
  if (status === "timed_out") return "Raise time limit";
  return null;
}

export type TaskAction = "markDone" | "retry" | "retryLanding" | "cancel" | "split" | "add";

/**
 * Mirrors the routes: mark done is refused only on a stopped swarm; retry,
 * start over, fix forward, landing retry, cancel and split on a done or
 * stopped one; adding a task also on a failed one. Keep in step with the
 * routes' preconditions.
 */
export function taskActionRefusal(status: SwarmStatus | undefined, action: TaskAction): string | null {
  if (status === "stopped") return "This swarm was stopped, so its tasks do not change.";
  if (status === "done") {
    return action === "markDone" ? null : "This swarm is done. Add a follow up to change its work.";
  }
  if (status === "failed" && action === "add") {
    return "This swarm failed. Retry its tasks, or add a follow up to add work.";
  }
  return null;
}

/**
 * Planned and not yet started. Offered before the plan arrives: the route
 * refuses an empty tree in words.
 */
export function canStart(status: SwarmStatus): boolean {
  return status === "planning";
}

export function canStop(status: SwarmStatus): boolean {
  return !isSwarmOver(status);
}

/**
 * Every ending, and only an ending. Resume carries on with the plan; Reopen
 * adds to it.
 */
export function canReopen(status: SwarmStatus): boolean {
  return isSwarmOver(status) || status === "budget_exhausted" || status === "timed_out";
}
