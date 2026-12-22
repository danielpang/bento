import { AGENT_CREDENTIALS, MODEL_GUIDANCE, modelGuidanceFor } from "./credentials.js";
import { isCatalogProviderList } from "./model-catalog-build.js";
import { MODEL_CATALOG as GENERATED_CATALOG } from "./model-catalog.generated.js";
import { GATEWAY_CATALOG } from "./model-catalog.gateway.js";
import { MANUAL_CATALOG } from "./model-catalog.manual.js";
import { isOllamaModel } from "./ollama.js";

export interface CatalogModel {
  id: string;
  name: string;
  /**
   * Dollars per million tokens, from models.dev. Absent is not free: such a
   * run is charged at the assumed tier.
   */
  cost?: { input: number; output: number };
}

export interface ModelPrice {
  input: number;
  output: number;
}

/**
 * A model's list price, or nothing. Takes a profile's string
 * (`provider/model`, `ollama/`, a Gateway slug) and looks up the catalog id
 * under the provider the pairing rules resolve. Nothing for an Ollama run.
 */
export function modelPrice(cli: string, model: string): ModelPrice | undefined {
  if (isOllamaModel(model)) return undefined;
  const provider = providerForProfile(cli, model);
  if (!provider) return undefined;
  // The catalog id: the last segment for provider/model tools, else the whole
  // string. Both are tried: a Gateway slug ("openai/gpt-5.4") is itself an
  // id.
  const listed =
    provider.models.find((entry) => entry.id === model)
    ?? provider.models.find((entry) => entry.id === model.slice(model.indexOf("/") + 1));
  const cost = listed?.cost;
  if (!cost || !Number.isFinite(cost.input) || !Number.isFinite(cost.output)) return undefined;
  return { input: cost.input, output: cost.output };
}

export interface CatalogProvider {
  id: string;
  name: string;
  env: readonly string[];
  /** Data URI, so it renders through an img tag rather than inline SVG. */
  logo: string;
  models: readonly CatalogModel[];
}

/**
 * Every provider: the models.dev snapshot, the Gateway snapshot, then manual
 * ids the snapshots missed. Live: a fetched list replaces the contents and
 * every reader in this process sees it on its next call.
 */
const liveCatalog: CatalogProvider[] = mergedCommittedCatalog();

export const MODEL_CATALOG: readonly CatalogProvider[] = liveCatalog;

/** The snapshots shipped in this build, before any fetch replaces them. */
export function committedCatalogSources(): {
  generated: readonly CatalogProvider[];
  gateway: readonly CatalogProvider[];
} {
  return { generated: GENERATED_CATALOG, gateway: GATEWAY_CATALOG };
}

function mergedCommittedCatalog(): CatalogProvider[] {
  return mergeCatalogs(mergeCatalogs(GENERATED_CATALOG, GATEWAY_CATALOG), MANUAL_CATALOG);
}

function cloneProvider(provider: CatalogProvider): CatalogProvider {
  return {
    ...provider,
    env: [...provider.env],
    models: provider.models.map((model) => ({
      ...model,
      ...(model.cost ? { cost: { ...model.cost } } : {}),
    })),
  };
}

/** Replaces the served list, unless it lacks Anthropic or OpenAI or is malformed. */
export function installModelCatalog(next: readonly CatalogProvider[]): boolean {
  if (!isCatalogProviderList(next)) return false;
  if (!next.some((provider) => provider.id === "anthropic" && provider.models.length > 0)) return false;
  if (!next.some((provider) => provider.id === "openai" && provider.models.length > 0)) return false;
  liveCatalog.splice(0, liveCatalog.length, ...next.map(cloneProvider));
  return true;
}

/** Puts the committed snapshots back. Tests use this after installing a fixture. */
export function resetModelCatalog(): void {
  liveCatalog.splice(0, liveCatalog.length, ...mergedCommittedCatalog());
}

/** The list a fetch would serve. The manual half is always this build's. */
export function previewModelCatalog(
  generated: readonly CatalogProvider[],
  gateway: readonly CatalogProvider[],
): CatalogProvider[] {
  return mergeCatalogs(mergeCatalogs(generated, gateway), MANUAL_CATALOG);
}

export function publishModelCatalog(
  generated: readonly CatalogProvider[],
  gateway: readonly CatalogProvider[],
): boolean {
  if (!isCatalogProviderList(generated) || !isCatalogProviderList(gateway)) return false;
  return installModelCatalog(previewModelCatalog(generated, gateway));
}

