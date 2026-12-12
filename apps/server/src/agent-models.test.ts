import { existsSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentModelLists,
  FAILED_LIST_TTL_MS,
  hostProbe,
  modelListerToolchainScript,
  MODEL_LIST_TTL_MS,
  mergeListed,
  parseClaudeCodeModels,
  parseCodexModels,
  parseOpencodeModels,
  parsePiModels,
  type Probe,
} from "./agent-models.js";

// Shapes captured from the real CLIs: Claude Code 3.x, codex 0.177, opencode and pi from npm.
const CLAUDE = [
  '{"type":"active_goal","value":null}',
  JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "bento-models",
      response: {
        models: [
          { value: "default", resolvedModel: "claude-fable-5-2", displayName: "Default (recommended)" },
          { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
          { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2" },
          { value: "claude-sonnet-5", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5", overflow: true },
        ],
      },
    },
  }),
];
const CODEX = [
  '{"id":1,"result":{"userAgent":"bento/0.177.3"}}',
  '{"method":"configWarning","params":{}}',
  JSON.stringify({
    id: 2,
    result: {
      data: [
        { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", hidden: false, isDefault: true },
        { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", hidden: false },
        { id: "codex-auto-review", model: "codex-auto-review", displayName: "Codex Auto Review", hidden: true },
      ],
    },
  }),
];

test("Claude Code's initialize reply lists each model once, by the id it resolves to", () => {
  assert.deepEqual(parseClaudeCodeModels(CLAUDE), [
    { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { provider: "anthropic", id: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5" },
  ]);
});

test("the default alias never names a model, and a default nothing else covers is named by its description", () => {
  const reply = (models: unknown[]) => [JSON.stringify({ type: "control_response", response: { response: { models } } })];
  assert.deepEqual(
    parseClaudeCodeModels(
      reply([
        { value: "default", resolvedModel: "claude-x-6", displayName: "Default (recommended)", description: "X 6 · For everything" },
        { value: "x", resolvedModel: "claude-x-6", displayName: "X 6" },
      ]),
    ),
    [{ provider: "anthropic", id: "claude-x-6", name: "Claude X 6" }],
  );
  assert.deepEqual(
    parseClaudeCodeModels(reply([{ value: "default", resolvedModel: "claude-x-6", displayName: "Default (recommended)", description: "X 6 · For everything" }])),
    [{ provider: "anthropic", id: "claude-x-6", name: "Claude X 6" }],
  );
});

test("Codex's model/list leaves hidden models out", () => {
  assert.deepEqual(parseCodexModels(CODEX), [
    { provider: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { provider: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
  ]);
});

test("a CLI that is not there fails the probe without taking the process down", async () => {
  await assert.rejects(hostProbe()("bento-no-such-cli", ["x"], ["one", "two", "three"], () => false));
});

test("opencode and pi print provider and model", () => {
  assert.deepEqual(parseOpencodeModels(["opencode/big-pickle", "anthropic/claude-fable-5-2", "", "noise here"]), [
    { provider: "opencode", id: "big-pickle" },
    { provider: "anthropic", id: "claude-fable-5-2" },
  ]);
  assert.deepEqual(
    parsePiModels([
      "provider        model                       context  max-out  thinking  images",
      "anthropic       claude-fable-5-2            1M       128K     yes       yes",
      "openai          gpt-6.3-astra               1M       128K     yes       yes",
    ]),
    [
      { provider: "anthropic", id: "claude-fable-5-2" },
      { provider: "openai", id: "gpt-6.3-astra" },
    ],
  );
});

test("a CLI's list replaces only the providers it named", () => {
  const providers = mergeListed("codex", parseCodexModels(CODEX));
  assert.deepEqual(providers.find((p) => p.id === "openai")?.models.map((m) => m.id), ["gpt-6.3-astra", "gpt-6.2-sol"]);
  // OpenRouter is Bento's route, which Codex knows nothing of: the catalog's list stays.
  assert.ok((providers.find((p) => p.id === "openrouter")?.models.length ?? 0) > 0);
  // Bento's routes keep Bento's list, whatever this machine's opencode configures for them.
  const opencode = mergeListed("opencode", [{ provider: "ollama", id: "llama3" }, { provider: "anthropic", id: "claude-x-6" }]);
  assert.ok(!opencode.find((p) => p.id === "ollama")?.models.some((m) => m.id === "llama3"));
  assert.deepEqual(opencode.find((p) => p.id === "anthropic")?.models.map((m) => m.id), ["claude-x-6"]);
  // A provider the tool cannot reach is never added, whatever the CLI printed.
  assert.ok(!mergeListed("pi", [{ provider: "amazon-bedrock", id: "x" }]).some((p) => p.id === "amazon-bedrock"));
});

test("the list is asked for once a day, a failure is retried sooner, and a tool with no lister is the catalog", async () => {
  let now = 0;
  let calls = 0;
  let fail = false;
  const probe: Probe = async () => {
    calls += 1;
    if (fail) throw new Error("not installed");
    return CODEX;
  };
  const lists = new AgentModelLists(true, probe, () => now);
  assert.equal((await lists.get("codex")).source, "cli");
  now += MODEL_LIST_TTL_MS - 1;
  await lists.get("codex");
  assert.equal(calls, 1);
  now += 1;
  fail = true;
  // A failed ask keeps the list the CLI gave before.
  const kept = await lists.get("codex");
  assert.equal(kept.source, "cli");
  assert.ok(kept.providers.find((p) => p.id === "openai")?.models.some((m) => m.id === "gpt-6.3-astra"));
  assert.equal(calls, 2);
  now += FAILED_LIST_TTL_MS - 1;
  await lists.get("codex");
  assert.equal(calls, 2);
  now += 1;
  fail = false;
  assert.equal((await lists.get("codex")).source, "cli");
  assert.equal(calls, 3);
  // A refresh asks again, but not twice in a minute.
  await lists.get("codex", true);
  assert.equal(calls, 3);
  now += 60_000;
  await lists.get("codex", true);
  assert.equal(calls, 4);

  assert.equal((await lists.get("dsh")).source, "catalog");
  // A tool that never answered is the catalog.
  const never = new AgentModelLists(true, async () => {
    throw new Error("not installed");
  });
  assert.equal((await never.get("pi")).source, "catalog");
  assert.equal((await new AgentModelLists(false, probe).get("codex")).source, "catalog");
  assert.equal(calls, 4);
});

test("a hosted server asks a CLI with a PATH and an empty home, never its own environment", async () => {
  process.env.BENTO_PROBE_TEST_SECRET = "do-not-pass";
  try {
    const shared = await hostProbe()("env", [], [], () => false);
    assert.ok(shared.includes("BENTO_PROBE_TEST_SECRET=do-not-pass"));
    const isolated = await hostProbe({ isolated: true })("env", [], [], () => false);
    assert.ok(!isolated.some((line) => line.startsWith("BENTO_PROBE_TEST_SECRET=")));
    const home = isolated.find((line) => line.startsWith("HOME="))?.slice("HOME=".length);
    assert.ok(home && home.includes("bento-models-"));
    assert.ok(!existsSync(home), "the home is removed after the ask");
  } finally {
    delete process.env.BENTO_PROBE_TEST_SECRET;
  }
});

test("the server image installs exactly the CLIs that can be listed", () => {
  assert.match(modelListerToolchainScript(), /^ALL='claude codex opencode pi'$/m);
});
