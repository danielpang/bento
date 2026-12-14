import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_CREDENTIALS,
  MODEL_GUIDANCE,
  modelGuidanceFor,
  spendCoverageNote,
  spendReportingTools,
} from "./credentials.js";
import { agentCli } from "./enums.js";

test("dsh is a registered agent CLI", () => {
  assert.equal(agentCli.parse("dsh"), "dsh");
});

test("every agent CLI has model guidance", () => {
  for (const cli of ["claude-code", "codex", "cursor", "opencode", "pi", "pool", "dsh", "antigravity", "muse", "fx", "fake"]) {
    const guidance = modelGuidanceFor(cli);
    assert.ok(guidance, `${cli} has no model guidance`);
    assert.ok(guidance.examples.length > 0, `${cli} offers no example model`);
  }
  assert.equal(MODEL_GUIDANCE.length, 11);
});

test("the provider agnostic tools show how to reach OpenRouter and Vercel AI Gateway", () => {
  for (const cli of ["opencode", "pi"]) {
    const guidance = modelGuidanceFor(cli)!;
    assert.match(guidance.format, /openrouter/i, `${cli} should explain OpenRouter routing`);
    assert.match(guidance.format, /vercel/i, `${cli} should explain Gateway routing`);
    assert.ok(
      guidance.examples.some((e) => e.startsWith("openrouter/")),
      `${cli} should show an OpenRouter example`,
    );
    assert.ok(
      guidance.examples.some((e) => e.startsWith("vercel/")),
      `${cli} should show a Vercel AI Gateway example`,
    );
  }
  const codex = modelGuidanceFor("codex")!;
  assert.match(codex.format, /OpenRouter/);
  assert.match(codex.format, /vercel\//);
  assert.ok(codex.examples.some((e) => e.startsWith("vercel/")), "Codex should show a Gateway slug");
  const openrouter = AGENT_CREDENTIALS.find((c) => c.name === "OPENROUTER_API_KEY");
  assert.match(openrouter?.help ?? "", /Codex/, "Codex reads OPENROUTER_API_KEY for OpenRouter slugs");
  const gateway = AGENT_CREDENTIALS.find((c) => c.name === "AI_GATEWAY_API_KEY");
  assert.match(gateway?.help ?? "", /Codex/, "Codex reads AI_GATEWAY_API_KEY for vercel/ slugs");
  assert.match(gateway?.help ?? "", /opencode/);
  const openaiBase = AGENT_CREDENTIALS.find((c) => c.name === "OPENAI_BASE_URL");
  assert.match(
    openaiBase?.help ?? "",
    /OpenRouter and Vercel AI Gateway do not need this/,
    "OpenRouter and Gateway are Codex providers, not a hijacked openai_base_url",
  );
});

/** The spend note is derived from the catalog, never written down. */
test("the spend note names exactly the tools that report a cost", () => {
  const note = spendCoverageNote();
  assert.match(note, /Only Claude Code and pi report/);
  assert.match(
    note,
    /Codex CLI, Cursor CLI, opencode, Poolside \(pool\), DeepSeek Harness, Antigravity CLI, Muse Code and fx report none/,
  );
  assert.match(note, /fails before finishing reports nothing/);
  assert.match(note, /floor rather than a full total/);
  // The fake agent reports a cost but is a test fixture, not a choice.
  assert.doesNotMatch(note, /Fake agent/);
});

test("the spend page's two lists match the coverage sentence", () => {
  const { reporting, silent } = spendReportingTools();
  assert.deepEqual(reporting, ["Claude Code", "pi"]);
  assert.deepEqual(silent, [
    "Codex CLI",
    "Cursor CLI",
    "opencode",
    "Poolside (pool)",
    "DeepSeek Harness",
    "Antigravity CLI",
    "Muse Code",
    "fx",
  ]);
});

/** pool takes its model in POOLSIDE_STANDALONE_MODEL, vendor prefix included. */
test("pool's guidance names the prefixed id and its own installer", () => {
  const guidance = modelGuidanceFor("pool")!;
  assert.equal(guidance.defaultModel, "poolside/laguna-s-2.1");
  assert.equal(guidance.binary, "pool");
  assert.match(guidance.installCommand, /downloads\.poolside\.ai/);
  assert.match(guidance.format, /OpenRouter/);
});

test("the Poolside key is storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "POOLSIDE_API_KEY");
  assert.ok(key, "POOLSIDE_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  assert.equal(
    AGENT_CREDENTIALS.some((c) => c.name === "POOLSIDE_STANDALONE_BASE_URL"),
    false,
    "enterprise endpoints are outside the hosted v1 settings",
  );
});

