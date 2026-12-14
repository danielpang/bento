import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { resolveRepositoryCommands } from "@bento/core";
import { sandboxes } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";

/**
 * A repository's own toolchain, installed by an optional setup command once
 * per sandbox, not once per run. The fingerprint reruns a changed command
 * set.
 */

export interface SetupRepository {
  name: string;
  setupCommand: string | null;
  cwd: string;
}

/** A cold install of a language toolchain takes minutes. */
const SETUP_TIMEOUT_MS = 20 * 60_000;

const OUTPUT_TAIL = 2000;

/** Identifies the set of commands, repository names included. */
export function setupFingerprint(repositories: SetupRepository[]): string | null {
  const commands = repositories
    .filter((repo) => repo.setupCommand?.trim())
    .map((repo) => [repo.name, repo.setupCommand!.trim()]);
  if (commands.length === 0) return null;
  return createHash("sha256").update(JSON.stringify(commands)).digest("hex").slice(0, 32);
}

export async function runRepositorySetup(
  ctx: AppContext,
  args: {
    driver: SandboxDriver;
    handle: SandboxHandle;
    repositories: SetupRepository[];
    signal?: AbortSignal | undefined;
    say: (text: string) => Promise<void>;
  },
): Promise<string | null> {
  const repositories = args.repositories.map((repo) => {
    const commands = resolveRepositoryCommands(repo);
    return { ...repo, setupCommand: commands.setupCommand };
  });
  const fingerprint = setupFingerprint(repositories);
  if (!fingerprint) return null;

  /** Keyed on the sandbox's own id: several rows can name one machine. */
  const known = await ctx.db
    .select({ setupFingerprint: sandboxes.setupFingerprint })
    .from(sandboxes)
    .where(and(eq(sandboxes.externalId, args.handle.externalId), eq(sandboxes.setupFingerprint, fingerprint)))
    .limit(1);
  if (known.length > 0) return null;

  const failures: string[] = [];
  for (const repo of repositories) {
    const command = repo.setupCommand?.trim();
    if (!command) continue;
    await args.say(`Setting up ${repo.name}: ${command}`);
    const started = Date.now();

    let result;
    try {
      result = await collectExec(
        args.driver.exec(args.handle, ["sh", "-lc", command], {
          cwd: repo.cwd,
          timeoutMs: SETUP_TIMEOUT_MS,
          ...(args.signal ? { signal: args.signal } : {}),
        }),
      );
    } catch (err) {
      if (args.signal?.aborted) throw err;
      failures.push(
        `The setup command for ${repo.name} (${command}) could not run: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    if (result.exitCode !== 0) {
      const output = tail(`${result.stdout}\n${result.stderr}`);
      await args.say(`Setup for ${repo.name} failed:\n${output}`);
      failures.push(`The setup command for ${repo.name} (${command}) exited ${result.exitCode}.\n${output}`);
      continue;
    }
    await args.say(`Setup for ${repo.name} finished in ${Math.round((Date.now() - started) / 1000)}s.`);
  }

  if (failures.length) return failures.join("\n\n");

  // Recorded only after every command succeeded, so a half-installed sandbox
  // tries again.
  await ctx.db
    .update(sandboxes)
    .set({ setupFingerprint: fingerprint })
    .where(eq(sandboxes.externalId, args.handle.externalId));
  return null;
}

function tail(output: string): string {
  const trimmed = output.trim();
  return trimmed.length > OUTPUT_TAIL ? `...${trimmed.slice(-OUTPUT_TAIL)}` : trimmed;
}
