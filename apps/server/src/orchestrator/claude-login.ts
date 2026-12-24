import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface ClaudeLogin {
  token: string;
  expiresAt: number | null;
}

/** Claude Code renews from five minutes before expiry and not sooner (seen on 2.1.358). */
const RENEW_WITHIN_MS = 4.5 * 60_000;
const CHECK_EVERY_MS = 60_000;
/** How long a run waits for a renewal, which itself is left to finish. */
const WAIT_MS = 45_000;
const HUNG_AFTER_MS = 10 * 60_000;

/** Claude Code names the Keychain item after its config folder when a variable moved it. */
export function claudeKeychainService(configDir = process.env.CLAUDE_CONFIG_DIR): string {
  if (!configDir) return "Claude Code-credentials";
  return `Claude Code-credentials-${createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8)}`;
}

/** The person's own login: the Keychain on macOS, a file with the same JSON elsewhere. */
export async function readClaudeLogin(): Promise<ClaudeLogin | null> {
  try {
    const raw =
      process.platform === "darwin"
        ? (await run("security", ["find-generic-password", "-s", claudeKeychainService(), "-w"])).stdout
        : await readFile(path.join(homedir(), ".claude", ".credentials.json"), "utf8");
    return parseClaudeLogin(raw);
  } catch {
    return null;
  }
}

export function parseClaudeLogin(raw: string): ClaudeLogin | null {
  const { claudeAiOauth } = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
  const token = claudeAiOauth?.accessToken;
  if (typeof token !== "string" || token.length === 0) return null;
  return { token, expiresAt: typeof claudeAiOauth?.expiresAt === "number" ? claudeAiOauth.expiresAt : null };
}

/**
 * Has the person's own `claude` renew its login, by asking what a session
 * asks as it opens. No model is called. It ends by itself: killed between
 * the provider's answer and the save, it would lose the login.
 *
 * It runs outside the sandbox, so never in a folder an agent can write, such
 * as the temp folder: a repository planted there has git run its programs.
 */
export async function renewWithCli(dataDir: string): Promise<void> {
  const cwd = path.join(path.resolve(dataDir), "claude-login");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--setting-sources", ""];
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
  // With a credential of its own in the environment it may leave the stored login alone.
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[name];
  return new Promise((resolve) => {
    const child = spawn("sh", ["-lc", 'exec "$0" "$@"', "claude", ...args], {
      cwd,
      env,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: HUNG_AFTER_MS,
    });
    child.on("error", () => resolve());
    child.on("close", () => resolve());
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify({ type: "control_request", request_id: "bento-renew", request: { subtype: "initialize" } })}\n`);
  });
}

/**
 * Keeps the login fresh for agents that cannot renew it themselves: inside
 * the macOS sandbox the Keychain is closed. One renewal runs at a time,
 * because each one replaces the refresh token the next would need.
 */
export class ClaudeLoginKeeper {
  private renewing: Promise<void> | null = null;

  constructor(
    private readonly read: () => Promise<ClaudeLogin | null> = readClaudeLogin,
    private readonly renew: (dataDir: string) => Promise<void> = renewWithCli,
    private readonly waitMs = WAIT_MS,
  ) {}

  /** The login, renewed first when it is about to expire or has. */
  async fresh(dataDir: string): Promise<ClaudeLogin | null> {
    const login = await this.read();
    if (!login || login.expiresAt === null || login.expiresAt - Date.now() > RENEW_WITHIN_MS) return login;
    this.renewing ??= this.renew(dataDir)
      .catch(() => {})
      .finally(() => {
        this.renewing = null;
      });
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.waitMs);
    });
    await Promise.race([this.renewing, waited]);
    clearTimeout(timer);
    return this.read();
  }

  /**
   * Hands `push` each new token until the returned function is called, also
   * when the person's own session is what renewed it.
   */
  follow(dataDir: string, token: string | undefined, push: (token: string) => void, everyMs = CHECK_EVERY_MS): () => void {
    let current = token;
    let checking = false;
    let stopped = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      const login = await this.fresh(dataDir).catch(() => null);
      checking = false;
      if (stopped || !login || login.token === current) return;
      if (login.expiresAt !== null && login.expiresAt <= Date.now()) return;
      current = login.token;
      push(login.token);
    }, everyMs);
    timer.unref();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
}

export const claudeLogins = new ClaudeLoginKeeper();

/** Whether an agent on this driver is unable to save a renewed Claude login. */
export function cannotRenewClaudeLogin(driver: { isolation?: string }, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && driver.isolation === "sandbox-runtime";
}
