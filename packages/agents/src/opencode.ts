import type { AgentDelta, AgentEvent, RunOutcome } from "@bento/core";
import { hasOllamaCredentials, isOllamaModel, modelProviderForKey, ollamaModelId, ollamaServerUrl } from "@bento/core";
import {
  providerBaseUrl,
  providerKeyFor,
  type AgentAdapter,
  type BuildCommandInput,
  type RecoveredMessage,
} from "./adapter.js";
import { opencodeBrowserConfig } from "./browser.js";
import { opencodeAcpProtocol, parseAcpDelta } from "./opencode-acp.js";

interface OpencodePart {
  type?: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: { status?: string };
  id?: string;
  messageID?: string;
}

interface OpencodeExport {
  messages?: {
    info?: { role?: string; id?: string };
    parts?: OpencodePart[];
  }[];
}

/**
 * opencode's id for each proxied provider (keyed as in MODEL_PROVIDERS) and
 * the path its SDK expects on the base URL (opencode 1.19).
 */
const OPENCODE_PROVIDERS: Readonly<Record<string, { id: string; suffix?: string }>> = {
  ANTHROPIC_API_KEY: { id: "anthropic", suffix: "/v1" },
  OPENAI_API_KEY: { id: "openai" },
  OPENROUTER_API_KEY: { id: "openrouter", suffix: "/api/v1" },
  AI_GATEWAY_API_KEY: { id: "vercel", suffix: "/v3/ai" },
  GEMINI_API_KEY: { id: "google", suffix: "/v1beta" },
  DEEPSEEK_API_KEY: { id: "deepseek" },
  // One base URL for every Go model, whatever its API: the proxy routes by path.
  OPENCODE_API_KEY: { id: "opencode-go", suffix: "/v1" },
};


/**
 * A moved provider names its key too: opencode prefers a login in its own
 * auth.json to the environment (1.19.6), and would send that to the new address.
 */
function opencodeRedirects(credentials: Readonly<Record<string, string>>): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [key, { id, suffix = "" }] of Object.entries(OPENCODE_PROVIDERS)) {
    const name = modelProviderForKey(key)?.proxy?.baseUrlEnv;
    if (!name || !credentials[name]?.trim()) continue;
    out[id] = { baseURL: `${providerBaseUrl(credentials, name, "")}${suffix}`, ...(credentials[key] ? { apiKey: `{env:${key}}` } : {}) };
  }
  return out;
}

interface OpencodeLine {
  type?: string;
  timestamp?: number;
  sessionID?: string;
  part?: OpencodePart;
  error?: unknown;
}

/**
 * opencode one-shot, NDJSON. There is no session-start or terminal event, so
 * success is "no error line and exit 0" and the session id comes from the
 * first line.
 */
