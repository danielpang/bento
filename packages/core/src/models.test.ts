import test from "node:test";
import assert from "node:assert/strict";
import { MODEL_GUIDANCE } from "./credentials.js";
import { FREE_AGENT_CLI, FREE_AGENT_MODEL, runsOnFreeModels } from "./free-models.js";
import {
  MODEL_CATALOG,
  checkAgentPairing,
  customModelStringFor,
  customProviderRunError,
  modelPrice,
  mergeCatalogs,
  modelStringFor,
  supportsCustomProvider,
  providerForProfile,
  providersForCli,
  routesToOllama,
  trustedCostUsd,
  withTrustedCost,
} from "./models.js";

test("the generated provider catalog carries usable list prices", () => {
  for (const id of ["anthropic", "openai", "google", "openrouter", "xai"]) {
    const provider = MODEL_CATALOG.find((entry) => entry.id === id);
    assert.ok(provider, `${id} is missing from the catalog`);
    const priced = provider.models.filter((model) => model.cost);
    assert.ok(priced.length > 0, `${id} has no priced model, so token-only runs would all be assumed`);
    assert.ok(
      priced.every((model) =>
        Number.isFinite(model.cost!.input)
        && Number.isFinite(model.cost!.output)
        && model.cost!.input >= 0
        && model.cost!.output >= 0),
      `${id} carries an invalid list price`,
    );
  }
});

test("the catalog offers Claude Opus 5.5 and Sonnet 5.6 on their published routes", () => {
  for (const [slug, name, cost] of [
    ["opus-5.5", "Claude Opus 5.5", { input: 4, output: 20 }],
    ["sonnet-5.6", "Claude Sonnet 5.6", { input: 2, output: 10 }],
  ] as const) {
    const direct = `claude-${slug.replace(".", "-")}`;
    const routed = `anthropic/claude-${slug}`;
    for (const [cli, providerId, id] of [
      ["claude-code", "anthropic", direct],
      ["claude-code", "openrouter", routed],
      ["fx", "vercel", routed],
    ] as const) {
      const provider = providersForCli(cli).find((entry) => entry.id === providerId);
      assert.equal(provider?.models.find((entry) => entry.id === id)?.name, name);
      const model = modelStringFor(cli, providerId, id);
      assert.equal(providerForProfile(cli, model)?.id, providerId);
      assert.equal(checkAgentPairing(cli, model).status, providerId === "openrouter" ? "routed" : "ok");
      if (providerId !== "vercel") assert.deepEqual(modelPrice(cli, model), cost);
    }
  }
});

test("a prefixed model string names its own provider", () => {
  assert.equal(providerForProfile("opencode", "anthropic/claude-sonnet-5")?.id, "anthropic");
  assert.equal(providerForProfile("pi", "google/gemini-3-pro")?.id, "google");
});

test("custom provider model IDs stay unambiguous across harnesses", () => {
  assert.equal(customModelStringFor("team-models", "vendor/model-a"), "team-models/vendor/model-a");
  assert.equal(checkAgentPairing("dsh", "team-models/vendor/model-a").status, "unknown");
  assert.equal(checkAgentPairing("claude-code", "team-models/vendor/model-a").status, "unknown");
  for (const cli of ["opencode", "pi", "dsh"]) {
    assert.equal(supportsCustomProvider(cli, "openai"), true);
    assert.equal(supportsCustomProvider(cli, "openai-responses"), true);
    assert.equal(supportsCustomProvider(cli, "anthropic"), true);
  }
  assert.equal(supportsCustomProvider("claude-code", "anthropic"), true);
  assert.equal(supportsCustomProvider("claude-code", "openai"), false);
  assert.equal(supportsCustomProvider("fx", "openai"), true);
  assert.equal(supportsCustomProvider("fx", "anthropic"), false);
  assert.equal(supportsCustomProvider("fx", "openai-responses"), false);
  assert.equal(supportsCustomProvider("codex", "openai-responses"), true);
  for (const cli of ["codex", "cursor", "pool", "antigravity", "muse"]) {
    assert.equal(supportsCustomProvider(cli, "openai"), false);
  }
});

