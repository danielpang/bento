import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { getAdapter, type AgentAdapter } from "@bento/agents";
import { forgetsBetweenRuns } from "@bento/core";
import { agentProfiles, agentRuns, type Db } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * A planner is one conversation for the length of its swarm.
 *
 * Every wake used to start the planner cold: a new CLI session, the
 * whole opening prompt again, the tree listed back to it, and none of
 * what it had read or reasoned about the turn before. The only thing
 * that kept a planner's thread was the hold between turns, which is
 * three minutes on a hosted machine and far shorter than a worker
 * takes. A planner run now resumes the session the planner run before
 * it left, so a wake is the next message in a conversation the planner
 * still has, the way a card's follow-up is.
 *
 * Carried only where the session can be found again and checked:
 *
 * - The same agent. A swarm whose planner was changed starts the new
 *   one fresh, with the opening prompt and the saved tree.
 * - A tool whose session record Bento can read back
 *   (`sessionRecovery`). The record is a file in the swarm's machine,
 *   and a machine made again from GitHub does not have it. A card
 *   answers a lost session by starting a fresh run in its place; a
 *   swarm's failed planner is the coordinator's to decide about, so
 *   here the file is looked for before the CLI is asked to resume it
 *   (`plannerSessionStillThere`). A tool with no readable record
 *   cannot be checked and starts fresh, as it always has.
 * - Not a session a run has already failed to open.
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

/** What a CLI says when it is asked to resume a session it does not hold. */
const LOST_SESSION = /No conversation found with session ID/i;

const PROBE_TIMEOUT_MS = 30_000;

/**
 * Whether the machine still holds the session a planner run is about
 * to resume. False sends the run in fresh, with the opening prompt,
 * which is what every planner run did before sessions were carried.
 *
 * Only "the file is not there" is a no. A probe that could not be run
 * (a timeout, a driver error) is read as yes: the session was there a
 * moment ago in the ordinary case, and starting the planner cold on a
 * slow exec would throw away its conversation for nothing.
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
  // The id came from the CLI's own output and reaches a shell command.
  if (!/^[A-Za-z0-9_.-]+$/.test(args.sessionId)) return false;
  try {
    const read = await collectExec(
      args.driver.exec(args.handle, recovery.readLogCommand(args.sessionId, args.cwd), {
        cwd: args.cwd,
        timeoutMs: PROBE_TIMEOUT_MS,
      }),
    );
    // A negative code is a connection that dropped, not the command's answer.
    return read.exitCode === 0 ? read.stdout.trim().length > 0 : read.exitCode < 0;
  } catch {
    return true;
  }
}
