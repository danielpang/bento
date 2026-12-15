/**
 * The model APIs an agent's keys are for. One table for the Modal allowlist
 * (modal-hosts.ts), the model proxy's upstreams and endpoints, and adapter
 * provider ids.
 */

/** How the real key travels to the provider once the proxy swaps it in. */
export type ModelProxyAuth = "x-api-key" | "bearer" | "x-goog-api-key";

/**
 * An endpoint the proxy will call: method and path after
 * `/api/model-proxy/<segment>`. `{id}` is one model segment, never dotted or
 * encoded. A WEBSOCKET upgrade gets 426 so the client falls back to HTTP.
 */
export interface ModelEndpoint {
  method: "GET" | "POST" | "WEBSOCKET";
  path: string;
}

export interface ModelProxyRoute {
  /** The path segment: `/api/model-proxy/<segment>/...`. */
  segment: string;
  /** The variable that carries the proxy's address, read as the provider's base URL. */
  baseUrlEnv: string;
  /**
   * The default upstream, shaped like that provider's base URL variable
   * (OpenAI's has /v1, Anthropic's does not). With no such variable it is the
   * bare origin.
   */
  upstream: string;
  auth: ModelProxyAuth;
  /**
   * Inference endpoints the CLIs were seen to send. Anything else (files,
   * fine tuning, admin) is refused and reported, so a token cannot spend the
   * key on the whole API.
   */
  endpoints: readonly ModelEndpoint[];
  /**
   * Leading path replacements applied before the upstream is called, first
   * match wins. For a gateway that serves each API under its own prefix
   * while the CLI takes one base URL for every model.
   */
  rewrites?: readonly (readonly [from: string, to: string])[];
}

export interface ModelProvider {
  key: string;
  /** The stored secret that points the key elsewhere, when the provider has one. */
  baseUrlKey?: string;
  /** Hosts a restricted sandbox must reach for this key when nothing proxies it. */
  hosts: readonly string[];
  /** Absent for a credential the proxy does not carry: logins, Cursor, Ollama, Meta. */
  proxy?: ModelProxyRoute;
}

const post = (path: string): ModelEndpoint => ({ method: "POST", path });
const get = (path: string): ModelEndpoint => ({ method: "GET", path });
const websocket = (path: string): ModelEndpoint => ({ method: "WEBSOCKET", path });

/** Anthropic's Messages API under a prefix: Anthropic itself, OpenRouter and AI Gateway serve it. */
const anthropicMessages = (prefix: string): ModelEndpoint[] => [
  post(`${prefix}/v1/messages`),
  post(`${prefix}/v1/messages/count_tokens`),
];

/**
 * OpenCode Go, at the base URL opencode is given (`<proxy>/v1`): opencode
 * 2.5 appends each model's own API path to it (`/chat/completions`,
 * `/responses`, `/messages`, `/interactions`), while Go serves those under
 * `/openai`, `/anthropic` and `/google`. Every request carries Bearer auth.
 */
const OPENCODE_GO_UPSTREAM = "https://opencode.ai/inference/go";
const opencodeGoRoute = (segment: string): ModelProxyRoute => ({
  segment,
  baseUrlEnv: "OPENCODE_GO_BASE_URL",
  upstream: OPENCODE_GO_UPSTREAM,
  auth: "bearer",
  endpoints: [
    { method: "POST", path: "/v1/chat/completions" },
    { method: "POST", path: "/v1/responses" },
    { method: "POST", path: "/v1/messages" },
    { method: "POST", path: "/v1/messages/count_tokens" },
    { method: "POST", path: "/v1/interactions" },
    { method: "POST", path: "/v1/models/{id}:generateContent" },
    { method: "POST", path: "/v1/models/{id}:streamGenerateContent" },
    { method: "GET", path: "/v1/models" },
    { method: "GET", path: "/v1/usage" },
    // pi and dsh take one base URL for every API and add no /v1 to OpenAI's or Google's paths.
    { method: "POST", path: "/chat/completions" },
    { method: "POST", path: "/responses" },
    { method: "POST", path: "/models/{id}:generateContent" },
    { method: "POST", path: "/models/{id}:streamGenerateContent" },
  ],
  rewrites: [
    ["/v1/chat/completions", "/openai/v1/chat/completions"],
    ["/v1/responses", "/openai/v1/responses"],
    ["/v1/messages", "/anthropic/v1/messages"],
    ["/v1/interactions", "/google/v1beta/interactions"],
    ["/v1/models/", "/google/v1beta/models/"],
    ["/chat/completions", "/openai/v1/chat/completions"],
    ["/responses", "/openai/v1/responses"],
    ["/models/", "/google/v1beta/models/"],
  ],
});

