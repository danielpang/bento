import type { AgentEvent, RunOutcome } from "@bento/core";
import { lastResultEvent, type AgentAdapter, type BuildCommandInput } from "./adapter.js";

/**
 * The one compact JSON object `fx ask --json` prints (fx 0.0.9).
 * https://fx.sh/docs/using-fx/fx-ask
 */
interface FxAskJson {
  output?: string;
  final_output?: string;
  exit_code?: number;
  model?: string;
  session_id?: string;
  steps?: number;
  error?: string;
  tool_calls?: { name?: string; status?: string }[];
}

/**
 * Vercel's fx CLI in headless `ask` mode, through AI Gateway
 * (`AI_GATEWAY_API_KEY`, Gateway slugs). It prints one object at exit, whose
 * session id feeds `--resume`. `--full-access`: the sandbox is the boundary.
 * `FX_MODEL` picks the model. https://fx.sh/docs
 */
export const fxAdapter: AgentAdapter = {
  cli: "fx",
  requiredEnv: ["AI_GATEWAY_API_KEY"],
  configPaths: [".fx"],
  // No modelProxy: fx documents no base URL for its Gateway route, so the key
  // still reaches the sandbox.

  files(input: BuildCommandInput) {
    const provider = input.customProvider;
    if (!provider) return [];
    return [{
      path: "~/.fx/settings.json",
      content: JSON.stringify({
        providers: {
          [provider.slug]: {
            protocol: "openai-chat-completions",
            base_url: provider.baseUrl,
            auth: { type: "bearer", env: "BENTO_CUSTOM_PROVIDER_API_KEY" },
          },
        },
        models: { [provider.slug]: provider.modelId },
      }),
    }];
  },

  env(input: BuildCommandInput): Record<string, string> {
    return {
      // A bare Gateway slug; Bento's vercel/ catalog prefix is stripped.
      FX_MODEL: input.customProvider?.modelId ?? gatewaySlug(input.model),
      ...(input.customProvider ? { FX_PROVIDER: input.customProvider.slug } : {}),
      FX_PERMISSION_MODE: "full-access",
      FX_AUTO_UPGRADE: "0",
      FX_NO_OPEN_BROWSER: "1",
    };
  },

  /**
   * ~/.fx/mcp.json, overwritten each run. fx 0.0.9 rejects an Authorization
   * header, so the grant goes through bearer_token_env. required stays false
   * so a down gateway does not block the turn.
   */
  mcp: {
    renderConfig(servers) {
      const mcp = Object.fromEntries(
        servers.map((s) => [
          s.slug,
          {
            type: s.transport === "sse" ? "sse" : "http",
            url: s.url,
            ...(grantToken(s.headers) ? { bearer_token_env: FX_GRANT_ENV } : {}),
            enabled: true,
            required: false,
          },
        ]),
      );
      return [
        {
          path: "~/.fx/mcp.json",
          content: JSON.stringify({ mcp }, null, 2),
        },
      ];
    },
    env(servers) {
      const token = servers.map((s) => grantToken(s.headers)).find(Boolean);
      return token ? { [FX_GRANT_ENV]: token } : {};
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    const cmd = ["fx", "ask", "--json", "--full-access", "--no-color"];
    if (input.resumeSessionId) cmd.push("--resume", input.resumeSessionId);
    if (input.extraArgs?.length) cmd.push(...input.extraArgs);
    // So a prompt that looks like a flag is still the prompt.
    cmd.push("--", input.prompt);
    return cmd;
  },

  parseEvent(line: string): AgentEvent | null {
    const parsed = parseAskJson(line);
    if (!parsed) return null;

    const sessionId = nonempty(parsed.session_id);
    const failed = parsed.exit_code !== undefined && parsed.exit_code !== 0;
    if (failed || parsed.error) {
      const ev: AgentEvent = { type: "result", ok: false, raw: parsed };
      if (sessionId) ev.sessionId = sessionId;
      const error = nonempty(parsed.error);
      if (error) ev.error = error;
      return ev;
    }

    const text = nonempty(parsed.final_output) ?? nonempty(parsed.output);
    if (text) {
      return { type: "message", role: "assistant", text, raw: parsed };
    }

    const ev: AgentEvent = { type: "result", ok: true, raw: parsed };
    if (sessionId) ev.sessionId = sessionId;
    if (parsed.steps !== undefined) ev.numTurns = parsed.steps;
    return ev;
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const result = lastResultEvent(events);
    const message = events.find((event) => event.type === "message" && event.role === "assistant");
    const sessionId = sessionIdOf(result) ?? sessionIdOf(message);
    if (result && !result.ok) {
      const outcome: RunOutcome = { ok: false, error: result.error ?? `exit code ${exitCode}` };
      if (sessionId) outcome.sessionId = sessionId;
      return outcome;
    }
    if (exitCode !== 0) {
      const outcome: RunOutcome = {
        ok: false,
        error: `fx stopped before reporting a result (exit code ${exitCode})`,
      };
      if (sessionId) outcome.sessionId = sessionId;
      return outcome;
    }
    if (!message && !result) {
      return { ok: false, error: "fx finished without readable output" };
    }
    const outcome: RunOutcome = { ok: true };
    if (sessionId) outcome.sessionId = sessionId;
    const turns = result?.numTurns ?? stepsOf(message);
    if (turns !== undefined) outcome.numTurns = turns;
    return outcome;
  },
};

const FX_GRANT_ENV = "BENTO_MCP_GRANT";

function gatewaySlug(model: string): string {
  return model.startsWith("vercel/") ? model.slice("vercel/".length) : model;
}

function grantToken(headers: Record<string, string>): string | undefined {
  const value = headers.Authorization ?? headers.authorization;
  if (!value) return undefined;
  return nonempty(value.replace(/^Bearer\s+/i, ""));
}

function parseAskJson(line: string): FxAskJson | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: FxAskJson;
  try {
    parsed = JSON.parse(trimmed) as FxAskJson;
  } catch {
    return null;
  }
  // Only fx's document puts exit_code next to final_output.
  if (typeof parsed.exit_code !== "number") return null;
  if (parsed.final_output === undefined && parsed.session_id === undefined && parsed.error === undefined) {
    return null;
  }
  return parsed;
}

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function sessionIdOf(event: AgentEvent | undefined): string | undefined {
  if (!event) return undefined;
  if (event.type === "init" || event.type === "result") {
    if (event.sessionId) return event.sessionId;
  }
  const raw = event.raw as FxAskJson | undefined;
  return nonempty(raw?.session_id);
}

function stepsOf(event: AgentEvent | undefined): number | undefined {
  const raw = event?.raw as FxAskJson | undefined;
  return raw?.steps;
}
