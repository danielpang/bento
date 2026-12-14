import { providerForProfile, routesToOllama } from "./models.js";
import { isOllamaModel } from "./ollama.js";

/**
 * Status pages for providers a tool calls directly. A model served through
 * OpenRouter points at OpenRouter.
 */
export const PROVIDER_STATUS_PAGES = {
  anthropic: { name: "Claude", url: "https://status.claude.com" },
  openai: { name: "OpenAI", url: "https://status.openai.com" },
  openrouter: { name: "OpenRouter", url: "https://status.openrouter.ai" },
  cursor: { name: "Cursor", url: "https://status.cursor.com" },
  xai: { name: "Grok", url: "https://status.x.ai" },
  deepseek: { name: "DeepSeek", url: "https://status.deepseek.com" },
  google: { name: "Gemini", url: "https://aistudio.google.com/status" },
  poolside: { name: "Poolside", url: "https://status.poolside.ai" },
  meta: { name: "Meta", url: "https://dev.meta.ai/status" },
  vercel: { name: "Vercel AI Gateway", url: "https://www.vercel-status.com" },
} as const;

export type StatusProvider = keyof typeof PROVIDER_STATUS_PAGES;

const BY_ID: Record<string, StatusProvider> = {
  anthropic: "anthropic",
  openai: "openai",
  openrouter: "openrouter",
  cursor: "cursor",
  xai: "xai",
  deepseek: "deepseek",
  google: "google",
  gemini: "google",
  // Antigravity is a Gemini client, so its outage is Gemini's.
  antigravity: "google",
  poolside: "poolside",
  meta: "meta",
  vercel: "vercel",
};

/** The tool's own API, when the error and model name no provider. */
const BY_CLI: Record<string, StatusProvider> = {
  "claude-code": "anthropic",
  codex: "openai",
  cursor: "cursor",
  dsh: "deepseek",
  pool: "poolside",
  antigravity: "google",
  muse: "meta",
  fx: "vercel",
};

/** Mentions in the error, most specific first. OpenRouter beats the model behind it. */
const MENTIONS: readonly [RegExp, StatusProvider][] = [
  [/openrouter/i, "openrouter"],
  [/anthropic|status\.claude|api\.anthropic|\bclaude\b/i, "anthropic"],
  [/\bopenai\b|chatgpt|api\.openai/i, "openai"],
  [/\bcursor\b|\bcomposer\b/i, "cursor"],
  [/\bgrok\b|\bxai\b|x\.ai/i, "xai"],
  [/deepseek/i, "deepseek"],
  [/gemini|antigravity|aistudio\.google|generativelanguage\.googleapis|\bgoogle\b/i, "google"],
  [/poolside|\blaguna\b/i, "poolside"],
  [/\bmuse\b|muse-spark|meta\.ai|META_API_KEY/i, "meta"],
  [/ai gateway|ai-gateway|AI_GATEWAY|vercel/i, "vercel"],
];

/**
 * Mentions in the error win, then a provider/model prefix, then the tool's
 * own API, then providerForProfile.
 */
export function outageProvider(
  error: string,
  hint?: { cli?: string | undefined; model?: string | undefined },
): StatusProvider | null {
  // An Ollama run went to Ollama, whatever the harness's error says. Ollama
  // has no status page.
  const hinted = hint?.model?.trim() ?? "";
  if (isOllamaModel(hinted) && (!hint?.cli || routesToOllama(hint.cli, hinted))) return null;
  for (const [pattern, provider] of MENTIONS) {
    if (pattern.test(error)) return provider;
  }

  const model = hint?.model?.trim();
  // Gateway slugs look like OpenRouter's, but the API called is the Gateway,
  // so a generic 503 is Vercel's.
  if (hint?.cli === "fx" || model?.startsWith("vercel/")) return "vercel";
  if (model) {
    const prefix = model.split("/")[0] ?? "";
    const named = BY_ID[prefix];
    if (named) return named;
  }

  const fromCli = hint?.cli ? BY_CLI[hint.cli] : undefined;
  if (fromCli) return fromCli;

  if (hint?.cli && model) {
    const id = providerForProfile(hint.cli, model)?.id;
    if (id && id in BY_ID) return BY_ID[id] ?? null;
  }
  return null;
}

/**
 * Whether the model is busy, not the provider down. Google's capacity 503
 * says so ("currently experiencing high demand") and no status page shows it.
 * Matched only on the provider's own words.
 */
export function looksLikeCapacityPressure(error: string): boolean {
  if (!error) return false;
  return /high demand|spikes? in demand|at capacity|out of capacity|no capacity|(?:model|service) is (?:currently )?overloaded/i.test(
    error,
  );
}

/**
 * Whether the provider looks unavailable, matched on phrases the CLIs print
 * (Anthropic's 529, OpenAI's "the server had an error", the 502/503 family,
 * Google's UNAVAILABLE). A 401 or 429 is not an outage.
 */
export function looksLikeProviderOutage(error: string): boolean {
  if (!error) return false;
  if (/invalid api key|incorrect api key|unauthorized|authentication_error|revoked|no auth token|does not exist|model_not_found/i.test(error)) {
    return false;
  }
  if (/\b(401|403|404|429)\b/.test(error) && !/\b(502|503|529)\b/.test(error)) return false;
  return (
    looksLikeCapacityPressure(error) ||
    /got status: UNAVAILABLE/i.test(error) ||
    /overloaded/i.test(error) ||
    /\b529\b/.test(error) ||
    /provider returned error/i.test(error) ||
    /no available (model )?provider/i.test(error) ||
    /the server had an error/i.test(error) ||
    /service unavailable/i.test(error) ||
    /bad gateway/i.test(error) ||
    /internal server error/i.test(error) ||
    /\b(502|503)\b/.test(error) ||
    (/api error/i.test(error) && /\b5\d\d\b/.test(error))
  );
}

/**
 * The sentence to append when a run died on its provider, or null. A model at
 * capacity gets its own, saying the status page will not show it.
 */
export function providerOutageAdvice(
  error: string,
  hint?: { cli?: string | undefined; model?: string | undefined },
): string | null {
  if (!looksLikeProviderOutage(error)) return null;
  const provider = outageProvider(error, hint);
  if (!provider) return null;
  const page = PROVIDER_STATUS_PAGES[provider];
  if (error.includes(page.url)) return null;
  if (looksLikeCapacityPressure(error)) {
    return `${page.name} is busy, not down: this model is out of capacity right now. Run the card again in a few minutes, or switch this agent to another model under Agents. A demand spike does not reach the status page (${page.url}), which stays green through it.`;
  }
  return `${page.name} appears to be down. Check their status page: ${page.url}`;
}

/** The error plus the status page when it looks like an outage. Idempotent. */
export function withProviderOutageAdvice(
  error: string,
  hint?: { cli?: string | undefined; model?: string | undefined },
): string {
  const advice = providerOutageAdvice(error, hint);
  return advice ? `${error} ${advice}` : error;
}