/** Gemini's model methods, under one API version. */
const geminiModels = (version: string): ModelEndpoint[] => [
  post(`/${version}/models/{id}:generateContent`),
  post(`/${version}/models/{id}:streamGenerateContent`),
  post(`/${version}/models/{id}:countTokens`),
  get(`/${version}/models`),
  get(`/${version}/models/{id}`),
];

export const MODEL_PROVIDERS: readonly ModelProvider[] = [
  {
    key: "BENTO_PERSONAL_ANTHROPIC", hosts: ["https://api.anthropic.com"],
    proxy: { segment: "subscription-anthropic", baseUrlEnv: "ANTHROPIC_BASE_URL",
      upstream: "https://api.anthropic.com", auth: "bearer",
      endpoints: [...anthropicMessages(""), get("/v1/models"), get("/v1/models/{id}")] },
  },
  {
    key: "BENTO_PERSONAL_CODEX", hosts: ["https://chatgpt.com"],
    proxy: { segment: "subscription-codex", baseUrlEnv: "OPENAI_BASE_URL",
      upstream: "https://chatgpt.com/backend-api/codex", auth: "bearer",
      endpoints: [post("/responses"), post("/responses/compact"), websocket("/responses"), post("/codex/responses"), websocket("/codex/responses")] },
  },
  // An OpenCode Console device login, spent on OpenCode Go.
  { key: "BENTO_PERSONAL_OPENCODE", hosts: ["https://opencode.ai"], proxy: opencodeGoRoute("subscription-opencode") },
  {
    key: "ANTHROPIC_API_KEY",
    baseUrlKey: "ANTHROPIC_BASE_URL",
    hosts: ["https://api.anthropic.com"],
    proxy: {
      segment: "anthropic",
      baseUrlEnv: "ANTHROPIC_BASE_URL",
      upstream: "https://api.anthropic.com",
      auth: "x-api-key",
      // Claude Code adds ?beta=true, carried in the query.
      endpoints: [...anthropicMessages(""), get("/v1/models"), get("/v1/models/{id}")],
    },
  },
  { key: "ANTHROPIC_AUTH_TOKEN", baseUrlKey: "ANTHROPIC_BASE_URL", hosts: ["https://api.anthropic.com"] },
  // A subscription login, valid only at Anthropic's own API. Not proxied.
  { key: "CLAUDE_CODE_OAUTH_TOKEN", baseUrlKey: "ANTHROPIC_BASE_URL", hosts: ["https://api.anthropic.com"] },
  {
    key: "OPENAI_API_KEY",
    baseUrlKey: "OPENAI_BASE_URL",
    hosts: ["https://api.openai.com"],
    proxy: {
      segment: "openai",
      baseUrlEnv: "OPENAI_BASE_URL",
      upstream: "https://api.openai.com/v1",
      auth: "bearer",
      // Codex tries a WebSocket on /responses, then posts there and to
      // /responses/compact.
      endpoints: [
        websocket("/responses"),
        post("/responses"),
        post("/responses/compact"),
        post("/chat/completions"),
        get("/models"),
        get("/models/{id}"),
      ],
    },
  },
  {
    key: "OPENROUTER_API_KEY",
    hosts: ["https://openrouter.ai"],
    proxy: {
      segment: "openrouter",
      baseUrlEnv: "OPENROUTER_BASE_URL",
      upstream: "https://openrouter.ai",
      auth: "bearer",
      // Codex's Responses provider, pi's and opencode's chat completions,
      // and pi's anthropic/ models over Anthropic's API under /api.
      endpoints: [
        websocket("/api/v1/responses"),
        post("/api/v1/responses"),
        post("/api/v1/chat/completions"),
        ...anthropicMessages("/api"),
        get("/api/v1/models"),
      ],
    },
  },
  {
    key: "GEMINI_API_KEY",
    baseUrlKey: "GOOGLE_GEMINI_BASE_URL",
    hosts: ["https://generativelanguage.googleapis.com"],
    proxy: {
      segment: "gemini",
      baseUrlEnv: "GOOGLE_GEMINI_BASE_URL",
      upstream: "https://generativelanguage.googleapis.com",
      auth: "x-goog-api-key",
      endpoints: [...geminiModels("v1beta"), ...geminiModels("v1")],
    },
  },
  {
    key: "DEEPSEEK_API_KEY",
    baseUrlKey: "DEEPSEEK_BASE_URL",
    hosts: ["https://api.deepseek.com"],
    proxy: {
      segment: "deepseek",
      baseUrlEnv: "DEEPSEEK_BASE_URL",
      upstream: "https://api.deepseek.com",
      auth: "bearer",
      // DeepSeek serves its OpenAI compatible API with and without /v1.
      endpoints: [post("/chat/completions"), post("/v1/chat/completions"), get("/models"), get("/v1/models")],
    },
  },
  {
    key: "POOLSIDE_API_KEY",
    baseUrlKey: "POOLSIDE_STANDALONE_BASE_URL",
    hosts: ["https://inference.poolside.ai"],
    proxy: {
      segment: "poolside",
      baseUrlEnv: "POOLSIDE_STANDALONE_BASE_URL",
      upstream: "https://inference.poolside.ai/v1",
      auth: "bearer",
      // OpenAI shaped, as the base URL's /v1 says; not yet seen from pool itself.
      endpoints: [post("/chat/completions"), post("/responses"), get("/models")],
    },
  },
  {
    key: "AI_GATEWAY_API_KEY",
    hosts: ["https://ai-gateway.vercel.sh"],
    proxy: {
      segment: "vercel",
      baseUrlEnv: "AI_GATEWAY_BASE_URL",
      upstream: "https://ai-gateway.vercel.sh",
      auth: "bearer",
      // Codex's compatibility endpoint under /codex/v1, opencode's AI SDK
      // gateway under /v3/ai, and pi's Anthropic Messages at the origin.
      endpoints: [
        websocket("/codex/v1/responses"),
        post("/codex/v1/responses"),
        post("/v3/ai/language-model"),
        get("/v3/ai/config"),
        ...anthropicMessages(""),
        post("/v1/chat/completions"),
        post("/v1/responses"),
        get("/v1/models"),
      ],
    },
  },
  // An OpenCode Console API key, proxied only to OpenCode Go.
  { key: "OPENCODE_API_KEY", hosts: ["https://opencode.ai"], proxy: opencodeGoRoute("opencode-go") },
  { key: "OLLAMA_API_KEY", baseUrlKey: "OLLAMA_BASE_URL", hosts: ["https://ollama.com"] },
  {
    key: "CURSOR_API_KEY",
    hosts: ["https://api2.cursor.sh", "https://api5.cursor.sh", "https://agentn.global.api5.cursor.sh"],
  },
  {
    key: "CURSOR_AUTH_TOKEN",
    hosts: ["https://api2.cursor.sh", "https://api5.cursor.sh", "https://agentn.global.api5.cursor.sh"],
  },
  // Muse sends it to Meta with no base URL to point elsewhere, so the
  // proxy does not carry it.
  { key: "META_API_KEY", hosts: ["https://api.meta.ai"] },
];

