import assert from "node:assert/strict";
import { REPLY_DIAGRAM_LINE } from "../views/teach.js";
import { test } from "node:test";
import { briefAfterCommand } from "../routes/project-chat.js";
import { keepsSession } from "./agent-switch.js";
import { buildCoordinatorPrompt } from "./project-chat-prompt.js";


test("a switch keeps the session on the same tool when that tool resumes onto another model", () => {
  const sonnet = { cli: "claude-code", model: "claude-sonnet-5" };
  assert.equal(keepsSession(sonnet, { cli: "claude-code", model: "claude-opus-5" }), true);
  assert.equal(keepsSession({ cli: "codex", model: "gpt-5.5" }, { cli: "codex", model: "gpt-5.5-mini" }), true);
  assert.equal(keepsSession(sonnet, { cli: "opencode", model: "anthropic/claude-sonnet-5" }), false);
  assert.equal(keepsSession({ cli: "cursor", model: "a" }, { cli: "cursor", model: "b" }), false);
  assert.equal(keepsSession({ cli: "cursor", model: "a" }, { cli: "cursor", model: "a" }), true);
  // Another provider on the same tool cannot read the session's history.
  assert.equal(keepsSession(sonnet, { cli: "claude-code", model: "ollama/glm-5.1" }), false);
  assert.equal(keepsSession({ cli: "codex", model: "gpt-5.5" }, { cli: "codex", model: "openrouter/anthropic/claude-sonnet-5" }), false);
  assert.equal(keepsSession({ cli: "pi", model: "anthropic/claude-sonnet-5" }, { cli: "pi", model: "anthropic/claude-opus-5" }), true);
  assert.equal(keepsSession({ cli: "pi", model: "anthropic/claude-sonnet-5" }, { cli: "pi", model: "openai/gpt-5.5" }), false);
});

test("a coordinator knows a message opening with /agent-<name> already started its thread", () => {
  const base = { projectName: "P", repositories: [{ name: "app", mountPath: "/w/app" }], instructions: null, threadAgent: null, memory: null, summary: null, maxThreads: 10 };
  for (const toolsReachable of [true, false]) {
    assert.match(buildCoordinatorPrompt({ ...base, toolsReachable }), /opens with \/agent-<name>.*Bento starts it/);
    assert.ok(buildCoordinatorPrompt({ ...base, toolsReachable }).includes(REPLY_DIAGRAM_LINE));
  }
  assert.equal(briefAfterCommand("/agent-product-manager  Look into churn\nthen report"), "Look into churn\nthen report");
  assert.equal(briefAfterCommand("/agent-pm"), "");
});