test("the DeepSeek key and Harness base URL are storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "DEEPSEEK_API_KEY");
  assert.ok(key, "DEEPSEEK_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  const baseUrl = AGENT_CREDENTIALS.find((c) => c.name === "DEEPSEEK_BASE_URL");
  assert.ok(baseUrl, "DEEPSEEK_BASE_URL cannot be stored");
  assert.equal(baseUrl.secret, false);
  assert.match(key.help, /DeepSeek Harness/);
});

test("dsh guidance uses bare DeepSeek ids and the pinned installer", () => {
  const guidance = modelGuidanceFor("dsh")!;
  assert.equal(guidance.defaultModel, "deepseek-v4-pro");
  assert.equal(guidance.bareModelId, true);
  assert.equal(guidance.installCommand, "npm install -g @deepseek-ai/dsh@0.1.1-rc.2");
  assert.equal(MODEL_GUIDANCE.at(-5)?.cli, "dsh");
  assert.equal(MODEL_GUIDANCE.at(-1)?.cli, "fake");
});

/** Antigravity takes only its own slugs: a provider prefix is refused, as on dsh. */
test("antigravity guidance uses Antigravity's own slugs and its installer", () => {
  const guidance = modelGuidanceFor("antigravity")!;
  assert.equal(guidance.defaultModel, "gemini-3.1-pro-high");
  assert.equal(guidance.bareModelId, true);
  assert.equal(guidance.binary, "agy");
  assert.match(guidance.installCommand, /antigravity\.google\/cli\/install\.sh/);
  assert.equal(MODEL_GUIDANCE.at(-4)?.cli, "antigravity");
});

test("muse guidance uses bare Muse Spark ids and its installer", () => {
  const guidance = modelGuidanceFor("muse")!;
  assert.equal(guidance.defaultModel, "muse-spark-1.3");
  assert.equal(guidance.bareModelId, true);
  assert.equal(guidance.binary, "muse");
  assert.match(guidance.installCommand, /dev\.meta\.ai\/install\.sh/);
  assert.equal(MODEL_GUIDANCE.at(-3)?.cli, "muse");
});

test("fx guidance uses Gateway slugs and its installer", () => {
  const guidance = modelGuidanceFor("fx")!;
  assert.equal(guidance.defaultModel, "moonshotai/kimi-k3");
  assert.equal(guidance.binary, "fx");
  assert.match(guidance.installCommand, /fx\.sh\/setup\.sh/);
  assert.match(guidance.format, /AI_GATEWAY_API_KEY/);
  assert.equal(MODEL_GUIDANCE.at(-2)?.cli, "fx");
});

test("the Vercel AI Gateway key is storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "AI_GATEWAY_API_KEY");
  assert.ok(key, "AI_GATEWAY_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  assert.match(key.help, /fx/);
});

test("the Meta key is storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "META_API_KEY");
  assert.ok(key, "META_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  assert.match(key.help, /Muse Code/);
});

test("the Gemini key and Antigravity's base URL are storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "GEMINI_API_KEY");
  assert.ok(key, "GEMINI_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  assert.match(key.help, /Antigravity/);
  const baseUrl = AGENT_CREDENTIALS.find((c) => c.name === "GOOGLE_GEMINI_BASE_URL");
  assert.ok(baseUrl, "GOOGLE_GEMINI_BASE_URL cannot be stored");
  assert.equal(baseUrl.secret, false);
});

/**
 * A storable key must be suppliable in local mode (process environment) and
 * Compose (its `environment:` block). Base URLs are excluded: they are set
 * from the console.
 */
test("every storable key can be supplied through a deployment's environment", async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const envExample = await readFile(path.join(root, ".env.example"), "utf8");
  const compose = await readFile(path.join(root, "docker-compose.yml"), "utf8");

  for (const credential of AGENT_CREDENTIALS.filter((c) => c.secret)) {
    assert.match(
      envExample,
      new RegExp(`^${credential.name}=`, "m"),
      `${credential.name} is storable but absent from .env.example, so nobody is told it exists`,
    );
    assert.match(
      compose,
      new RegExp(`^\\s+- ${credential.name}=`, "m"),
      `${credential.name} is storable but the Compose server never receives it`,
    );
  }
});

test("the Ollama key and base URL are storable", () => {
  const key = AGENT_CREDENTIALS.find((c) => c.name === "OLLAMA_API_KEY");
  assert.ok(key, "OLLAMA_API_KEY cannot be stored");
  assert.equal(key.secret, true);
  const baseUrl = AGENT_CREDENTIALS.find((c) => c.name === "OLLAMA_BASE_URL");
  assert.ok(baseUrl, "OLLAMA_BASE_URL cannot be stored");
  assert.equal(baseUrl.secret, false);
  assert.match(baseUrl.help, /https:\/\/ollama\.com/);
});