/** Generated providers first; manual ids fill gaps on the same provider. */
export function mergeCatalogs(
  generated: readonly CatalogProvider[],
  manual: readonly CatalogProvider[],
): CatalogProvider[] {
  const byId = new Map<string, CatalogProvider>();
  for (const provider of generated) byId.set(provider.id, provider);
  const extraIds: string[] = [];
  for (const extra of manual) {
    const existing = byId.get(extra.id);
    if (!existing) {
      byId.set(extra.id, extra);
      extraIds.push(extra.id);
      continue;
    }
    const seen = new Set(existing.models.map((m) => m.id));
    const added = extra.models.filter((m) => !seen.has(m.id));
    if (added.length === 0) continue;
    byId.set(extra.id, { ...existing, models: [...existing.models, ...added] });
  }
  return [...generated.map((p) => byId.get(p.id)!), ...extraIds.map((id) => byId.get(id)!)];
}

/**
 * Which providers a tool can use. The first is the tool's own, which
 * providerForProfile leans on for its default model. Bare id tools add
 * OpenRouter by base URL. Gateway needs a `vercel/` prefix, except on fx,
 * where every slash is a Gateway slug.
 */
const BY_CLI: Record<string, readonly string[]> = {
  // Ollama is last wherever it appears, and only ever named by its
  // prefix (ollama/glm-5.1). See ollama.ts.
  "claude-code": ["anthropic", "openrouter", "ollama"],
  // vercel after openrouter: a bare slash on Codex stays OpenRouter. See
  // providerForProfile.
  codex: ["openai", "openrouter", "vercel"],
  cursor: ["anthropic", "openai", "google", "xai", "cursor"],
  opencode: ["anthropic", "openai", "google", "deepseek", "openrouter", "vercel", "opencode-go", "opencode", "ollama"],
  pi: ["anthropic", "openai", "google", "deepseek", "openrouter", "vercel", "opencode-go"],
  pool: ["poolside"],
  dsh: ["deepseek", "opencode-go", "ollama"],
  // Its own provider: Antigravity's slugs are not Gemini API ids. See
  // model-catalog.manual.ts.
  antigravity: ["antigravity"],
  // Meta's own bare ids, not OpenRouter's `meta/muse-spark-*`.
  muse: ["meta"],
  fx: ["vercel"],
  fake: [],
};

export function providersForCli(cli: string): CatalogProvider[] {
  const allowed = BY_CLI[cli] ?? [];
  return allowed
    .map((id) => MODEL_CATALOG.find((p) => p.id === id))
    .filter((p): p is CatalogProvider => Boolean(p));
}

/**
 * The ollama/ prefix means Ollama only on the tools Bento points at it.
 * Elsewhere it is the tool's own (pi users define providers by that name).
 */
export function routesToOllama(cli: string, model: string): boolean {
  return isOllamaModel(model) && (BY_CLI[cli] ?? []).includes("ollama");
}

/**
 * opencode can define its own "ollama" provider, so an ollama/ model there
 * uses the user's setup until Ollama credentials are saved in Bento.
 */
export function ollamaNeedsSavedCredentials(cli: string): boolean {
  return namesItsProvider(cli);
}

/**
 * The cost to record, or nothing. Claude Code prices every model as Claude's,
 * so its figure for an Ollama run is dropped.
 */
export function trustedCostUsd(cli: string, model: string, costUsd: number | undefined): number | undefined {
  return routesToOllama(cli, model) ? undefined : costUsd;
}

/** The same rule for a transcript event, whose result line shows the cost. */
export function withTrustedCost<T extends { type: string; costUsd?: number | undefined }>(
  cli: string,
  model: string,
  event: T,
): T {
  if (event.type !== "result" || event.costUsd === undefined) return event;
  if (trustedCostUsd(cli, model, event.costUsd) !== undefined) return event;
  const { costUsd: _untrusted, ...rest } = event;
  return rest as T;
}

export function providerById(id: string): CatalogProvider | undefined {
  return MODEL_CATALOG.find((p) => p.id === id);
}

/**
 * The string a tool expects for a provider and model. OpenRouter ids carry
 * their vendor ("microsoft/phi-4"), so the prefixed form nests.
 */
export function modelStringFor(cli: string, providerId: string, modelId: string): string {
  if (cli === "opencode" || cli === "pi") return `${providerId}/${modelId}`;
  // Bento's prefix. The adapter strips it before the CLI sees the id.
  if (providerId === "ollama") return `ollama/${modelId}`;
  if (providerId === "opencode-go") return `opencode-go/${modelId}`;
  if (providerId === "openrouter") return modelId;
  // Codex reads a bare slash as OpenRouter, so the picker writes vercel/ and
  // the adapter strips it. fx stores the slug alone.
  if (providerId === "vercel") return cli === "fx" ? modelId : `vercel/${modelId}`;
  return modelId;
}

