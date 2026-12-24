import { providerForProfile, type AgentDelta, type AgentEvent, type RunOutcome } from "@bento/core";
import { lastResultEvent, providerBaseUrl, type AgentAdapter, type BuildCommandInput, type McpRemoteServer } from "./adapter.js";
import { codexBrowserArgs } from "./browser.js";
import { codexAppServerProtocol, parseAppServerDelta, parseAppServerEvent } from "./codex-app-server.js";
import { readRpcLine } from "./live-wire.js";

interface CodexLine {
  type?: string;
  thread_id?: string;
  item?: { type?: string; text?: string; command?: string; status?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  method?: string;
  params?: unknown;
}

const OPENROUTER_ORIGIN = "https://openrouter.ai";
const AI_GATEWAY_ORIGIN = "https://ai-gateway.vercel.sh";
const OPENROUTER_BASE_URL = `${OPENROUTER_ORIGIN}/api/v1`;
const VERCEL_CODEX_BASE_URL = `${AI_GATEWAY_ORIGIN}/codex/v1`;

/**
 * The provider's endpoint, or the same path under the proxy (the proxied
 * variables are origins).
 */
function openRouterBaseUrl(credentials: BuildCommandInput["credentials"]): string {
  return `${providerBaseUrl(credentials, "OPENROUTER_BASE_URL", OPENROUTER_ORIGIN)}/api/v1`;
}
function vercelCodexBaseUrl(credentials: BuildCommandInput["credentials"]): string {
  return `${providerBaseUrl(credentials, "AI_GATEWAY_BASE_URL", AI_GATEWAY_ORIGIN)}/codex/v1`;
}

/**
 * OpenRouter as a custom model_provider (the `openai` id is reserved), in
 * ~/.codex/config.toml, the only file Codex reads providers from.
 */
const OPENROUTER_PROVIDER_TOML = [
  "[model_providers.openrouter]",
  'name = "OpenRouter"',
  `base_url = ${tomlString(OPENROUTER_BASE_URL)}`,
  'env_key = "OPENROUTER_API_KEY"',
  'wire_api = "responses"',
].join("\n");

const VERCEL_PROVIDER_TOML = [
  "[model_providers.vercel]",
  'name = "Vercel AI Gateway"',
  `base_url = ${tomlString(VERCEL_CODEX_BASE_URL)}`,
  'env_key = "AI_GATEWAY_API_KEY"',
  'wire_api = "responses"',
].join("\n");

/** Codex non-interactive, with full access: the container is the boundary. */
export const codexAdapter: AgentAdapter = {
  cli: "codex",
  requiredEnv: ["OPENAI_API_KEY"],
  optionalEnv: ["OPENAI_BASE_URL"],
  /** OpenRouter needs its own key; bare OpenAI ids need OPENAI_API_KEY. */
  requiredEnvFor(model) {
    if (vercelSelected(model)) return ["AI_GATEWAY_API_KEY"];
    return openRouterSelected(model) ? ["OPENROUTER_API_KEY"] : ["OPENAI_API_KEY"];
  },
  configPaths: [".codex"],
  /**
   * Every route names its base URL in argv and sends its key as a bearer,
   * where the proxy looks for the run's token.
   */
  modelProxy: { keys: ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "AI_GATEWAY_API_KEY"] },

  /** Codex 0.153 ignores OPENAI_API_KEY; `codex exec` reads CODEX_API_KEY. */
  env(input: BuildCommandInput): Record<string, string> {
    if (input.customProvider) return {};
    // Do not remap a leftover OpenAI key into a sandbox that runs OpenRouter
    // or Gateway.
    if (openRouterSelected(input.model) || vercelSelected(input.model)) return {};
    const key = input.credentials?.OPENAI_API_KEY;
    return key ? { CODEX_API_KEY: key } : {};
  },

