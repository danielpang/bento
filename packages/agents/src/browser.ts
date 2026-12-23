/**
 * How a run reaches the person's own browser: Claude Code's extension, or
 * opencode's Browse (`browse mcp`), which any agent can use.
 */
export type BrowserAccess = { via: "claude-in-chrome" } | { via: "browse"; command: string };

export const BROWSE_SERVER = "browse";

/** Browse finds its relay token through these, which an agent may not pass on by itself. */
const BROWSE_ENV = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "OPENCODE_BROWSER_HOME", "OPENCODE_BROWSER_PORT"];

export function claudeBrowserArgs(browser: BrowserAccess | undefined): string[] {
  if (!browser) return [];
  if (browser.via === "claude-in-chrome") return ["--chrome"];
  return [
    "--mcp-config",
    JSON.stringify({ mcpServers: { [BROWSE_SERVER]: { type: "stdio", command: browser.command, args: ["mcp"] } } }),
  ];
}

/** Config overrides, which both `codex exec` and `codex app-server` take. */
export function codexBrowserArgs(browser: BrowserAccess | undefined): string[] {
  if (browser?.via !== "browse") return [];
  const table = `mcp_servers.${BROWSE_SERVER}`;
  return [
    "-c", `${table}.command=${JSON.stringify(browser.command)}`,
    "-c", `${table}.args=["mcp"]`,
    "-c", `${table}.env_vars=${JSON.stringify(BROWSE_ENV)}`,
  ];
}

export function opencodeBrowserConfig(browser: BrowserAccess | undefined): Record<string, unknown> {
  if (browser?.via !== "browse") return {};
  return { mcp: { [BROWSE_SERVER]: { type: "local", command: [browser.command, "mcp"], enabled: true } } };
}