/** Bento custom providers keep their prefix on every tool, even tools whose built-in model IDs are bare. */
export function customModelStringFor(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

export const CUSTOM_PROVIDER_PROTOCOLS = ["openai", "openai-responses", "anthropic"] as const;
export type CustomProviderProtocol = (typeof CUSTOM_PROVIDER_PROTOCOLS)[number];

/** Shared failure copy for hosted and remote runners. A removed provider wins over its stale model and key. */
export function customProviderRunError(
  state: { disabled?: boolean; missingKey?: boolean; missingModel?: boolean; unsupported?: boolean },
  cli: string,
): string | null {
  if (state.disabled) return "This custom provider is not available for this run.";
  if (state.missingKey) return "This custom provider has no API key. Add one under Agents or Settings, Providers.";
  if (state.missingModel) return "This model is no longer listed for its custom provider. Update the agent or the provider under Settings, Providers.";
  if (state.unsupported) return `${cli} cannot use this custom provider's protocol. Choose a supported agent tool.`;
  return null;
}

/** Only offer a custom route where the CLI can speak the selected wire protocol. */
export function supportsCustomProvider(cli: string, protocol: CustomProviderProtocol): boolean {
  if (cli === "opencode" || cli === "pi" || cli === "dsh") return true;
  if (cli === "claude-code") return protocol === "anthropic";
  if (cli === "codex") return protocol === "openai-responses";
  // Bento installs the dev-channel build with custom connections.
  if (cli === "fx") return protocol === "openai";
  return false;
}

/**
 * The provider a profile runs against, the lossy inverse of modelStringFor. A
 * prefix names it on pi, opencode and pool; openrouter/ and vercel/ do
 * everywhere; any slash on Codex is OpenRouter. A bare id is looked up among
 * the tool's own providers. Otherwise undefined, never a guess.
 */
export function providerForProfile(cli: string, model: string): CatalogProvider | undefined {
  const allowed = providersForCli(cli);
  if (allowed.length === 0) return undefined;

  const slash = model.indexOf("/");
  if (slash > 0) {
    const prefix = model.slice(0, slash);
    const named = allowed.find((p) => p.id === prefix);
    // ollama/ is Bento's prefix on every tool that reaches Ollama.
    if (named && (namesItsProvider(cli) || prefix === "openrouter" || prefix === "ollama" || prefix === "vercel" || prefix === "opencode-go")) {
      return named;
    }
    // A slash on Codex selects OpenRouter. The adapter sets
    // `model_provider=openrouter` from this answer.
    if (cli === "codex") return allowed.find((p) => p.id === "openrouter");
    // On fx the prefix is the vendor behind the Gateway, so a slash is
    // Vercel.
    if (cli === "fx") return allowed.find((p) => p.id === "vercel");
  }

  // Never Ollama: its cloud ids are bare (glm-5.1) and would mislabel a
  // Claude Code agent whose runs go to Anthropic.
  const serving = allowed.find((p) => p.id !== "ollama" && p.models.some((m) => m.id === model));
  if (serving) return serving;

  // BY_CLI lists a tool's own provider first, which is the one its
  // default model runs on.
  return model === MODEL_GUIDANCE.find((g) => g.cli === cli)?.defaultModel ? allowed[0] : undefined;
}

/**
 * `ok`: reached directly. `routed`: only through a base URL at OpenRouter,
 * needing its credential (Codex excepted). `unknown`: not in the catalog, not
 * a failure. `impossible`: a provider the tool cannot reach.
 */
export type PairingStatus = "ok" | "routed" | "unknown" | "impossible";

export interface AgentPairing {
  readonly status: PairingStatus;
  readonly provider?: CatalogProvider;
  /** The credential a `routed` pairing needs on top of the usual key. */
  readonly credential?: string;
  /** One line for a person, safe to show verbatim. */
  readonly detail: string;
}

function namesItsProvider(cli: string): boolean {
  // pool's ids carry the vendor prefix. On Claude Code and Codex a prefix is
  // an OpenRouter slug.
  return cli === "opencode" || cli === "pi" || cli === "pool";
}

function providerOfModel(model: string): CatalogProvider | undefined {
  const slash = model.indexOf("/");
  if (slash > 0) {
    const named = MODEL_CATALOG.find((p) => p.id === model.slice(0, slash));
    if (named) return named;
  }
  // Never Ollama, OpenCode Go or Zen by a bare id: they reuse other makers' ids,
  // and a tool pointed at its own Ollama server must not be refused.
  return MODEL_CATALOG.find((p) => p.id !== "ollama" && p.id !== "opencode-go" && p.id !== "opencode" && p.models.some((m) => m.id === model));
}

/**
 * Families whose maker a bare id names, so a model newer than the catalog is
 * still placed (`gpt-6.2` is OpenAI's). A slash is providerForProfile's to
 * read.
 */
const MODEL_FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/^(gpt-|chatgpt-|o[1-9](-|$)|codex-)/, "openai"],
  [/^claude-/, "anthropic"],
  [/^(gemini-|gemma-)/, "google"],
  [/^grok-/, "xai"],
  [/^deepseek-/, "deepseek"],
];