test("custom provider run failures identify the blocked route", () => {
  assert.equal(customProviderRunError({ disabled: true, missingKey: true }, "codex"),
    "This custom provider is not available for this run.");
  assert.match(customProviderRunError({ missingKey: true }, "pi") ?? "", /no API key/);
  assert.match(customProviderRunError({ missingModel: true }, "dsh") ?? "", /no longer listed/);
  assert.match(customProviderRunError({ unsupported: true }, "fx") ?? "", /fx cannot use/);
  assert.equal(customProviderRunError({}, "opencode"), null);
});

test("pi and opencode offer current native DeepSeek models", () => {
  for (const cli of ["pi", "opencode"]) {
    const deepseek = providersForCli(cli).find((provider) => provider.id === "deepseek");
    assert.ok(deepseek, `${cli} does not offer DeepSeek`);
    assert.deepEqual(deepseek.env, ["DEEPSEEK_API_KEY"]);
    assert.notEqual(deepseek.logo, "", "DeepSeek needs a provider mark in the picker");
    assert.deepEqual(deepseek.models.map((model) => model.id), ["deepseek-v4-pro", "deepseek-v4-flash"]);
    assert.equal(providerForProfile(cli, "deepseek/deepseek-v4-pro")?.id, "deepseek");
    assert.equal(checkAgentPairing(cli, "deepseek/deepseek-v4-pro").status, "ok");
  }
  assert.equal(providerForProfile("pi", "openrouter/deepseek/deepseek-v4-pro")?.id, "openrouter");
});

test("dsh offers DeepSeek, OpenCode Go and Ollama, and requires bare DeepSeek ids", () => {
  assert.deepEqual(providersForCli("dsh").map((provider) => provider.id), ["deepseek", "opencode-go", "ollama"]);
  assert.equal(modelStringFor("dsh", "opencode-go", "kimi-k3"), "opencode-go/kimi-k3");
  assert.equal(providerForProfile("dsh", "opencode-go/kimi-k3")?.id, "opencode-go");
  assert.equal(checkAgentPairing("dsh", "opencode-go/kimi-k3").status, "ok");
  assert.equal(providerForProfile("pi", "opencode-go/kimi-k3")?.id, "opencode-go");
  assert.equal(checkAgentPairing("pi", "opencode-go/kimi-k3").status, "ok");
  assert.equal(modelStringFor("dsh", "deepseek", "deepseek-v4-pro"), "deepseek-v4-pro");
  assert.equal(providerForProfile("dsh", "deepseek-v4-pro")?.id, "deepseek");
  assert.equal(checkAgentPairing("dsh", "deepseek-v4-pro").status, "ok");
  assert.deepEqual(checkAgentPairing("dsh", "deepseek/deepseek-v4-pro"), {
    status: "impossible",
    detail: "DeepSeek Harness takes a bare model id, for example deepseek-v4-pro, without a provider prefix.",
  });
});

/** Antigravity takes only its bare slugs: the provider-prefixed form is refused. */
test("antigravity only offers its own slugs and requires them bare", () => {
  assert.deepEqual(providersForCli("antigravity").map((provider) => provider.id), ["antigravity"]);
  assert.equal(modelStringFor("antigravity", "antigravity", "gemini-3.1-pro-high"), "gemini-3.1-pro-high");
  assert.equal(providerForProfile("antigravity", "gemini-3.1-pro-high")?.id, "antigravity");
  assert.equal(providerForProfile("antigravity", "gemini-3.6-flash-medium")?.id, "antigravity");
  assert.equal(checkAgentPairing("antigravity", "gemini-3.1-pro-high").status, "ok");
  assert.deepEqual(checkAgentPairing("antigravity", "google/gemini-3.1-pro-high"), {
    status: "impossible",
    detail:
      "Antigravity CLI takes a bare model id, for example gemini-3.1-pro-high, without a provider prefix.",
  });
  // An unlisted slug stays typeable.
  assert.equal(checkAgentPairing("antigravity", "gemini-3.8-flash-high").status, "unknown");
});

