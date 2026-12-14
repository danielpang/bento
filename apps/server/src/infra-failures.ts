import { SANDBOX_CAPACITY_MESSAGE } from "@bento/core";
/**
 * Failures of the machinery, recognised from how a run record opens. The
 * swarm coordinator reads this to decide on a restart. Billing does not (see
 * run-fault.ts). Matches inspect only the first error line: later lines are
 * command output.
 */
export type InfraFailureMatch =
  | { kind: "prefix"; text: string }
  | { kind: "includes"; text: string }
  | { kind: "pattern"; text: string };

export type InfraFailureReason = {
  id: string;
  summary: string;
  match: InfraFailureMatch;
  except?: readonly InfraFailureMatch[];
};

/**
 * How a run record opens when the sandbox never ran the agent. Two sentences:
 * a refused start is worth a retry on the same machine, a missing machine
 * needs a new one. The executor writes them and the rules below match them.
 */
export const SANDBOX_REFUSED_AGENT_PREFIX = "The sandbox did not accept the command that starts the agent";
export const SANDBOX_GONE_AGENT_PREFIX = "The sandbox for this run no longer exists";
/**
 * How a run record opens when the sandbox stopped answering before the agent
 * launched and reapStalledRuns closed it.
 */
export const SANDBOX_STALLED_AGENT_PREFIX = "The sandbox stopped responding before the agent started";
/**
 * How a run record opens when an earlier agent of the same task was still
 * running in the machine and could not be stopped.
 */
/**
 * How a run record opens when a restart of this server ended it before its
 * agent was exec'd. Not billed, and a swarm's run is started again.
 */
export const RESTART_BEFORE_AGENT_PREFIX = "Bento restarted before the agent started";
/**
 * How a run record opens when the machine stopped while the agent was
 * working. Not billed, and a swarm starts the run again.
 */
export const SANDBOX_STOPPED_AGENT_PREFIX = "The sandbox stopped while the agent was running";
export const PREVIOUS_AGENT_RUNNING_PREFIX =
  "An agent from an earlier run of this task is still running in its sandbox and could not be stopped";
/**
 * How a run record opens when the sandbox never answered whether an earlier
 * agent was still in the machine. The listing hung, so a retry is worthwhile.
 */
export const SANDBOX_SESSION_LIST_PREFIX =
  "The sandbox did not answer when asked which agents were still running";

/**
 * How a run record reads when the swarm's machine was lost with tasks landed
 * on its branch and GitHub has no copy. Refused before any machine is made,
 * because a fresh clone would lack that work.
 */
export const SWARM_BRANCH_LOST_MESSAGE =
  "The swarm's branch was lost with its sandbox and is not on GitHub, so its landed tasks cannot be restored. Start the swarm again.";