/**
 * The provider a bare id's family names, unless the tool's own providers
 * already list that family (Cursor's claude- ids).
 */
export function providerOfFamily(model: string, allowed: readonly CatalogProvider[] = []): CatalogProvider | undefined {
  // A tag (deepseek-r1:8b) is a model on someone's own server and names no
  // maker's API.
  if (model.includes("/") || model.includes(":")) return undefined;
  const family = MODEL_FAMILIES.find(([pattern]) => pattern.test(model));
  if (!family) return undefined;
  // Ollama's bare ids reuse other makers' names (gpt-oss, deepseek-v4).
  if (allowed.some((p) => p.id !== "ollama" && p.models.some((m) => family[0].test(m.id)))) return undefined;
  return MODEL_CATALOG.find((p) => p.id === family[1]);
}

/** Checks a tool against a model, from the matrix that drives the pickers. */
export function checkAgentPairing(cli: string, model: string): AgentPairing {
  const guidance = modelGuidanceFor(cli);
  // An uncataloged slug may be a custom provider, checked at run start. Keep
  // it typeable.
  const prefix = model.split("/", 1)[0];
  if (guidance?.bareModelId && model.includes("/") && !routesToOllama(cli, model)
    && !(cli === "dsh" && prefix === "opencode-go")
    && MODEL_CATALOG.some((provider) => provider.id === prefix)) {
    const example = guidance.examples[0] ?? guidance.defaultModel;
    return {
      status: "impossible",
      detail: `${guidance.label} takes a bare model id, for example ${example}, without a provider prefix.`,
    };
  }
  const allowed = providersForCli(cli);
  if (allowed.length === 0) {
    // The fake agent takes any model string: it calls nothing.
    return { status: "ok", detail: "This agent runs no model." };
  }

  const provider = providerForProfile(cli, model);
  if (!provider) {
    // Impossible when a provider this tool cannot use serves it (a google/
    // slug on Claude Code), unknown otherwise. An ollama/ string gets here
    // only on a tool Bento does not point at Ollama.
    const elsewhere = providerOfModel(model) ?? providerOfFamily(model, allowed);
    if (elsewhere && elsewhere.id !== "ollama" && !allowed.some((p) => p.id === elsewhere.id)) {
      const reachable = allowed.map((p) => p.name).join(", ");
      return {
        status: "impossible",
        provider: elsewhere,
        detail: `This tool cannot run ${elsewhere.name} models. It reaches ${reachable}.`,
      };
    }
    // A bare id Ollama serves may be meant for a base URL at an Ollama
    // server.
    const ollamaServes =
      allowed.some((p) => p.id === "ollama") &&
      Boolean(providerById("ollama")?.models.some((m) => m.id === model));
    return {
      status: "unknown",
      detail: ollamaServes
        ? `This model is not in the catalog for this tool, so its provider could not be checked. To run it on Ollama, use ollama/${model}.`
        : "This model is not in the catalog, so its provider could not be checked.",
    };
  }

  if (provider.id === "vercel" && cli === "codex") {
    return { status: "ok", provider, detail: "Runs on Vercel AI Gateway." };
  }

  if (provider.id === "openrouter" && !namesItsProvider(cli)) {
    // On Codex a slash slug is a first class pairing. Claude Code needs
    // ANTHROPIC_BASE_URL at OpenRouter.
    if (cli === "codex") {
      return { status: "ok", provider, detail: "Runs on OpenRouter." };
    }
    const native = allowed[0]?.id.toUpperCase();
    const credential = AGENT_CREDENTIALS.find((c) => c.name === `${native}_BASE_URL`)?.name;
    return {
      status: "routed",
      provider,
      ...(credential ? { credential } : {}),
      detail: credential
        ? `Runs through OpenRouter, which needs ${credential} set as well as the OpenRouter key.`
        : "Runs through OpenRouter, which needs this tool's base URL pointed at it.",
    };
  }

  return { status: "ok", provider, detail: `Runs on ${provider.name}.` };
}

export function credentialForProvider(providerId: string, known: readonly string[]): string | undefined {
  const provider = providerById(providerId);
  return provider?.env.find((name) => known.includes(name));
}