  /**
   * [mcp_servers.<name>] tables in config.toml (v0.131.0+). The OpenRouter
   * and Gateway providers are always written, so `-c model_provider` has a
   * table even with no servers. Skipped when ~/.codex is mounted read-only.
   */
  mcp: {
    renderConfig(servers) {
      return [{ path: "~/.codex/config.toml", content: renderCodexConfig(servers) }];
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    const cmd = input.resumeSessionId
      ? ["codex", "exec", "resume", input.resumeSessionId, input.prompt]
      : ["codex", "exec", input.prompt];
    cmd.push(
      "--json",
      // "--sandbox danger-full-access" would still prompt for approvals and
      // hang a headless run.
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--cd",
      input.cwd,
      "-m",
      codexModelId(input),
    );
    if (input.customProvider) {
      cmd.push(...customProviderConfigOverrides(input.customProvider));
    } else if (vercelSelected(input.model)) {
      cmd.push(...vercelConfigOverrides(vercelCodexBaseUrl(input.credentials)));
    } else if (openRouterSelected(input.model)) {
      // -c still applies when ~/.codex is read-only: nested keys create the
      // provider table.
      cmd.push(...openRouterConfigOverrides(openRouterBaseUrl(input.credentials)));
    } else if (input.credentials?.BENTO_PERSONAL_PROVIDER === "openai-codex") {
      cmd.push(...openAiKeyConfigOverrides(input.credentials.OPENAI_BASE_URL));
    } else {
      // Codex ignores the OPENAI_BASE_URL env var, so it goes in as config,
      // before the profile's own args.
      const baseUrl = input.credentials?.OPENAI_BASE_URL;
      if (baseUrl) cmd.push("-c", `openai_base_url=${tomlString(baseUrl)}`);
    }
    cmd.push(...codexBrowserArgs(input.browser));
    if (input.extraArgs?.length) cmd.push(...input.extraArgs);
    return cmd;
  },

  /**
   * `codex app-server` (see codex-app-server.ts). Runs that cannot hold one
   * keep `codex exec`.
   */
  live: {
    delivery: "steer",
    liveSinceRecord: true,
    interrupts: true,
    /**
     * Only when every profile argument is a config override: an exec flag
     * stops app-server at argv parsing.
     */
    appliesTo: (input) => configOnlyArgs(input.extraArgs ?? []),
    buildCommand(input: BuildCommandInput): string[] {
      const cmd = ["codex", "app-server", "-c", `model=${tomlString(codexModelId(input))}`];
      if (input.customProvider) {
        cmd.push(...customProviderConfigOverrides(input.customProvider));
      } else if (vercelSelected(input.model)) {
        cmd.push(...vercelConfigOverrides(vercelCodexBaseUrl(input.credentials)));
      } else if (openRouterSelected(input.model)) {
        cmd.push(...openRouterConfigOverrides(openRouterBaseUrl(input.credentials)));
      } else if (input.credentials?.OPENAI_API_KEY) {
        /**
         * The app-server's built-in provider reads no key variable (0.163.0)
         * and a protocol login writes ~/.codex/auth.json, so a saved key gets
         * a provider that reads CODEX_API_KEY from the environment.
         */
        cmd.push(...openAiKeyConfigOverrides(input.credentials.OPENAI_BASE_URL));
      } else if (input.credentials?.OPENAI_BASE_URL) {
        cmd.push("-c", `openai_base_url=${tomlString(input.credentials.OPENAI_BASE_URL)}`);
      }
      /**
       * Lets request_user_input work outside Plan mode. An under-development
       * feature, so only where a person can answer.
       */
      if (input.askUser) cmd.push("--enable", "default_mode_request_user_input");
      cmd.push(...codexBrowserArgs(input.browser));
      if (input.extraArgs?.length) cmd.push(...input.extraArgs);
      return cmd;
    },
    connect: (input, how) => codexAppServerProtocol(input, how, { model: codexModelId(input) }),
  },

  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    if (!line.includes('"method"')) return null;
    const message = readRpcLine(line);
    return message?.kind === "notification" ? parseAppServerDelta(message.method, message.params) : null;
  },

  parseEvent(line: string): AgentEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    let parsed: CodexLine;
    try {
      parsed = JSON.parse(trimmed) as CodexLine;
    } catch {
      return null;
    }
    // A live session's notification (app-server); `codex exec --json`
    // lines carry a `type` instead.
    if (typeof parsed.method === "string") return parseAppServerEvent(parsed.method, parsed.params);

    switch (parsed.type) {
      case "thread.started": {
        const ev: AgentEvent = { type: "init", raw: parsed };
        if (parsed.thread_id !== undefined) ev.sessionId = parsed.thread_id;
        return ev;
      }
      case "item.completed": {
        const item = parsed.item;
        if (!item) return null;
        if (item.type === "assistant_message" || item.type === "agent_message") {
          return { type: "message", role: "assistant", text: item.text ?? "", raw: parsed };
        }
        if (item.type === "command_execution") {
          return { type: "tool", name: item.command ?? "command", phase: "end", detail: item.status, raw: parsed };
        }
        if (item.type === "file_change" || item.type === "patch_apply") {
          return { type: "tool", name: item.type, phase: "end", detail: item.status, raw: parsed };
        }
        return null;
      }
      case "turn.completed": {
        const ev: AgentEvent = { type: "result", ok: true, raw: parsed };
        if (parsed.thread_id !== undefined) ev.sessionId = parsed.thread_id;
        /* Codex reports tokens, never cost. The ledger prices them. */
        if (typeof parsed.usage?.input_tokens === "number") ev.inputTokens = parsed.usage.input_tokens;
        if (typeof parsed.usage?.output_tokens === "number") ev.outputTokens = parsed.usage.output_tokens;
        return ev;
      }
      case "turn.failed":
      case "error": {
        const ev: AgentEvent = { type: "result", ok: false, raw: parsed };
        if (parsed.thread_id !== undefined) ev.sessionId = parsed.thread_id;
        ev.error = parsed.error?.message ?? "turn failed";
        return ev;
      }
      default:
        return null;
    }
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const result = lastResultEvent(events);
    if (!result) return { ok: false, error: `no terminal event (exit code ${exitCode})` };
    const init = events.find((e) => e.type === "init");
    const sessionId = result.sessionId ?? (init?.type === "init" ? init.sessionId : undefined);
    const outcome: RunOutcome = { ok: result.ok && exitCode === 0 };
    if (sessionId !== undefined) outcome.sessionId = sessionId;
    /* Summed across turns: a resumed thread reports per turn. */
    const counted = events.filter((event) => event.type === "result");
    const inputTokens = sumTokens(counted.map((event) => event.inputTokens));
    const outputTokens = sumTokens(counted.map((event) => event.outputTokens));
    if (inputTokens !== undefined) outcome.inputTokens = inputTokens;
    if (outputTokens !== undefined) outcome.outputTokens = outputTokens;
    if (!outcome.ok) outcome.error = result.error ?? `exit code ${exitCode}`;
    return outcome;
  },
};