test("muse only offers Muse Spark and requires its bare model ids", () => {
  assert.deepEqual(providersForCli("muse").map((provider) => provider.id), ["meta"]);
  assert.equal(modelStringFor("muse", "meta", "muse-spark-1.3"), "muse-spark-1.3");
  assert.equal(providerForProfile("muse", "muse-spark-1.3")?.id, "meta");
  assert.equal(checkAgentPairing("muse", "muse-spark-1.3").status, "ok");
  assert.deepEqual(checkAgentPairing("muse", "meta/muse-spark-1.3"), {
    status: "impossible",
    detail: "Muse Code takes a bare model id, for example muse-spark-1.3, without a provider prefix.",
  });
  assert.equal(checkAgentPairing("muse", "muse-spark-1.4").status, "unknown");
});

/** fx reaches only the Gateway: any slash slug is Vercel's, listed or not. */
test("fx built-in catalog offers Vercel AI Gateway, and a slash is a Gateway slug", () => {
  assert.deepEqual(providersForCli("fx").map((provider) => provider.id), ["vercel"]);
  assert.equal(modelStringFor("fx", "vercel", "moonshotai/kimi-k3"), "moonshotai/kimi-k3");
  assert.equal(providerForProfile("fx", "moonshotai/kimi-k3")?.id, "vercel");
  assert.equal(checkAgentPairing("fx", "moonshotai/kimi-k3").status, "ok");
  assert.equal(checkAgentPairing("fx", "openai/gpt-5.4").provider?.id, "vercel");
  assert.equal(checkAgentPairing("fx", "anthropic/claude-sonnet-5").status, "ok");
  assert.equal(checkAgentPairing("fx", "anthropic/claude-sonnet-5").provider?.id, "vercel");
  assert.equal(checkAgentPairing("fx", "acme/unreleased").provider?.id, "vercel");
  assert.equal(checkAgentPairing("fx", "kimi-k3").status, "unknown");
  // Pairing allows vercel/. The fx adapter strips it before FX_MODEL.
  assert.equal(checkAgentPairing("fx", "vercel/moonshotai/kimi-k3").status, "ok");
  assert.equal(checkAgentPairing("fx", "vercel/moonshotai/kimi-k3").provider?.id, "vercel");
});

/** pi, opencode, and Codex select the Gateway only by an explicit vercel/ prefix. */
test("pi, opencode, and Codex reach Vercel AI Gateway through a vercel/ prefix", () => {
  for (const cli of ["pi", "opencode"]) {
    assert.ok(providersForCli(cli).some((provider) => provider.id === "vercel"));
    assert.equal(modelStringFor(cli, "vercel", "moonshotai/kimi-k3"), "vercel/moonshotai/kimi-k3");
    assert.equal(providerForProfile(cli, "vercel/moonshotai/kimi-k3")?.id, "vercel");
    assert.equal(checkAgentPairing(cli, "vercel/moonshotai/kimi-k3").status, "ok");
    assert.equal(providerForProfile(cli, "anthropic/claude-sonnet-5")?.id, "anthropic");
    // OpenRouter lists the same slug: without vercel/ it stays OpenRouter.
    assert.equal(providerForProfile(cli, "moonshotai/kimi-k3")?.id, "openrouter");
  }
  assert.equal(modelStringFor("codex", "vercel", "moonshotai/kimi-k3"), "vercel/moonshotai/kimi-k3");
  assert.equal(providerForProfile("codex", "vercel/moonshotai/kimi-k3")?.id, "vercel");
  assert.equal(checkAgentPairing("codex", "vercel/openai/gpt-5.4").status, "ok");
  assert.equal(providerForProfile("codex", "openai/gpt-5-mini")?.id, "openrouter");
  assert.equal(providerForProfile("codex", "acme/unreleased")?.id, "openrouter");
});

/** Language models only, no image or embedding ids. Kimi K3 first: fx's default. */
test("Vercel AI Gateway lists language models from the Gateway snapshot", () => {
  const vercel = providersForCli("fx")[0];
  assert.ok(vercel, "fx has no Gateway provider");
  assert.equal(vercel.env[0], "AI_GATEWAY_API_KEY");
  assert.ok(vercel.logo.startsWith("data:image/svg+xml"), "Gateway needs a provider mark");
  const ids = vercel.models.map((model) => model.id);
  assert.ok(ids.length > 50, `Gateway picker is too thin: ${ids.length} models`);
  assert.equal(ids[0], "moonshotai/kimi-k3");
  assert.equal(ids[1], "openai/gpt-5.4");
  assert.ok(ids.includes("anthropic/claude-sonnet-5"));
  assert.ok(ids.includes("spacexai/grok-4.6"));
  assert.ok(
    ids.every((id) => !id.includes("embedding") && !id.includes("imagine")),
    "Gateway picker listed a non-language model",
  );
});

