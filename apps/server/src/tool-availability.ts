import { FREE_AGENT_CLI, modelGuidanceFor } from "@bento/core";
import type { SandboxDriver } from "@bento/sandbox";
import type { AppContext } from "./context.js";
import { installFreeAgent } from "./free-models.js";

/** Docker's probe is a container start, so it is cached. PATH checks are not. */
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
  // A driver with no check (a runner's machine) leaves the question open.
  const value = driver.checkTools
    ? await driver.checkTools(binaries, ctx.env.BENTO_SANDBOX_IMAGE).catch(() => null)
    : null;
  if (cacheable) toolCache.set(driver.provider, { at: Date.now(), value });
  return value;
}

/**
 * The CLI `driver` is sure it cannot start: only the local process driver,
 * which installs nothing but opencode, the free fallback that has to work
 * with no setup at all. Null otherwise.
 */
export async function missingAgentTool(ctx: AppContext, driver: SandboxDriver, cli: string): Promise<string | null> {
  if (driver.provider !== "local-process") return null;
  const binary = modelGuidanceFor(cli)?.binary;
  if (!binary) return null;
  const found = await toolAvailability(ctx, driver, [binary]);
  if (!found || found[binary] !== false) return null;
  if (cli === FREE_AGENT_CLI && ctx.env.BENTO_MODE === "local") {
    try {
      await installFreeAgent(ctx);
      return null;
    } catch (err) {
      console.warn(`could not install ${binary}:`, err);
    }
  }
  return binary;
}

/**
 * A sandbox reinstalls a missing CLI on the next run. The local process
 * driver never does, so the message says how to install it.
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
