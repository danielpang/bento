import type { AgentDelta, AgentEvent, RunOutcome } from "@bento/core";
import { lastResultEvent, type AgentAdapter, type BuildCommandInput } from "./adapter.js";

interface AntigravityStep {
  conversation_id?: string;
  step_index?: number;
  /** ACTIVE while the step runs, DONE when it finishes. */
  state?: string;
  /** Closed vocabulary: user_input, agent_response, tool, checkpoint. */
  step_type?: string;
  text_delta?: string;
  text?: string;
  tool_info?: {
    name?: string;
    parameters?: unknown;
    output?: unknown;
    error?: { type?: string; message?: string };
  };
  subagent_info?: {
    subagents?: { type_name?: string; role?: string; conversation_id?: string; log_uri?: string }[];
  };
}

interface AntigravityResult {
  conversation_id?: string;
  /** SUCCESS on a run that produced a response; the failure's name otherwise. */
  status?: string;
  response?: string;
  error?: unknown;
  duration_seconds?: number;
  num_turns?: number;
  /** Tool actions the agent was refused, named rather than silently skipped. */
  denied_actions?: unknown[];
}

interface AntigravityLine {
  /** init, step_update or result; the payload sits under the same key. */
  event?: string;
  conversation_id?: string;
  init?: { cwd?: string; tools?: string[]; permission_mode?: string; model?: string; agent?: string };
  step_update?: AntigravityStep;
  result?: AntigravityResult;
}

/**
 * Google's Antigravity CLI (`agy`), headless. NDJSON envelopes: one `init`,
 * `step_update`s, one `result`. The conversation id resumes with
 * `--conversation`. No live stdin session: `--input-format stream-json` is
 * unverified on the real CLI.
 */
export const antigravityAdapter: AgentAdapter = {
  cli: "antigravity",
  // GEMINI_API_KEY is the headless route (no Google sign in in a sandbox):
  // the toolchain sets modelProvider "gemini" in settings.json.
  requiredEnv: ["GEMINI_API_KEY"],
  optionalEnv: ["GOOGLE_GEMINI_BASE_URL"],
  /**
   * GOOGLE_GEMINI_BASE_URL plus GEMINI_API_KEY is the whole wiring. The proxy
   * reads the token from x-goog-api-key, the key query parameter, or a
   * bearer.
   */
  modelProxy: { keys: ["GEMINI_API_KEY"] },
  // Local mode only, when sharing is on: ~/.gemini may hold the stored login.
  configPaths: [".gemini"],

  /**
   * `agy` reads MCP servers from its config directory, overwritten each run.
   * Skipped when local mode mounts the real ~/.gemini read-only.
   */
  mcp: {
    renderConfig(servers) {
      const mcpServers = Object.fromEntries(
        servers.map((s) => [s.slug, { serverUrl: s.url, headers: s.headers }]),
      );
      return [
        {
          path: "~/.gemini/config/mcp_config.json",
          content: JSON.stringify({ mcpServers }, null, 2),
        },
      ];
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    // The prompt must follow -p directly: agy rejects a valueless prompt
    // flag.
    const cmd = [
      "agy",
      "-p",
      input.prompt,
      "--output-format",
      "stream-json",
      // The container is the boundary; otherwise every tool call waits for
      // approval.
      "--dangerously-skip-permissions",
      "--model",
      input.model,
    ];
    if (input.resumeSessionId) cmd.push("--conversation", input.resumeSessionId);
    if (input.extraArgs?.length) cmd.push(...input.extraArgs);
    return cmd;
  },

  /** ACTIVE updates only: the DONE update becomes the transcript's message. */
  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    const parsed = parseLine(line);
    if (!parsed || parsed.event !== "step_update") return null;
    const step = parsed.step_update;
    if (step?.step_type !== "agent_response" || step.state === "DONE") return null;
    return { channel: "text", text: step.text_delta ?? "" };
  },

  parseEvent(line: string): AgentEvent | null {
    const parsed = parseLine(line);
    if (!parsed) return null;

    if (parsed.event === "init") {
      const ev: AgentEvent = { type: "init", raw: parsed };
      const sessionId = parsed.conversation_id;
      if (sessionId !== undefined) ev.sessionId = sessionId;
      if (parsed.init?.model !== undefined) ev.model = parsed.init.model;
      return ev;
    }

    if (parsed.event === "step_update") {
      const step = parsed.step_update;
      if (!step) return null;
      const phase = step.state === "DONE" ? "end" : "start";

      if (step.subagent_info) {
        const named = step.subagent_info.subagents?.[0]?.type_name;
        return {
          type: "tool",
          name: named ? `subagent ${named}` : "subagent",
          phase,
          detail: step.subagent_info,
          raw: parsed,
        };
      }

      if (step.step_type === "tool") {
        const info = step.tool_info;
        return {
          type: "tool",
          name: info?.name ?? "tool",
          phase,
          detail: phase === "start" ? info?.parameters : (info?.error ?? info?.output),
          raw: parsed,
        };
      }

      if (step.step_type === "agent_response" && phase === "end") {
        // The finished text, the only copy the transcript keeps.
        const text = step.text ?? step.text_delta ?? "";
        if (!text) return null;
        return { type: "message", role: "assistant", text, raw: parsed };
      }

      return null;
    }

    if (parsed.event === "result") {
      const result = parsed.result ?? {};
      const ok = (result.status ?? "").toUpperCase() === "SUCCESS";
      const ev: AgentEvent = { type: "result", ok, raw: parsed };
      const sessionId = result.conversation_id ?? parsed.conversation_id;
      if (sessionId !== undefined) ev.sessionId = sessionId;
      if (result.num_turns !== undefined) ev.numTurns = result.num_turns;
      if (!ok) {
        const reason = describeError(result.error);
        ev.error = reason ?? (result.status ? `agy reported ${result.status.toLowerCase()}` : undefined);
      }
      return ev;
    }

    return null;
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const result = lastResultEvent(events);
    const init = events.find((e) => e.type === "init");
    const sessionId = result?.sessionId ?? (init?.type === "init" ? init.sessionId : undefined);
    if (!result) {
      const outcome: RunOutcome = {
        ok: false,
        error: `agy stopped before reporting a result (exit code ${exitCode})`,
      };
      if (sessionId !== undefined) outcome.sessionId = sessionId;
      return outcome;
    }
    // agy exits 1 on failure, 42 on bad arguments and 53 on the turn limit,
    // so a non-zero exit overrides the terminal event.
    const outcome: RunOutcome = { ok: result.ok && exitCode === 0 };
    if (sessionId !== undefined) outcome.sessionId = sessionId;
    if (result.numTurns !== undefined) outcome.numTurns = result.numTurns;
    if (!outcome.ok) outcome.error = result.error ?? `exit code ${exitCode}`;
    return outcome;
  },
};

function parseLine(line: string): AntigravityLine | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as AntigravityLine;
  } catch {
    return null;
  }
}

function describeError(error: unknown): string | undefined {
  if (typeof error === "string") return error.trim() || undefined;
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; type?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message;
    if (typeof record.type === "string" && record.type.trim()) return record.type;
  }
  return undefined;
}