test("a bare model id is resolved against the tool's own providers", () => {
  assert.equal(providerForProfile("claude-code", "claude-sonnet-5")?.id, "anthropic");
});

/** The snapshot trails the tools: codex's default gpt-5-codex may be absent. */
test("a tool's default model resolves even when the snapshot lacks it", () => {
  for (const tool of MODEL_GUIDANCE) {
    const resolved = providerForProfile(tool.cli, tool.defaultModel);
    if (tool.cli === "fake") {
      assert.equal(resolved, undefined);
      continue;
    }
    assert.ok(resolved, `${tool.cli}'s default ${tool.defaultModel} resolved to no provider`);
  }
});

/** A profile made in the console resolves back to the provider it was shown. */
test("every string modelStringFor composes resolves back to its provider", () => {
  for (const cli of ["claude-code", "codex", "cursor", "opencode", "pi", "dsh", "antigravity", "muse", "fx"]) {
    for (const provider of providersForCli(cli)) {
      const model = provider.models[0];
      if (!model) continue;
      const composed = modelStringFor(cli, provider.id, model.id);
      const resolved = providerForProfile(cli, composed);
      // A bare id on several providers resolves to the first.
      const ambiguous = providersForCli(cli).filter((p) => p.models.some((m) => m.id === model.id));
      const acceptable = ambiguous.length > 1 ? ambiguous.map((p) => p.id) : [provider.id];
      assert.ok(
        acceptable.includes(resolved?.id ?? ""),
        `${cli} + ${composed} resolved to ${resolved?.id}, expected one of ${acceptable.join(", ")}`,
      );
    }
  }
});

/** An unknown id is nobody's: a wrong mark would misstate who is billed. */
test("an unrecognised model is attributed to nobody", () => {
  assert.equal(providerForProfile("claude-code", "some-unreleased-model"), undefined);
  assert.equal(providerForProfile("opencode", "GLM-5.2"), undefined);
});

/** Cursor bills every model itself, so its picker goes beyond Bento's keys. */
test("Cursor reaches the models that are only its own", () => {
  assert.equal(providerForProfile("cursor", "composer-1")?.id, "cursor");
  assert.equal(providerForProfile("cursor", "composer-2")?.id, "cursor");
  assert.equal(providerForProfile("cursor", "composer-2.5")?.id, "cursor");
  assert.equal(providerForProfile("cursor", "grok-4.5")?.id, "xai");
  assert.equal(checkAgentPairing("cursor", "composer-1").status, "ok");
  assert.equal(checkAgentPairing("cursor", "composer-2").status, "ok");
  assert.equal(checkAgentPairing("cursor", "composer-2.5").status, "ok");
  assert.equal(checkAgentPairing("cursor", "grok-4.5").status, "ok");
  assert.equal(providerForProfile("cursor", "claude-sonnet-5")?.id, "anthropic");
  assert.equal(providerForProfile("cursor", "gpt-5.4")?.id, "openai");
});

/** The hand-kept Cursor list went stale before, so assert the CLI's ids. */
test("Cursor's picker lists Composer 2 and Composer 2.5", () => {
  const cursor = providersForCli("cursor").find((p) => p.id === "cursor");
  const ids = cursor?.models.map((m) => m.id) ?? [];
  for (const id of ["composer-2.5", "composer-2.5-fast", "composer-2", "composer-2-fast", "composer-1"]) {
    assert.ok(ids.includes(id), `Cursor picker is missing ${id}`);
  }
});