export const INFRA_FAILURE_REASONS: readonly InfraFailureReason[] = [
  {
    id: "sandbox-capacity",
    summary: "All eligible sandbox providers were at capacity before the agent started.",
    match: { kind: "prefix", text: `sandbox provisioning failed: ${SANDBOX_CAPACITY_MESSAGE}` },
  },
  {
    id: "sandbox-unavailable",
    summary: "No sandbox provider could make the machine before the agent started.",
    match: { kind: "prefix", text: "sandbox provisioning failed: Sandbox failed to provision" },
  },
  {
    id: "sprite-driver-error",
    summary: "Fly or the Sprite driver failed while the machine was being created, before the agent started.",
    match: { kind: "pattern", text: "^sandbox provisioning failed: [A-Za-z][A-Za-z0-9]*Error(?:[^A-Za-z0-9_]|$)" },
  },
  {
    id: "sprite-not-acquired",
    summary: "Fly's control plane never handed the Sprite back.",
    match: {
      kind: "pattern",
      text: "^sandbox provisioning failed: (?:could not acquire sprite \\S+|sprite \\S+ was not created)(?:[^A-Za-z0-9_]|$)",
    },
  },
  {
    id: "sprite-exec-handshake",
    summary: "The Sprite exec connection failed before the provision command started.",
    match: {
      kind: "prefix",
      text: "sandbox provisioning failed: the sandbox exec connection failed before the command started",
    },
  },
  {
    id: "sandbox-exec-refused",
    summary: "The sandbox never accepted the command that starts the agent, so no agent ran.",
    match: { kind: "prefix", text: SANDBOX_REFUSED_AGENT_PREFIX },
  },
  {
    id: "sandbox-gone",
    summary: "The sandbox was gone when the agent was to start, so no agent ran.",
    match: { kind: "prefix", text: SANDBOX_GONE_AGENT_PREFIX },
  },
  {
    id: "sandbox-stalled",
    summary: "The sandbox stopped answering before the agent was launched, so no agent ran.",
    match: { kind: "prefix", text: SANDBOX_STALLED_AGENT_PREFIX },
  },
  {
    id: "sandbox-stopped",
    summary: "The sandbox stopped while the agent was running, so the run ended with the machine.",
    match: { kind: "prefix", text: SANDBOX_STOPPED_AGENT_PREFIX },
  },
  {
    id: "restart-before-agent",
    summary: "A restart of the server ended the run before its agent was launched, so no agent ran.",
    match: { kind: "prefix", text: RESTART_BEFORE_AGENT_PREFIX },
  },
  {
    id: "previous-agent-running",
    summary: "An earlier run's agent was still in the task's sandbox and could not be stopped, so no second agent ran.",
    match: { kind: "prefix", text: PREVIOUS_AGENT_RUNNING_PREFIX },
  },
  {
    id: "sandbox-session-list",
    summary: "The sandbox did not answer which agents were still running, so no second agent was started.",
    match: { kind: "prefix", text: SANDBOX_SESSION_LIST_PREFIX },
  },
  {
    id: "swarm-branch-lost",
    summary: "The swarm's branch was lost with its sandbox and could not be restored, so no agent ran.",
    match: { kind: "prefix", text: SWARM_BRANCH_LOST_MESSAGE },
  },
];

type CompiledReason = {
  reason: InfraFailureReason;
  test: (line: string) => boolean;
  except: ((line: string) => boolean)[];
};

export function infraFailureOpeningLine(error: string): string {
  const breakAt = error.indexOf("\n");
  return breakAt === -1 ? error : error.slice(0, breakAt);
}

function compileMatch(match: InfraFailureMatch, id: string): (line: string) => boolean {
  if (match.text === "") throw new Error(`infra failure ${id} has an empty ${match.kind}`);
  if (match.kind === "prefix") return (line) => line.startsWith(match.text);
  if (match.kind === "includes") return (line) => line.includes(match.text);
  let re: RegExp;
  try {
    re = new RegExp(match.text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`infra failure ${id} has an invalid pattern (${detail})`);
  }
  return (line) => {
    re.lastIndex = 0;
    return re.test(line);
  };
}

function compileReason(reason: InfraFailureReason): CompiledReason {
  return {
    reason,
    test: compileMatch(reason.match, reason.id),
    except: (reason.except ?? []).map((skip) => compileMatch(skip, reason.id)),
  };
}

const COMPILED_REASONS: readonly CompiledReason[] = INFRA_FAILURE_REASONS.map(compileReason);

export function infraFailureReason(
  error: string | null | undefined,
  reasons: readonly InfraFailureReason[] = INFRA_FAILURE_REASONS,
): InfraFailureReason | null {
  if (!error) return null;
  const line = infraFailureOpeningLine(error);
  const compiled = reasons === INFRA_FAILURE_REASONS ? COMPILED_REASONS : reasons.map(compileReason);
  for (const row of compiled) {
    if (!row.test(line)) continue;
    if (row.except.some((skip) => skip(line))) continue;
    return row.reason;
  }
  return null;
}
