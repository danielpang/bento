import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentAdapter } from "@bento/agents";
import type { AppContext } from "../context.js";
import { readSettings, shouldShareAgentAuth } from "../settings.js";
import { cursorLoginEnv } from "./cursor-auth.js";

const run = promisify(execFile);

/** Where a container's agent CLIs find their config. The sandbox runs as root. */
export const CONTAINER_HOME = "/root";

/**
 * Shares the user's own agent logins with the sandbox. Local mode only and
 * opt in: an agent can read anything its sandbox can. Returns nothing in
 * multi mode, where the operator's logins must never reach a tenant.
 */
export async function agentAuthMounts(
  ctx: AppContext,
  adapter: AgentAdapter,
): Promise<{ hostPath: string; containerPath: string; readOnly: boolean }[]> {
  if (!(await shouldShareAgentAuth(ctx))) return [];
  return localAgentAuthMounts(adapter);
}

/** Reads login files on the agent's machine. Callers decide whether to share. */
export async function localAgentAuthMounts(
  adapter: AgentAdapter,
): Promise<{ hostPath: string; containerPath: string; readOnly: boolean }[]> {
  // Cursor writes state under ~/.cursor, so its login is shared through the
  // environment, never a read-only home mount.
  if (adapter.cli === "cursor") return [];

  const home = homedir();
  const mounts: { hostPath: string; containerPath: string; readOnly: boolean }[] = [];
  for (const relative of adapter.configPaths ?? []) {
    const hostPath = path.join(home, relative);
    // A missing path is not shared; the agent falls back to an API key from
    // the environment.
    try {
      await access(hostPath);
    } catch {
      continue;
    }
    mounts.push({ hostPath, containerPath: path.posix.join(CONTAINER_HOME, relative), readOnly: true });
  }
  return mounts;
}

/**
 * Logins delivered as environment variables, because on macOS Claude Code
 * keeps them in the Keychain. Same sharing rules as the mounts. An expired
 * token is not sent: it cannot be refreshed in the container.
 */
export async function agentAuthEnv(ctx: AppContext, adapter: AgentAdapter): Promise<Record<string, string>> {
  if (!(await shouldShareAgentAuth(ctx))) return {};
  return localAgentAuthEnv(adapter);
}

/** Read only on the user's local machine. Callers must exclude multi mode. */
export async function localAgentAuthEnv(adapter: AgentAdapter): Promise<Record<string, string>> {
  if (adapter.cli === "cursor") {
    return cursorLoginEnv({
      platform: process.platform,
      home: homedir(),
      xdgConfigHome: process.env.XDG_CONFIG_HOME,
      appData: process.env.APPDATA,
      readKeychain: async (service) => {
        try {
          const { stdout } = await run("security", ["find-generic-password", "-s", service, "-a", "cursor-user", "-w"]);
          return stdout.trim() || null;
        } catch {
          return null;
        }
      },
    });
  }
  if (adapter.cli !== "claude-code") return {};

  const readCredentials = async (): Promise<string | null> => {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await run("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
        return stdout;
      } catch {
        return null;
      }
    }
    // Linux keeps the same JSON in a file instead of a keychain.
    try {
      const { readFile } = await import("node:fs/promises");
      return await readFile(path.join(homedir(), ".claude", ".credentials.json"), "utf8");
    } catch {
      return null;
    }
  };

  const raw = await readCredentials();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const token = parsed.claudeAiOauth?.accessToken;
    const expiresAt = parsed.claudeAiOauth?.expiresAt;
    if (typeof token !== "string" || token.length === 0) return {};
    if (typeof expiresAt === "number" && expiresAt <= Date.now()) return {};
    return { CLAUDE_CODE_OAUTH_TOKEN: token };
  } catch {
    return {};
  }
}

/**
 * The user's git identity for agent commits: Settings, GitHub first, then the
 * host's global git config. Never in multi mode; empty leaves the image's
 * placeholder.
 */
export async function gitIdentityEnv(ctx: AppContext): Promise<Record<string, string>> {
  if (ctx.env.BENTO_MODE === "multi") return {};
  const read = async (key: string): Promise<string | null> => {
    try {
      const { stdout } = await run("git", ["config", "--global", "--get", key]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  };
  const stored = await readSettings(ctx);
  const [name, email] = await Promise.all([
    stored.gitAuthorName.trim() || read("user.name"),
    stored.gitAuthorEmail.trim() || read("user.email"),
  ]);
  if (!name || !email) return {};
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
}
