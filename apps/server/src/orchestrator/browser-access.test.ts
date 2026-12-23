import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browseCommand, browsersWith, chooseBrowser, CLAUDE_EXTENSION_ID, NOT_ON_THIS_COMPUTER, PANEL_NOT_REACHABLE, BROWSER_NOT_SET_UP } from "./browser-access.js";
import { withToolConfig } from "./run-executor.js";

const local = { wanted: "own", panelUrl: null, provider: "local-process", env: {} } as const;
const both = { claudeExtension: true, browse: "/bin/browse" };

test("Claude Code on its own login uses Claude in Chrome", () => {
  assert.deepEqual(chooseBrowser({ ...local, cli: "claude-code", tools: both }), { browser: { via: "claude-in-chrome" } });
  // Still tried with nothing installed: Claude Code says how to install the extension.
  assert.deepEqual(chooseBrowser({ ...local, cli: "claude-code", tools: { claudeExtension: false, browse: null } }), {
    browser: { via: "claude-in-chrome" },
  });
});

test("Claude Code on a key or a token uses Browse, because Claude in Chrome would be off", () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    assert.deepEqual(chooseBrowser({ ...local, env: { [name]: "x" }, cli: "claude-code", tools: both }), {
      browser: { via: "browse", command: "/bin/browse" },
    });
  }
  assert.deepEqual(chooseBrowser({ ...local, env: { ANTHROPIC_API_KEY: "" }, cli: "claude-code", tools: both }), {
    browser: { via: "claude-in-chrome" },
  });
});

test("Codex and opencode use Browse, and say so when it is not set up", () => {
  for (const cli of ["codex", "opencode"]) {
    assert.deepEqual(chooseBrowser({ ...local, cli, tools: both }), { browser: { via: "browse", command: "/bin/browse" } });
    assert.deepEqual(chooseBrowser({ ...local, cli, tools: { claudeExtension: true, browse: null } }), { refused: BROWSER_NOT_SET_UP });
  }
});

test("an agent in a sandbox does not get the person's browser", () => {
  assert.deepEqual(chooseBrowser({ ...local, provider: "docker", cli: "codex", tools: both }), { refused: NOT_ON_THIS_COMPUTER });
});

test("Bento's panel serves every agent that can reach it", () => {
  const url = "http://localhost:4400/api/browser-tools/mcp";
  for (const cli of ["claude-code", "codex", "opencode"]) {
    assert.deepEqual(chooseBrowser({ ...local, wanted: "bento", panelUrl: url, cli, tools: { claudeExtension: false, browse: null } }), { browser: { via: "bento", url } });
  }
  assert.deepEqual(chooseBrowser({ ...local, wanted: "bento", cli: "codex", tools: both }), { refused: PANEL_NOT_REACHABLE });
});

test("finds the extension in any profile, and Browse where its installer puts it", async () => {
  const home = await mkdtemp(join(tmpdir(), "bento-browser-"));
  assert.deepEqual(await browsersWith(CLAUDE_EXTENSION_ID, home, "darwin"), []);
  await mkdir(join(home, "Library/Application Support/Google/Chrome/Profile 2/Extensions", CLAUDE_EXTENSION_ID), { recursive: true });
  assert.deepEqual(await browsersWith(CLAUDE_EXTENSION_ID, home, "darwin"), ["Chrome"]);

  assert.equal(await browseCommand({ PATH: "" }, home), null);
  const path = join(home, ".local/bin/browse");
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(path, "#!/bin/sh\n");
  await chmod(path, 0o755);
  assert.equal(await browseCommand({ PATH: "" }, home), path);
});

test("a custom provider's opencode config keeps the browser", () => {
  const name = "OPENCODE_CONFIG_CONTENT";
  const merged = withToolConfig({ [name]: '{"provider":{"p":1}}', KEY: "k" }, { [name]: '{"mcp":{"browse":1}}' });
  assert.deepEqual(JSON.parse(merged[name]!), { mcp: { browse: 1 }, provider: { p: 1 } });
  assert.equal(merged.KEY, "k");
});
