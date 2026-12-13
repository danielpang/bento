import { modelGuidanceFor } from "@bento/core";
import type { SandboxDriver } from "@bento/sandbox";
import type { AppContext } from "./context.js";

/**
 * Whether a driver can run each agent CLI, as `GET /api/profiles/tools`
 * reports it and as the doors that start an agent check it.
 *
 * Docker's probe is a container start, so its answer is held briefly
 * rather than repeated per keystroke; short enough that installing a tool
 * and reopening the form tells the truth. The local process driver reads
 * its PATH in a few file checks, so it is asked every time: a person who
 * just installed pi should not be refused for another minute.
 */
const TOOL_CACHE_MS = 60_000;
const toolCache = new Map<string, { at: number; value: Record<string, boolean> | null }>();

export async function toolAvailability(
  ctx: AppContext,
  driver: SandboxDriver,
  binaries: string[],
): Promise<Record<string, boolean> | null> {
  const cacheable = driver.provider !== "local-process";
  const cached = cacheable ? toolCache.get(driver.provider) : undefined;
  if (cached && Date.now() - cached.at < TOOL_CACHE_MS && (cached.value === null || binaries.every((b) => b in cached.value!))) {
    return cached.value;
  }
  // A driver with no opinion (a runner's machine is not this one) leaves
  // the question open rather than guessing.
  const value = driver.checkTools
    ? await driver.checkTools(binaries, ctx.env.BENTO_SANDBOX_IMAGE).catch(() => null)
    : null;
  if (cacheable) toolCache.set(driver.provider, { at: Date.now(), value });
  return value;
}

/**
 * The CLI an agent on `cli` would be started with, when `driver` is sure
 * it cannot start it: only the local process driver, which runs agents
 * from this computer's PATH and installs nothing. A sandbox installs its
 * agents as it is made, so a CLI it lacks today is not a reason to refuse.
 * Null for "it is there", "nobody can tell", and every other driver.
 */
export async function missingAgentTool(ctx: AppContext, driver: SandboxDriver, cli: string): Promise<string | null> {
  if (driver.provider !== "local-process") return null;
  const binary = modelGuidanceFor(cli)?.binary;
  if (!binary) return null;
  const found = await toolAvailability(ctx, driver, [binary]);
  return found && found[binary] === false ? binary : null;
}

/**
 * What to say when the agent's CLI was not there to start. A sandbox
 * installs its agents on the way in, so a missing one is an install that
 * did not finish and the next run tries again. The local process driver
 * (local Bento's default, and the Mac app's) runs the CLI straight from
 * this computer's PATH and installs nothing, so the same words sent people
 * waiting on a retry that could never help: there the fix is to install
 * it, and the message says how.
 */
export function missingToolMessage(provider: string | undefined, binary: string, cli: string): string {
  if (provider === "local-process") {
    const guide = modelGuidanceFor(cli);
    const name = guide?.label ?? binary;
    const how = guide?.installCommand && guide.installCommand !== "true" ? ` Install it with \`${guide.installCommand}\`, then run again.` : " Install it, then run again.";
    return `${name} is not installed on this computer, so the agent never started: Bento runs agents from your PATH and could not find \`${binary}\` on it.${how}`;
  }
  return `${binary} is not installed in this sandbox, so the agent never started. Its install did not finish, and the next run installs it again. If it keeps failing, the sandbox cannot reach that CLI's installer.`;
}