/**
 * Undefined, not zero, when no counts arrived: zero would be priced as a
 * measured $0.00.
 */
function sumTokens(counts: (number | undefined)[]): number | undefined {
  const known = counts.filter((count): count is number => typeof count === "number" && Number.isFinite(count));
  return known.length === 0 ? undefined : known.reduce((total, count) => total + count, 0);
}

/**
 * OpenRouter slugs contain a slash; native ids are bare. The same answer as
 * providerForProfile.
 */
function openRouterSelected(model: string): boolean {
  return providerForProfile("codex", model)?.id === "openrouter";
}

function codexModelId(input: BuildCommandInput): string {
  return input.customProvider?.modelId ?? (vercelSelected(input.model) ? input.model.slice("vercel/".length) : input.model);
}

/** Config overrides are the only args `codex app-server` shares with `codex exec`. */
function configOnlyArgs(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (/^(--config|--enable|--disable)=/.test(arg)) continue;
    if (arg === "-c" || arg === "--config" || arg === "--enable" || arg === "--disable") {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    return false;
  }
  return true;
}

function openAiKeyConfigOverrides(baseUrl: string | undefined): string[] {
  return [
    "-c", 'model_provider="bento-openai"',
    "-c", 'model_providers.bento-openai.name="OpenAI"',
    "-c", `model_providers.bento-openai.base_url=${tomlString(baseUrl || "https://api.openai.com/v1")}`,
    "-c", 'model_providers.bento-openai.env_key="CODEX_API_KEY"',
    "-c", 'model_providers.bento-openai.wire_api="responses"',
  ];
}

function vercelSelected(model: string): boolean {
  // The prefix is the selection. providerForProfile would read the slash as
  // OpenRouter.
  return model.startsWith("vercel/");
}

function openRouterConfigOverrides(baseUrl: string): string[] {
  return [
    "-c",
    'model_provider="openrouter"',
    "-c",
    'model_providers.openrouter.name="OpenRouter"',
    "-c",
    `model_providers.openrouter.base_url=${tomlString(baseUrl)}`,
    "-c",
    'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
    "-c",
    'model_providers.openrouter.wire_api="responses"',
  ];
}

function vercelConfigOverrides(baseUrl: string): string[] {
  return [
    "-c",
    'model_provider="vercel"',
    "-c",
    'model_providers.vercel.name="Vercel AI Gateway"',
    "-c",
    `model_providers.vercel.base_url=${tomlString(baseUrl)}`,
    "-c",
    'model_providers.vercel.env_key="AI_GATEWAY_API_KEY"',
    "-c",
    'model_providers.vercel.wire_api="responses"',
  ];
}

function customProviderConfigOverrides(provider: NonNullable<BuildCommandInput["customProvider"]>): string[] {
  const id = provider.slug;
  return [
    "-c", `model_provider=${tomlString(id)}`,
    "-c", `model_providers.${id}.name=${tomlString(provider.name)}`,
    "-c", `model_providers.${id}.base_url=${tomlString(provider.baseUrl)}`,
    "-c", `model_providers.${id}.env_key="BENTO_CUSTOM_PROVIDER_API_KEY"`,
    "-c", `model_providers.${id}.wire_api="responses"`,
  ];
}

function renderCodexConfig(servers: McpRemoteServer[]): string {
  const mcp = servers
    .map((server) => {
      const headers = Object.entries(server.headers)
        .map(([name, value]) => `${tomlString(name)} = ${tomlString(value)}`)
        .join(", ");
      return [
        `[mcp_servers.${tomlKey(server.slug)}]`,
        `url = ${tomlString(server.url)}`,
        headers ? `http_headers = { ${headers} }` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
  return [OPENROUTER_PROVIDER_TOML, VERCEL_PROVIDER_TOML, mcp].filter(Boolean).join("\n\n") + "\n";
}

function tomlString(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t");
  return `"${escaped}"`;
}

function tomlKey(slug: string): string {
  return /^[A-Za-z0-9_-]+$/.test(slug) ? slug : tomlString(slug);
}