/** Grok for Cursor comes from models.dev, billed on the Cursor key. No image ids. */
test("Cursor's xAI list comes from models.dev and bills through Cursor", () => {
  const xai = providersForCli("cursor").find((p) => p.id === "xai");
  assert.ok(xai, "Cursor CLI should offer the xAI provider");
  assert.deepEqual(xai.env, ["CURSOR_API_KEY"]);
  const ids = xai.models.map((m) => m.id);
  assert.ok(ids.includes("grok-4.6"), "xAI picker is missing grok-4.6");
  assert.ok(ids.includes("grok-4.5"), "xAI picker is missing grok-4.5");
  assert.ok(
    ids.every((id) => !id.includes("imagine")),
    `xAI picker still lists an Imagine model: ${ids.filter((id) => id.includes("imagine")).join(", ")}`,
  );
});

/** Manual ids fill gaps on a generated provider and never replace it. */
test("manual catalog ids append onto a generated provider of the same id", () => {
  const merged = mergeCatalogs(
    [{ id: "cursor", name: "Cursor", env: ["CURSOR_API_KEY"], logo: "", models: [{ id: "composer-2.5", name: "Composer 2.5" }] }],
    [
      {
        id: "cursor",
        name: "Cursor",
        env: ["CURSOR_API_KEY"],
        logo: "",
        models: [
          { id: "composer-2.5", name: "ignored duplicate" },
          { id: "auto", name: "Auto (Cursor picks per request)" },
        ],
      },
    ],
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(
    merged[0]!.models.map((m) => m.id),
    ["composer-2.5", "auto"],
  );
});

/** Once cataloged, Composer is refused on every tool but Cursor. */
test("a Cursor only model is impossible for the other tools", () => {
  const verdict = checkAgentPairing("claude-code", "composer-1");
  assert.equal(verdict.status, "impossible");
  assert.match(verdict.detail, /cannot run Cursor models/);
  assert.equal(checkAgentPairing("claude-code", "composer-2.5").status, "impossible");
  assert.equal(checkAgentPairing("codex", "grok-4.5").status, "impossible");
});

test("the fake agent has no provider", () => {
  assert.equal(providerForProfile("fake", "fake-1"), undefined);
});

/** The backstop for paths that bypass the picker: a typed model and the API. */
test("a tool paired with its own provider's model is fine", () => {
  assert.equal(checkAgentPairing("claude-code", "claude-opus-5").status, "ok");
  assert.equal(checkAgentPairing("claude-code", "claude-opus-5-5").status, "ok");
  assert.equal(checkAgentPairing("claude-code", "claude-sonnet-5").status, "ok");
  assert.equal(checkAgentPairing("codex", "gpt-6-astra").status, "ok");
  assert.equal(checkAgentPairing("claude-code", "claude-fable-5-1").status, "ok");
  assert.equal(providerForProfile("claude-code", "claude-fable-5-1")?.id, "anthropic");
  assert.equal(providerForProfile("cursor", "claude-fable-5-1")?.id, "anthropic");
  assert.equal(checkAgentPairing("claude-code", "claude-fable-5-2").status, "ok");
  assert.equal(checkAgentPairing("opencode", "anthropic/claude-opus-5").status, "ok");
  assert.equal(checkAgentPairing("opencode", "openai/gpt-5-pro").status, "ok");
});

test("a model the tool cannot reach is impossible", () => {
  const verdict = checkAgentPairing("claude-code", "gpt-5-pro");
  assert.equal(verdict.status, "impossible");
  assert.match(verdict.detail, /cannot run OpenAI models/);
  assert.equal(checkAgentPairing("claude-code", "google/gemini-3-pro").status, "impossible");
});

test("OpenRouter through a single provider tool is allowed but needs its base URL", () => {
  const verdict = checkAgentPairing("claude-code", "openrouter/auto");
  assert.equal(verdict.status, "routed");
  assert.equal(verdict.credential, "ANTHROPIC_BASE_URL");
});

test("OpenRouter through a provider naming tool needs no base URL", () => {
  assert.equal(checkAgentPairing("opencode", "openrouter/auto").status, "ok");
});

/**
 * On Codex an openai/ slug, or any slash, is OpenRouter's, listed or not. The
 * adapter reads this to pass model_provider=openrouter.
 */
test("Codex OpenRouter slugs belong to OpenRouter, not OpenAI", () => {
  assert.equal(providerForProfile("codex", "openai/gpt-5-mini")?.id, "openrouter");
  assert.equal(modelStringFor("codex", "openrouter", "openai/gpt-5-mini"), "openai/gpt-5-mini");
  assert.equal(checkAgentPairing("codex", "openai/gpt-5-mini").status, "ok");
  assert.equal(checkAgentPairing("codex", "openai/gpt-5-mini").provider?.id, "openrouter");
  assert.equal(checkAgentPairing("codex", "openrouter/auto").status, "ok");
  assert.equal(providerForProfile("codex", "gpt-5-codex")?.id, "openai");
  assert.equal(checkAgentPairing("codex", "gpt-5-codex").status, "ok");
  assert.equal(providerForProfile("codex", "openai/gpt-brand-new")?.id, "openrouter");
  assert.equal(checkAgentPairing("codex", "openai/gpt-brand-new").status, "ok");
  assert.equal(checkAgentPairing("codex", "acme/unreleased").provider?.id, "openrouter");
});

/** An unknown model is not impossible, or this week's release would be blocked. */
test("an unrecognised model is unprovable, not impossible", () => {
  assert.equal(checkAgentPairing("claude-code", "claude-opus-9").status, "unknown");
  assert.equal(checkAgentPairing("opencode", "GLM-5.2").status, "unknown");
});

test("the fake agent accepts anything, because it calls nothing", () => {
  assert.equal(checkAgentPairing("fake", "fake-1").status, "ok");
});

test("every pairing the pickers offer passes", () => {
  for (const tool of MODEL_GUIDANCE) {
    for (const provider of providersForCli(tool.cli)) {
      for (const model of provider.models.slice(0, 3)) {
        const composed = modelStringFor(tool.cli, provider.id, model.id);
        const verdict = checkAgentPairing(tool.cli, composed);
        assert.notEqual(
          verdict.status,
          "impossible",
          `${tool.cli} + ${composed} is offered by the picker but refused: ${verdict.detail}`,
        );
      }
    }
    assert.notEqual(checkAgentPairing(tool.cli, tool.defaultModel).status, "impossible");
  }
});

/** pool's id keeps the vendor prefix, as Poolside's inference API takes it. */
test("pool resolves Poolside's own prefixed ids", () => {
  assert.equal(providerForProfile("pool", "poolside/laguna-s-2.1")?.id, "poolside");
  assert.equal(modelStringFor("pool", "poolside", "poolside/laguna-s-2.1"), "poolside/laguna-s-2.1");
  assert.equal(checkAgentPairing("pool", "poolside/laguna-s-2.1").status, "ok");
  assert.match(checkAgentPairing("pool", "poolside/laguna-s-2.1").detail, /Runs on Poolside/);
});

test("pool cannot run another company's model, and an unlisted Laguna is unprovable", () => {
  const verdict = checkAgentPairing("pool", "claude-sonnet-5");
  assert.equal(verdict.status, "impossible");
  assert.match(verdict.detail, /cannot run Anthropic models/);
  assert.match(verdict.detail, /It reaches Poolside/);
  // Undocumented Laguna ids stay typeable.
  assert.equal(checkAgentPairing("pool", "poolside/laguna-m.1").status, "ok");
  assert.equal(checkAgentPairing("pool", "laguna-xl-9").status, "unknown");
});

/** With openrouter/, Laguna is OpenRouter's model, and pool is not offered it. */
test("Laguna through OpenRouter still belongs to pi and opencode", () => {
  assert.equal(checkAgentPairing("pi", "openrouter/poolside/laguna-s-2.1").status, "ok");
  assert.equal(providerForProfile("opencode", "openrouter/poolside/laguna-s-2.1")?.id, "openrouter");
  // Unprefixed, the string is an OpenRouter id. Poolside's endpoint is pool's
  // alone.
  assert.equal(providerForProfile("pi", "poolside/laguna-s-2.1")?.id, "openrouter");
  assert.equal(providersForCli("pool").map((p) => p.id).join(), "poolside");
});

/**
 * BY_CLI's order decides what `deepseek/...` means on pi and opencode:
 * "deepseek" before "openrouter" names DeepSeek, and only `openrouter/` asks
 * for OpenRouter. Reordered, pi would bill OpenRouter for a DeepSeek key.
 */
test("a deepseek prefixed model is DeepSeek's own, and OpenRouter needs saying so", () => {
  for (const cli of ["pi", "opencode"]) {
    // Ids the OpenRouter snapshot also carries, not only the two the
    // native picker lists.
    for (const id of ["deepseek/deepseek-v3.2", "deepseek/deepseek-r1", "deepseek/deepseek-v4-pro"]) {
      assert.equal(providerForProfile(cli, id)?.id, "deepseek", `${cli} + ${id} is not DeepSeek's own`);
      assert.equal(checkAgentPairing(cli, id).status, "ok");
    }
    assert.equal(providerForProfile(cli, "openrouter/deepseek/deepseek-v3.2")?.id, "openrouter");
    assert.equal(checkAgentPairing(cli, "openrouter/deepseek/deepseek-v3.2").status, "ok");
    const ids = providersForCli(cli).map((p) => p.id);
    assert.ok(
      ids.indexOf("deepseek") < ids.indexOf("openrouter"),
      `${cli} lists OpenRouter before DeepSeek, so deepseek/ ids resolve to the wrong provider`,
    );
  }
});

/** Cursor and pool reach neither DeepSeek nor OpenRouter, so the id is refused. */
test("a DeepSeek model is refused by the tools that cannot reach DeepSeek", () => {
  for (const cli of ["cursor", "pool"]) {
    const verdict = checkAgentPairing(cli, "deepseek/deepseek-v4-pro");
    assert.equal(verdict.status, "impossible", `${cli} accepted a DeepSeek model`);
    assert.match(verdict.detail, /cannot run DeepSeek models/);
  }
  // The bare id is refused on every tool without the provider.
  for (const cli of ["claude-code", "codex", "cursor", "pool"]) {
    assert.equal(checkAgentPairing(cli, "deepseek-v4-pro").status, "impossible", `${cli} accepted a bare DeepSeek id`);
  }
  // On Claude Code the prefix means a base URL at OpenRouter. On Codex it is
  // a provider.
  assert.equal(checkAgentPairing("claude-code", "deepseek/deepseek-v4-pro").credential, "ANTHROPIC_BASE_URL");
  assert.equal(checkAgentPairing("codex", "deepseek/deepseek-v4-pro").status, "ok");
  assert.equal(checkAgentPairing("codex", "deepseek/deepseek-v4-pro").provider?.id, "openrouter");
});

/** The three tools that reach Ollama take Bento's ollama/ prefix. */
test("the tools that reach Ollama take its prefixed model string", () => {
  for (const cli of ["claude-code", "opencode", "dsh"]) {
    assert.equal(modelStringFor(cli, "ollama", "glm-5.1"), "ollama/glm-5.1");
    assert.equal(providerForProfile(cli, "ollama/glm-5.1")?.id, "ollama");
    assert.equal(checkAgentPairing(cli, "ollama/glm-5.1").status, "ok", `${cli} refused an Ollama model`);
    // A model on a team's own server is in no catalog and still Ollama's.
    assert.equal(checkAgentPairing(cli, "ollama/my-team/coder:7b").status, "ok");
  }
});

/** A bare id Ollama serves stays allowed: Claude Code can reach it by base URL. */
test("a bare Ollama id stays unknown, with the prefix as a hint", () => {
  const verdict = checkAgentPairing("claude-code", "glm-5.1");
  assert.equal(verdict.status, "unknown");
  assert.match(verdict.detail, /ollama\/glm-5\.1/);
  // Never read as Ollama's either, or the agent would wear Ollama's mark
  // while its runs went to Anthropic.
  assert.notEqual(providerForProfile("claude-code", "glm-5.1")?.id, "ollama");
});

/** Agents saved before Ollama was listed must still save. */
test("agents that saved before Ollama was listed still save", () => {
  for (const [cli, model] of [
    ["codex", "gpt-oss:20b"],
    ["claude-code", "glm-5.1"],
    ["cursor", "kimi-k2.6"],
    ["pi", "ollama/gpt-oss:20b"],
  ] as const) {
    assert.equal(checkAgentPairing(cli, model).status, "unknown", `${cli} on ${model}`);
  }
  for (const cli of ["antigravity", "muse"]) {
    assert.match(checkAgentPairing(cli, "ollama/glm-5.1").detail, /takes a bare model id/);
  }
});

test("only the tools Bento points at Ollama send ollama/ runs there", () => {
  for (const cli of ["claude-code", "opencode", "dsh"]) assert.equal(routesToOllama(cli, "ollama/glm-5.1"), true);
  for (const cli of ["codex", "cursor", "pi", "pool", "antigravity", "muse", "fx", "fake"]) {
    assert.equal(routesToOllama(cli, "ollama/glm-5.1"), false, cli);
  }
  assert.equal(routesToOllama("claude-code", "glm-5.1"), false);
});

test("a cost reported for an Ollama run is not kept, and every other cost is", () => {
  assert.equal(trustedCostUsd("claude-code", "ollama/gpt-oss:120b", 0.117262), undefined);
  assert.equal(trustedCostUsd("claude-code", "claude-sonnet-5", 0.42), 0.42);
  // pi's own ollama provider prices its runs itself.
  assert.equal(trustedCostUsd("pi", "ollama/gpt-oss:20b", 0.01), 0.01);
});

test("a result event on an Ollama run loses its cost, and nothing else does", () => {
  const result = { type: "result", ok: true, costUsd: 0.117262, numTurns: 2 };
  assert.deepEqual(withTrustedCost("claude-code", "ollama/glm-5.1", result), { type: "result", ok: true, numTurns: 2 });
  assert.equal(withTrustedCost("claude-code", "claude-sonnet-5", result), result);
  const message = { type: "message", role: "assistant", text: "done" };
  assert.equal(withTrustedCost("claude-code", "ollama/glm-5.1", message), message);
});

test("a model newer than the catalog is still refused on a tool that cannot reach its maker", () => {
  // The family names the maker even before the snapshot lists the id.
  assert.equal(checkAgentPairing("claude-code", "gpt-6.2").status, "impossible");
  assert.equal(checkAgentPairing("claude-code", "o5").status, "impossible");
  assert.equal(checkAgentPairing("codex", "claude-sonnet-6").status, "impossible");
  assert.equal(checkAgentPairing("fx", "gpt-7").status, "impossible");
  // Its own maker's tool, a tool that serves the family itself, and a
  // name no family claims stay typeable.
  assert.equal(checkAgentPairing("codex", "gpt-7").status, "unknown");
  assert.equal(checkAgentPairing("claude-code", "claude-next-9").status, "unknown");
  assert.equal(checkAgentPairing("antigravity", "gemini-4-pro-high").status, "unknown");
  assert.equal(checkAgentPairing("cursor", "gpt-7").status, "unknown");
  assert.equal(checkAgentPairing("claude-code", "kimi-k4").status, "unknown");
  // Ollama reuses makers' names, which does not make Claude Code an OpenAI tool.
  assert.equal(checkAgentPairing("claude-code", "ollama/gpt-oss:20b").status, "ok");
  // A tagged id is a model on someone's own server, behind a base URL.
  assert.equal(checkAgentPairing("claude-code", "deepseek-r1:8b").status, "unknown");
  assert.equal(checkAgentPairing("claude-code", "gpt-oss:20b").status, "unknown");
});

test("the latest OpenAI models are listed for Codex", () => {
  const openai = providersForCli("codex").find((p) => p.id === "openai");
  for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
    assert.ok(openai?.models.some((m) => m.id === id), id);
  }
  assert.ok(providersForCli("claude-code").find((p) => p.id === "anthropic")?.models.some((m) => m.id === "claude-fable-5-2"));
});

test("OpenCode Zen's free models run on opencode with no key", () => {
  const pairing = checkAgentPairing(FREE_AGENT_CLI, FREE_AGENT_MODEL);
  assert.equal(pairing.status, "ok");
  assert.equal(pairing.provider?.id, "opencode");
  assert.deepEqual(pairing.provider?.env, []);
  assert.ok(runsOnFreeModels(FREE_AGENT_CLI, FREE_AGENT_MODEL));
  assert.equal(modelPrice(FREE_AGENT_CLI, FREE_AGENT_MODEL)?.input, 0);
  // Zen's ids are opencode's alone; a bare one names no provider elsewhere.
  assert.equal(checkAgentPairing("claude-code", "big-pickle").status, "unknown");
  assert.ok(!runsOnFreeModels("pi", FREE_AGENT_MODEL));
});
