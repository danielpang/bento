import { execFile } from "node:child_process";
import { access, constants, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { BrowserAccess } from "@bento/agents";
import type { AppContext } from "../context.js";

const run = promisify(execFile);

export const CLAUDE_EXTENSION_ID = "fcoeoabgfenejglbffodgkkbkcdhcgfn";
export const BROWSE_EXTENSION_ID = "mfnicocicmmlkpjnaffgihfjhdgjkdjg";

/** The CLIs a browser can be handed to. */
const BROWSER_CLIS = new Set(["claude-code", "codex", "opencode"]);

/** Any of these replaces Claude Code's own login, and Claude in Chrome turns itself off without that login. */
const CLAUDE_LOGIN_OVERRIDES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

export const NOT_ON_THIS_COMPUTER =
  "This agent runs in a sandbox, so it cannot use your browser. Set agents to run on this computer in Settings, Local Bento.";
export const PANEL_NOT_REACHABLE = "This agent cannot reach Bento's browser from where it runs.";
export const BROWSER_NOT_SET_UP = "This agent has no browser yet. Set one up in Settings, Browser.";

export interface BrowserTools {
  /** Claude in Chrome is installed in one of this computer's browsers. */
  claudeExtension: boolean;
  /** Path to the Browse command, or null. */
  browse: string | null;
}

export type BrowserChoice = { browser: BrowserAccess } | { refused: string };

/** Which browser an agent gets. `env` is everything its process will see. */
export function chooseBrowser(input: {
  /** Bento's own panel, or the person's browser. */
  wanted: "bento" | "own";
  /** Where the panel's tools are served to this agent, or null when it cannot reach them. */
  panelUrl: string | null;
  provider: string;
  cli: string;
  env: Readonly<Record<string, string | undefined>>;
  tools: BrowserTools;
}): BrowserChoice {
  if (!BROWSER_CLIS.has(input.cli)) {
    return { refused: "This agent cannot use a browser. Claude Code, Codex and opencode can." };
  }
  if (input.wanted === "bento") {
    return input.panelUrl ? { browser: { via: "bento", url: input.panelUrl } } : { refused: PANEL_NOT_REACHABLE };
  }
  if (input.provider !== "local-process") return { refused: NOT_ON_THIS_COMPUTER };
  const { browse, claudeExtension } = input.tools;
  const ownLogin = input.cli === "claude-code" && CLAUDE_LOGIN_OVERRIDES.every((name) => !input.env[name]);
  if (ownLogin && (claudeExtension || !browse)) return { browser: { via: "claude-in-chrome" } };
  return browse ? { browser: { via: "browse", command: browse } } : { refused: BROWSER_NOT_SET_UP };
}

/**
 * The browser for a run, and the environment to start it with. Claude Code on
 * this computer reads its own login, so the copy of it Bento would pass as a
 * token is left out: with the token, Claude in Chrome stays off.
 */
export async function browserForRun(input: {
  wanted: "bento" | "own";
  panelUrl: string | null;
  provider: string;
  cli: string;
  env: Record<string, string>;
  loginEnv: Record<string, string>;
}): Promise<{ browser?: BrowserAccess; refused?: string; loginEnv: Record<string, string> }> {
  const loginEnv = input.provider === "local-process" && input.cli === "claude-code" ? {} : input.loginEnv;
  const choice = chooseBrowser({
    wanted: input.wanted,
    panelUrl: input.panelUrl,
    provider: input.provider,
    cli: input.cli,
    env: { ...process.env, ...input.env, ...loginEnv },
    tools: await browserTools(),
  });
  if ("refused" in choice) return { refused: choice.refused, loginEnv: input.loginEnv };
  return { browser: choice.browser, loginEnv: choice.browser.via === "claude-in-chrome" ? loginEnv : input.loginEnv };
}

export async function browserTools(): Promise<BrowserTools> {
  const [claude, browse] = await Promise.all([browsersWith(CLAUDE_EXTENSION_ID), browseCommand()]);
  return { claudeExtension: claude.length > 0, browse };
}

/** Browse where its installer puts it, which is the copy that updates itself, or on this server's PATH. */
export async function browseCommand(env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<string | null> {
  const dirs = [join(home, ".local", "bin"), ...(env.PATH ?? "").split(delimiter).filter(Boolean)];
  for (const dir of dirs) {
    const path = join(dir, "browse");
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
  }
  return null;
}

const BROWSER_DATA: Partial<Record<NodeJS.Platform, { name: string; dir: string }[]>> = {
  darwin: [
    { name: "Chrome", dir: "Library/Application Support/Google/Chrome" },
    { name: "Brave", dir: "Library/Application Support/BraveSoftware/Brave-Browser" },
    { name: "Edge", dir: "Library/Application Support/Microsoft Edge" },
    { name: "Arc", dir: "Library/Application Support/Arc/User Data" },
    { name: "Vivaldi", dir: "Library/Application Support/Vivaldi" },
    { name: "Chromium", dir: "Library/Application Support/Chromium" },
  ],
  linux: [
    { name: "Chrome", dir: ".config/google-chrome" },
    { name: "Brave", dir: ".config/BraveSoftware/Brave-Browser" },
    { name: "Edge", dir: ".config/microsoft-edge" },
    { name: "Vivaldi", dir: ".config/vivaldi" },
    { name: "Chromium", dir: ".config/chromium" },
  ],
};

/** The browsers with a profile that has the extension installed. */
export async function browsersWith(extensionId: string, home = homedir(), platform = process.platform): Promise<string[]> {
  const found = await Promise.all(
    (BROWSER_DATA[platform] ?? []).map(async ({ name, dir }) => {
      const profiles = await readdir(join(home, dir)).catch(() => []);
      for (const profile of profiles) {
        const installed = await access(join(home, dir, profile, "Extensions", extensionId)).then(() => true, () => false);
        if (installed) return name;
      }
      return null;
    }),
  );
  return found.filter((name) => name !== null);
}

/** What Browse says about its connection to a browser. */
async function browseStatus(command: string): Promise<{ connected: boolean; nextStep: string | null }> {
  try {
    const { stdout } = await run(command, ["status", "--json"], { timeout: 10_000 });
    const status = JSON.parse(stdout) as { connected?: boolean; nextStep?: string | null };
    return { connected: status.connected === true, nextStep: status.nextStep ?? null };
  } catch {
    return { connected: false, nextStep: null };
  }
}

/** Opens the extension's page in the browser with a one time pairing code. Leaves the agents' own configs alone. */
export async function connectBrowse(command: string): Promise<void> {
  await run(command, ["install", "--agent", "none", "--no-modify-path", "--no-wait"], { timeout: 60_000 });
}

/** For Settings: which browsers can be handed to an agent, and what is still missing. */
export async function browserSetup(ctx: Pick<AppContext, "drivers">) {
  const [claude, extension, command] = await Promise.all([browsersWith(CLAUDE_EXTENSION_ID), browsersWith(BROWSE_EXTENSION_ID), browseCommand()]);
  const status = command ? await browseStatus(command) : { connected: false, nextStep: null };
  return {
    /** Agents that run in a sandbox cannot reach this computer's browser. */
    onThisComputer: ctx.drivers.default.provider === "local-process",
    claude: { browsers: claude },
    browse: { installed: command !== null, browsers: extension, ...status },
  };
}
