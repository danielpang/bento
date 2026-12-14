import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { getAdapter, type AgentAdapter } from "@bento/agents";
import { forgetsBetweenRuns } from "@bento/core";
import { agentProfiles, agentRuns, type Db } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The session a planner run resumes: the previous planner run's, so a wake
 * continues one conversation. Only for the same agent, a tool whose session
 * record Bento can read back (`sessionRecovery`), and a session no run has
 * already failed to open.
 */
export async function plannerSessionToCarry(
  db: Db | Tx,
  input: { swarmId: string; agentProfileId: string },
): Promise<string | null> {
  const [previous] = await db
    .select({
      agentProfileId: agentRuns.agentProfileId,
      cliSessionId: agentRuns.cliSessionId,
      error: agentRuns.error,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.swarmId, input.swarmId),
        eq(agentRuns.role, "planner"),
        isNull(agentRuns.swarmTaskId),
        isNotNull(agentRuns.cliSessionId),
      ),
    )
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  if (!previous?.cliSessionId || previous.agentProfileId !== input.agentProfileId) return null;
  if (LOST_SESSION.test(previous.error ?? "")) return null;
  const [profile] = await db
    .select({ cli: agentProfiles.cli })
    .from(agentProfiles)
    .where(eq(agentProfiles.id, input.agentProfileId))
    .limit(1);
  if (!profile || forgetsBetweenRuns(profile.cli)) return null;
  return getAdapter(profile.cli).sessionRecovery ? previous.cliSessionId : null;
}

const LOST_SESSION = /No conversation found with session ID/i;

const PROBE_TIMEOUT_MS = 30_000;

/**
 * Whether the machine still holds the session file; false sends the run in
 * fresh. A probe that could not run reads as yes, so a slow exec does not
 * throw the conversation away.
 */
export async function plannerSessionStillThere(args: {
  driver: SandboxDriver;
  handle: SandboxHandle;
  adapter: AgentAdapter;
  sessionId: string;
  cwd: string;
}): Promise<boolean> {
  const recovery = args.adapter.sessionRecovery;
  if (!recovery) return false;
  // The id came from the CLI's output and reaches a shell command.
  if (!/^[A-Za-z0-9_.-]+$/.test(args.sessionId)) return false;
  try {
    const read = await collectExec(
      args.driver.exec(args.handle, recovery.readLogCommand(args.sessionId, args.cwd), {
        cwd: args.cwd,
        timeoutMs: PROBE_TIMEOUT_MS,
      }),
    );
    // A negative code is a dropped connection, not an answer.
    return read.exitCode === 0 ? read.stdout.trim().length > 0 : read.exitCode < 0;
  } catch {
    return true;
  }
}