export const opencodeAdapter: AgentAdapter = {
  cli: "opencode",
  // Provider agnostic: the model string decides which stored key is used.
  requiredEnv: [],
  requiredEnvFor: providerKeyFor,
  optionalEnv: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "AI_GATEWAY_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENCODE_API_KEY",
  ],
  configPaths: [".config/opencode", ".local/share/opencode"],
  /**
   * Base URLs go in as `options.baseURL` in OPENCODE_CONFIG_CONTENT (see
   * env). Keys stay in the environment.
   */
  modelProxy: { keys: Object.keys(OPENCODE_PROVIDERS) },

  /**
   * An ollama/ model brings its provider as OPENCODE_CONFIG_CONTENT, merged
   * over the config files. The key is referenced, not inlined.
   */
  env(input: BuildCommandInput): Record<string, string> {
    const browser = opencodeBrowserConfig(input.browser);
    // Without saved Ollama credentials, ollama/ is the user's own opencode
    // provider.
    if (isOllamaModel(input.model) && hasOllamaCredentials(input.credentials ?? {})) {
      const id = ollamaModelId(input.model);
      const options: Record<string, string> = {
        baseURL: `${ollamaServerUrl(input.credentials?.OLLAMA_BASE_URL)}/v1`,
      };
      if (input.credentials?.OLLAMA_API_KEY) options.apiKey = "{env:OLLAMA_API_KEY}";
      const config = {
        $schema: "https://opencode.ai/config.json",
        ...browser,
        provider: {
          ollama: { npm: "@ai-sdk/openai-compatible", name: "Ollama", options, models: { [id]: { name: id } } },
        },
      };
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
    }
    const provider: Record<string, { options: Record<string, string> }> = {};
    const options = (id: string) => (provider[id] ??= { options: {} }).options;
    // A sandbox has no /connect auth, so the vercel provider is pointed at
    // the forwarded key.
    if (input.model.startsWith("vercel/") && input.credentials?.AI_GATEWAY_API_KEY) {
      options("vercel").apiKey = "{env:AI_GATEWAY_API_KEY}";
    }
    // Google's SDK reads only GOOGLE_GENERATIVE_AI_API_KEY (opencode 1.19.4).
    if (/^(google|gemini)\//.test(input.model) && input.credentials?.GEMINI_API_KEY) {
      options("google").apiKey = "{env:GEMINI_API_KEY}";
    }
    for (const [id, moved] of Object.entries(opencodeRedirects(input.credentials ?? {}))) Object.assign(options(id), moved);
    if (Object.keys(provider).length === 0 && Object.keys(browser).length === 0) return {};
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        ...browser,
        ...(Object.keys(provider).length > 0 ? { provider } : {}),
      }),
    };
  },

  // Overwritten each run. Skipped when local mode mounts the real config.
  mcp: {
    renderConfig(servers) {
      const mcp = Object.fromEntries(
        servers.map((s) => [s.slug, { type: "remote", url: s.url, headers: s.headers, enabled: true }]),
      );
      return [
        {
          path: "~/.config/opencode/opencode.json",
          content: JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp }, null, 2),
        },
      ];
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    const cmd = [
      "opencode",
      "run",
      "--format",
      "json",
      // The failure's reason is often only in opencode's log; on stderr it
      // reaches the error tail.
      "--print-logs",
      "--auto",
      "-m",
      input.model,
    ];
    if (input.resumeSessionId) cmd.push("--session", input.resumeSessionId);
    if (input.extraArgs?.length) cmd.push(...input.extraArgs);
    cmd.push(input.prompt);
    return cmd;
  },

  /**
   * `opencode acp` (see opencode-acp.ts). Runs that cannot hold one keep
   * `opencode run`.
   */
  live: {
    delivery: "queue",
    liveSinceRecord: true,
    interrupts: true,
    /** Profile arguments are for `opencode run`; `opencode acp` takes none. */
    appliesTo: (input) => !input.extraArgs?.length,
    buildCommand(input: BuildCommandInput): string[] {
      // No --cwd: opencode 2 refuses it. The driver starts us in the workdir, and session/new names it.
      return ["opencode", "acp", "--print-logs"];
    },
    connect: (input, how) => opencodeAcpProtocol(input, how),
  },

  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    return parseAcpDelta(line);
  },

  /**
   * `opencode export` prints the session as JSON (opencode 1.18), with the
   * message (msg_...) and part (prt_...) ids the live stream stamps.
   */
  sessionRecovery: {
    readLogCommand(sessionId: string): string[] {
      return ["opencode", "export", sessionId];
    },

    parseLog(raw: string): RecoveredMessage[] {
      let parsed: OpencodeExport;
      try {
        parsed = JSON.parse(raw) as OpencodeExport;
      } catch {
        return [];
      }
      const recovered: RecoveredMessage[] = [];
      for (const message of parsed.messages ?? []) {
        if (message.info?.role !== "assistant") continue;
        const texts = (message.parts ?? []).filter((part) => part.type === "text" && part.text);
        for (const part of texts) {
          recovered.push({
            text: part.text!,
            raw: {
              type: "text",
              recovered: true,
              part: {
                /**
                 * A one-part message is named by message id alone, since a
                 * live (ACP) transcript never has part ids. Multi-part
                 * messages keep each part's id.
                 */
                ...(texts.length > 1 ? { id: part.id } : {}),
                messageID: part.messageID ?? message.info.id,
                type: "text",
                text: part.text,
              },
            },
          });
        }
      }
      return recovered;
    },

    persistedIds(event: AgentEvent): string[] {
      if (event.type !== "message" || event.role !== "assistant") return [];
      const part = (event.raw as { part?: { id?: unknown; messageID?: unknown } } | undefined)?.part;
      return [part?.id, part?.messageID].filter((id): id is string => typeof id === "string" && id !== "");
    },
  },

  parseEvent(line: string): AgentEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    let parsed: OpencodeLine;
    try {
      parsed = JSON.parse(trimmed) as OpencodeLine;
    } catch {
      return null;
    }

    switch (parsed.type) {
      case "text": {
        const text = parsed.part?.text ?? "";
        if (!text) return null;
        return { type: "message", role: "assistant", text, raw: parsed };
      }
      // Not a transcript line: system lines read as Bento speaking, not the agent thinking.
      case "reasoning":
        return null;
      case "tool_use": {
        const status = parsed.part?.state?.status;
        return {
          type: "tool",
          name: parsed.part?.tool ?? "tool",
          phase: status === "running" ? "start" : "end",
          detail: status,
          raw: parsed,
        };
      }
      case "step_start": {
        const ev: AgentEvent = { type: "init", raw: parsed };
        if (parsed.sessionID !== undefined) ev.sessionId = parsed.sessionID;
        return ev;
      }
      case "error": {
        return { type: "result", ok: false, error: describeError(parsed.error), raw: parsed };
      }
      default:
        return null;
    }
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    // An interrupted turn followed by another is not the run failing.
    const failure = events.find(
      (e, index) =>
        e.type === "result" && !e.ok && !(e.interrupted && events.slice(index + 1).some((later) => later.type === "result")),
    );
    const init = events.find((e) => e.type === "init");
    const sessionId = init?.type === "init" ? init.sessionId : undefined;

    if (failure && failure.type === "result") {
      const outcome: RunOutcome = { ok: false, error: failure.error ?? `exit code ${exitCode}` };
      if (sessionId !== undefined) outcome.sessionId = sessionId;
      return outcome;
    }
    const outcome: RunOutcome = { ok: exitCode === 0 };
    if (sessionId !== undefined) outcome.sessionId = sessionId;
    if (!outcome.ok) outcome.error = `exit code ${exitCode}`;
    return outcome;
  },
};

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as { name?: string; message?: string; data?: { message?: string } };
    return record.message ?? record.data?.message ?? record.name ?? JSON.stringify(error);
  }
  return "opencode error";
}
