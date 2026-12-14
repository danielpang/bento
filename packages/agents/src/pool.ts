import type { AgentDelta, AgentEvent, RunOutcome } from "@bento/core";
import { providerBaseUrl, type AgentAdapter, type BuildCommandInput } from "./adapter.js";

const POOLSIDE_BASE_URL = "https://inference.poolside.ai/v1";

interface PoolLine {
  type?: string;
  message?: string;
  reasoning?: string;
  thought?: string;
  name?: string;
  args?: unknown;
  result?: string;
  /** Fatal records, which carry no type at all. */
  error?: string;
}

/**
 * Poolside's CLI, headless, read off pool 1.0.16. The model travels as
 * POOLSIDE_STANDALONE_MODEL beside the base URL that enables standalone mode.
 * Nothing prints a run id, so no session is resumed. Exit codes are
 * authoritative (0 done, 4 could not do it).
 */
export const poolAdapter: AgentAdapter = {
  cli: "pool",
  requiredEnv: ["POOLSIDE_API_KEY"],
  // Any OpenAI-compatible endpoint. Unset means Poolside Platform.
  optionalEnv: ["POOLSIDE_STANDALONE_BASE_URL"],
  /** The base URL and the key that rides with it are the whole wiring. */
  modelProxy: { keys: ["POOLSIDE_API_KEY"] },

  mcp: {
    renderConfig(servers) {
      // The whole server map is written each run so a reused sandbox keeps no
      // old grant.
      const lines = ["mcp_servers:"];
      if (servers.length === 0) lines[0] = "mcp_servers: {}";
      for (const server of servers) {
        lines.push(
          `  ${JSON.stringify(server.slug)}:`,
          "    transport:",
          `      type: ${server.transport}`,
          `      url: ${JSON.stringify(server.url)}`,
        );
        const headers = Object.entries(server.headers);
        if (headers.length > 0) {
          lines.push("      headers:");
          for (const [name, value] of headers) lines.push(`        - ${JSON.stringify(`${name}: ${value}`)}`);
        }
      }
      return [{ path: "~/.config/poolside/settings.yaml", content: `${lines.join("\n")}\n` }];
    },
  },

  env(input: BuildCommandInput): Record<string, string> {
    return {
      POOLSIDE_STANDALONE_BASE_URL: providerBaseUrl(input.credentials, "POOLSIDE_STANDALONE_BASE_URL", POOLSIDE_BASE_URL),
      POOLSIDE_STANDALONE_MODEL: input.model,
    };
  },

  buildCommand(input: BuildCommandInput): string[] {
    const argv = [
      "pool",
      "exec",
      "-o",
      "json",
      "--unsafe-auto-allow",
      "--sandbox",
      "disabled",
      "-d",
      input.cwd,
    ];
    // Attached with =: a bare --continue means "the last run", and a detached
    // value would read as the prompt. Unused today.
    if (input.resumeSessionId) argv.push(`--continue=${input.resumeSessionId}`);
    if (input.extraArgs?.length) argv.push(...input.extraArgs);
    argv.push("-p", input.prompt);
    return argv;
  },

  parseEvent(line: string): AgentEvent | null {
    const parsed = parseLine(line);
    if (!parsed) return null;

    // A fatal record has an error and no type.
    if (!parsed.type && parsed.error) {
      return { type: "result", ok: false, error: parsed.error, raw: parsed };
    }

    switch (parsed.type) {
      case "assistantMessage": {
        const text = parsed.message ?? "";
        if (!text) return null;
        return { type: "message", role: "assistant", text, raw: parsed };
      }
      case "thought": {
        // The turn's thinking. The earlier reasoning records are consumed by
        // parseDelta.
        const text = parsed.thought ?? "";
        if (!text) return null;
        return { type: "message", role: "system", text, raw: parsed };
      }
      case "toolCall": {
        return {
          type: "tool",
          name: parsed.name ?? "tool",
          phase: "start",
          detail: parsed.args,
          raw: parsed,
        };
      }
      case "toolCallResult": {
        // The record names no tool, so none is guessed.
        return { type: "tool", name: "tool", phase: "end", raw: parsed };
      }
      case "oauth_url": {
        return {
          type: "result",
          ok: false,
          error:
            "Poolside wants a browser login, which a sandbox cannot do. Check the saved POOLSIDE_API_KEY.",
          raw: parsed,
        };
      }
      default:
        return null;
    }
  },

  /** reasoning records arrive whole and are repeated by thought: consumed as chatter. */
  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    const parsed = parseLine(line);
    if (!parsed || parsed.type !== "reasoning") return null;
    return { channel: "thinking", text: "" };
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const failure = events.findLast((e) => e.type === "result" && !e.ok);
    if (failure && failure.type === "result") {
      return { ok: false, error: failure.error ?? `exit code ${exitCode}` };
    }
    if (exitCode === 0) return { ok: true };
    // 4 means the agent could not do the task, not that the CLI fell over.
    return {
      ok: false,
      error:
        exitCode === 4
          ? "pool reported the task as not completed (exit code 4)"
          : `pool stopped before reporting a result (exit code ${exitCode})`,
    };
  },
};

function parseLine(line: string): PoolLine | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as PoolLine;
  } catch {
    return null;
  }
}