/** Where the proxy is mounted, relative to the gateway base. */
export const MODEL_PROXY_PATH = "/api/model-proxy";

export type ProxiedModelProvider = ModelProvider & { proxy: ModelProxyRoute };

export function modelProviderForKey(key: string): ModelProvider | undefined {
  return MODEL_PROVIDERS.find((provider) => provider.key === key);
}

export function modelProviderForSegment(segment: string): ProxiedModelProvider | undefined {
  return MODEL_PROVIDERS.find((provider): provider is ProxiedModelProvider => provider.proxy?.segment === segment);
}

/** One model id segment: never empty, never a dot segment, never percent encoded. */
const ID_SEGMENT = "[A-Za-z0-9_][A-Za-z0-9._@-]*";

const compiled = new Map<ModelEndpoint, RegExp>();
function endpointPattern(endpoint: ModelEndpoint): RegExp {
  let pattern = compiled.get(endpoint);
  if (!pattern) {
    const source = endpoint.path
      .split("{id}")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(ID_SEGMENT);
    pattern = new RegExp(`^${source}$`);
    compiled.set(endpoint, pattern);
  }
  return pattern;
}

/**
 * `path` is what follows the provider segment, as sent (percent encoded, no
 * query). `method` is WEBSOCKET for an upgrade.
 */
export function modelEndpointAllowed(route: ModelProxyRoute, method: string, path: string): boolean {
  const asked = method.toUpperCase();
  return route.endpoints.some((endpoint) => endpoint.method === asked && endpointPattern(endpoint).test(path));
}

/** The path sent upstream for `path` (what follows the segment), after the route's rewrites. */
export function upstreamModelPath(route: ModelProxyRoute, path: string): string {
  const rewrite = route.rewrites?.find(([from]) => path.startsWith(from));
  return rewrite ? `${rewrite[1]}${path.slice(rewrite[0].length)}` : path;
}
