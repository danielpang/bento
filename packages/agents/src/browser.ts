/**
 * The browser a run may use: the panel in Bento's own window (an MCP server
 * this run's token opens), or the person's browser through Claude Code's
 * extension or opencode's Browse (`browse mcp`), which any agent can use.
 */
export type BrowserAccess = { via: "bento"; url: string } | { via: "claude-in-chrome" } | { via: "browse"; command: string };

export const BROWSE_SERVER = "browse";
export const BENTO_BROWSER_SERVER = "bento_browser";
/** Named in each agent's config rather than written there, so the token is on no command line. */
export const BENTO_BROWSER_TOKEN_ENV = "BENTO_BROWSER_TOKEN";

/** Browse finds its relay token through these, which an agent may not pass on by itself. */
const BROWSE_ENV = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "OPENCODE_BROWSER_HOME", "OPENCODE_BROWSER_PORT"];

export function claudeBrowserArgs(browser: BrowserAccess | undefined): string[] {
  if (!browser) return [];
  if (browser.via === "claude-in-chrome") return ["--chrome"];
  const mcpServers =
    browser.via === "bento"
      ? { [BENTO_BROWSER_SERVER]: { type: "http", url: browser.url, headers: { Authorization: `Bearer \${${BENTO_BROWSER_TOKEN_ENV}}` } } }
      : { [BROWSE_SERVER]: { type: "stdio", command: browser.command, args: ["mcp"] } };
  return ["--mcp-config", JSON.stringify({ mcpServers })];
}

/** Config overrides, which both `codex exec` and `codex app-server` take. */
export function codexBrowserArgs(browser: BrowserAccess | undefined): string[] {
  if (browser?.via === "bento") {
    const table = `mcp_servers.${BENTO_BROWSER_SERVER}`;
    return ["-c", `${table}.url=${JSON.stringify(browser.url)}`, "-c", `${table}.bearer_token_env_var="${BENTO_BROWSER_TOKEN_ENV}"`];
  }
  if (browser?.via !== "browse") return [];
  const table = `mcp_servers.${BROWSE_SERVER}`;
  return [
    "-c", `${table}.command=${JSON.stringify(browser.command)}`,
    "-c", `${table}.args=["mcp"]`,
    "-c", `${table}.env_vars=${JSON.stringify(BROWSE_ENV)}`,
  ];
}

export function opencodeBrowserConfig(browser: BrowserAccess | undefined): Record<string, unknown> {
  if (browser?.via === "bento") {
    const headers = { Authorization: `Bearer {env:${BENTO_BROWSER_TOKEN_ENV}}` };
    return { mcp: { [BENTO_BROWSER_SERVER]: { type: "remote", url: browser.url, headers, oauth: false, enabled: true } } };
  }
  if (browser?.via !== "browse") return {};
  return { mcp: { [BROWSE_SERVER]: { type: "local", command: [browser.command, "mcp"], enabled: true } } };
}
