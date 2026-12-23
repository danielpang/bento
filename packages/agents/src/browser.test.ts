import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeCodeAdapter, codexAdapter, opencodeAdapter } from "./index.js";

const base = { prompt: "hi", model: "sonnet", cwd: "/w" };
const browse = { via: "browse", command: "/bin/browse" } as const;

test("no browser flag reaches an agent whose session did not turn it on", () => {
  for (const argv of [claudeCodeAdapter.live!.buildCommand(base), claudeCodeAdapter.buildCommand(base)]) {
    assert.ok(!argv.includes("--chrome") && !argv.includes("--mcp-config"));
  }
  assert.ok(!codexAdapter.live!.buildCommand(base).join(" ").includes("mcp_servers"));
  assert.deepEqual(opencodeAdapter.env!({ ...base, model: "opencode/x" }), {});
});

test("Claude Code gets its own extension, or Browse as an MCP server", () => {
  assert.ok(claudeCodeAdapter.live!.buildCommand({ ...base, browser: { via: "claude-in-chrome" } }).includes("--chrome"));
  const argv = claudeCodeAdapter.live!.buildCommand({ ...base, browser: browse });
  assert.ok(!argv.includes("--chrome"));
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!), {
    mcpServers: { browse: { type: "stdio", command: "/bin/browse", args: ["mcp"] } },
  });
});

test("Codex and opencode keep their live session with a browser", () => {
  const input = { ...base, browser: browse };
  assert.equal(codexAdapter.live!.appliesTo!(input), true);
  assert.ok(codexAdapter.live!.buildCommand(input).includes('mcp_servers.browse.command="/bin/browse"'));
  assert.ok(codexAdapter.buildCommand(input).includes('mcp_servers.browse.args=["mcp"]'));
  assert.equal(opencodeAdapter.live!.appliesTo!(input), true);
});

test("opencode's browser joins the provider settings in one config", () => {
  const env = opencodeAdapter.env!({
    ...base, model: "google/gemini-x", browser: browse, credentials: { GEMINI_API_KEY: "k" },
  });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(config.mcp.browse.command, ["/bin/browse", "mcp"]);
  assert.equal(config.provider.google.options.apiKey, "{env:GEMINI_API_KEY}");
});

test("Bento's panel is an MCP server whose token stays off the command line", () => {
  const input = { ...base, browser: { via: "bento", url: "http://h/mcp" } } as const;
  const claude = claudeCodeAdapter.live!.buildCommand(input);
  assert.deepEqual(JSON.parse(claude[claude.indexOf("--mcp-config") + 1]!).mcpServers.bento_browser, {
    type: "http", url: "http://h/mcp", headers: { Authorization: "Bearer ${BENTO_BROWSER_TOKEN}" },
  });
  const codex = codexAdapter.live!.buildCommand(input);
  assert.ok(codex.includes('mcp_servers.bento_browser.url="http://h/mcp"'));
  assert.ok(codex.includes('mcp_servers.bento_browser.bearer_token_env_var="BENTO_BROWSER_TOKEN"'));
  const { mcp } = JSON.parse(opencodeAdapter.env!({ ...input, model: "opencode/x" }).OPENCODE_CONFIG_CONTENT!);
  assert.equal(mcp.bento_browser.headers.Authorization, "Bearer {env:BENTO_BROWSER_TOKEN}");
});
