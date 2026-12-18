import type { AgentDelta, AgentEvent, RunOutcome } from "@bento/core";
import { isOllamaModel, ollamaModelId, ollamaServerUrl } from "@bento/core";
import {
  lastResultEvent,
  type AgentAdapter,
  type BuildCommandInput,
  type RecoveredMessage,
} from "./adapter.js";
import { claudeCodeLiveProtocol } from "./claude-code-live.js";

interface ClaudeContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  id?: string;
  tool_use_id?: string;
}

interface ClaudeLine {
  type: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  is_error?: boolean;
  result?: string;
  /** On error results: the reasons, when `result` is absent (a failed resume). */
  errors?: unknown[];
  total_cost_usd?: number;
  num_turns?: number;
  message?: { role?: string; content?: ClaudeContentBlock[] };
  event?: {
    type?: string;
    delta?: { type?: string; text?: string; thinking?: string };
  };
}

/**
 * Claude Code headless with stream-json. Permission checks are skipped: never
 * run this command outside a sandbox.
 */
export const claudeCodeAdapter: AgentAdapter = {
  cli: "claude-code",
  requiredEnv: ["ANTHROPIC_API_KEY"],
  optionalEnv: ["ANTHROPIC_BASE_URL"],
  // A subscription token (claude setup-token) works in place of an API key.
  authAlternatives: ["CLAUDE_CODE_OAUTH_TOKEN"],
  configPaths: [".claude", ".claude.json"],
  /**
   * ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY (sent as x-api-key) are the
   * whole wiring. A login token is never proxied.
   */
  modelProxy: { keys: ["ANTHROPIC_API_KEY"] },

  /**
   * For ollama/ models every Anthropic credential is overwritten, not
   * omitted: the local process driver inherits the server's environment. All
   * four model slots name the one model, since Ollama has no Claude models
   * for background calls.
   */
  env(input: BuildCommandInput): Record<string, string> {
    if (!isOllamaModel(input.model)) return {};
    const model = ollamaModelId(input.model);
    return {
      ANTHROPIC_BASE_URL: ollamaServerUrl(input.credentials?.OLLAMA_BASE_URL),
      // Ollama Cloud checks this bearer; a keyless server ignores the
      // placeholder.
      ANTHROPIC_AUTH_TOKEN: input.credentials?.OLLAMA_API_KEY || "ollama",
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
    };
  },

  /**
   * The config file sits outside the workspace so the gateway token cannot be
   * committed, and --strict-mcp-config keeps a repository's .mcp.json from
   * adding servers.
   */
  mcp: {
    renderConfig(servers) {
      const mcpServers = Object.fromEntries(
        servers.map((s) => [s.slug, { type: s.transport, url: s.url, headers: s.headers }]),
      );
      return [{ path: "/opt/bento/mcp/claude.json", content: JSON.stringify({ mcpServers }, null, 2) }];
    },
    extraArgs() {
      return ["--mcp-config", "/opt/bento/mcp/claude.json", "--strict-mcp-config"];
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    return ["claude", "-p", input.prompt, ...sharedFlags(input)];
  },

  /** Each stdin JSON line is a user turn. Messages sent mid turn queue behind it. */
  live: {
    delivery: "queue",
    interrupts: true,
    buildCommand(input: BuildCommandInput): string[] {
      // No positional prompt: it arrives as the first stdin message.
      const argv = ["claude", "-p", "--input-format", "stream-json", ...sharedFlags(input)];
      // Without this the CLI disables AskUserQuestion. See
      // claude-code-live.ts.
      if (input.askUser) argv.push("--permission-prompt-tool", "stdio");
      return argv;
    },
    connect: () => claudeCodeLiveProtocol(),
  },

  /**
   * Raw Anthropic streaming events (--include-partial-messages). Text and
   * thinking are forwarded; the rest is consumed to stay out of the failure
   * tail.
   */
  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    let parsed: ClaudeLine;
    try {
      parsed = JSON.parse(trimmed) as ClaudeLine;
    } catch {
      return null;
    }
    /** Wordless heartbeats every thirty seconds of a long tool call. Consumed. */
    if (parsed.type === "tool_progress") return { channel: "text", text: "" };
    if (parsed.type !== "stream_event") return null;
    const delta = parsed.event?.delta;
    if (parsed.event?.type === "content_block_delta" && delta) {
      if (delta.type === "text_delta" && delta.text) return { channel: "text", text: delta.text };
      if (delta.type === "thinking_delta" && delta.thinking) return { channel: "thinking", text: delta.thinking };
    }
    return { channel: "text", text: "" };
  },

  /**
   * Sessions live at ~/.claude/projects/<slugified cwd>/<sessionId>.jsonl.
   * The slug dashes every character outside [A-Za-z0-9], sidechain entries
   * are subagents, and entries of one API message share the message.id the
   * stream also carries.
   */
  sessionRecovery: {
    readLogCommand(sessionId: string, cwd: string): string[] {
      const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
      // The slug and validated session id are shell-safe; $HOME resolves in
      // the sandbox.
      return ["sh", "-c", `cat "$HOME/.claude/projects/${slug}/${sessionId}.jsonl"`];
    },

    /** Copied as is, the record resumes from another directory (checked against the real CLI). */
    hostLogPath(sessionId: string, cwd: string, home: string): string {
      return `${home.replace(/\/+$/, "")}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;
    },

    parseLog(raw: string): RecoveredMessage[] {
      const order: string[] = [];
      const texts = new Map<string, string>();
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let entry: {
          type?: string;
          isSidechain?: boolean;
          message?: { id?: string; content?: ClaudeContentBlock[] };
        };
        try {
          entry = JSON.parse(trimmed) as typeof entry;
        } catch {
          continue;
        }
        if (entry.type !== "assistant" || entry.isSidechain) continue;
        const id = entry.message?.id;
        if (typeof id !== "string" || !id) continue;
        const text = (entry.message?.content ?? [])
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n");
        if (!text) continue;
        if (texts.has(id)) texts.set(id, `${texts.get(id)}\n${text}`);
        else {
          order.push(id);
          texts.set(id, text);
        }
      }
      return order.map((id) => {
        const text = texts.get(id)!;
        return {
          text,
          raw: {
            type: "assistant",
            recovered: true,
            message: { id, role: "assistant", content: [{ type: "text", text }] },
          },
        };
      });
    },

    /**
     * Text is keyed by the API message id, as in the session file. Tool
     * events use their own namespaces (`tool_use:<id>`, `tool_result:<id>`)
     * so they cannot collide with the text or each other.
     */
    persistedIds(event: AgentEvent): string[] {
      const raw = event.raw as { message?: { id?: unknown; content?: ClaudeContentBlock[] } } | undefined;
      if (event.type === "message" && event.role === "assistant") {
        const id = raw?.message?.id;
        return typeof id === "string" && id !== "" ? [id] : [];
      }
      if (event.type === "tool") {
        const blocks = raw?.message?.content ?? [];
        if (event.phase === "start") {
          const id = blocks.find((b) => b.type === "tool_use")?.id;
          return typeof id === "string" && id !== "" ? [`tool_use:${id}`] : [];
        }
        const id = blocks.find((b) => b.type === "tool_result")?.tool_use_id;
        return typeof id === "string" && id !== "" ? [`tool_result:${id}`] : [];
      }
      return [];
    },
  },

  parseEvent(line: string): AgentEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    let parsed: ClaudeLine;
    try {
      parsed = JSON.parse(trimmed) as ClaudeLine;
    } catch {
      return null;
    }

    if (parsed.type === "system" && parsed.subtype === "init") {
      const ev: AgentEvent = { type: "init", raw: parsed };
      if (parsed.session_id !== undefined) ev.sessionId = parsed.session_id;
      if (parsed.model !== undefined) ev.model = parsed.model;
      return ev;
    }

    if (parsed.type === "assistant" || parsed.type === "user") {
      const blocks = parsed.message?.content ?? [];
      const toolUse = blocks.find((b) => b.type === "tool_use");
      if (toolUse) {
        return {
          type: "tool",
          name: toolUse.name ?? "unknown",
          phase: "start",
          detail: toolUse.input,
          raw: parsed,
        };
      }
      const toolResult = blocks.find((b) => b.type === "tool_result");
      if (toolResult) {
        return { type: "tool", name: "tool_result", phase: "end", detail: toolResult.content, raw: parsed };
      }
      const text = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      if (text) {
        return { type: "message", role: parsed.type === "assistant" ? "assistant" : "user", text, raw: parsed };
      }
      return null;
    }

    if (parsed.type === "result") {
      const ev: AgentEvent = { type: "result", ok: parsed.is_error === false, raw: parsed };
      if (parsed.session_id !== undefined) ev.sessionId = parsed.session_id;
      if (parsed.total_cost_usd !== undefined) ev.costUsd = parsed.total_cost_usd;
      if (parsed.num_turns !== undefined) ev.numTurns = parsed.num_turns;
      /**
       * The reason may be in `result`, in `errors`, or absent: checked in
       * that order, then the subtype.
       */
      if (parsed.is_error) {
        const listed = (parsed.errors ?? [])
          .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
          .join("; ");
        ev.error =
          parsed.result ??
          (listed ||
            (parsed.subtype ? `Claude Code reported ${parsed.subtype.replaceAll("_", " ")}` : undefined));
      }
      return ev;
    }

    return null;
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const result = lastResultEvent(events);
    if (!result) {
      return { ok: false, error: `Claude Code stopped before reporting a result (exit code ${exitCode})` };
    }
    const outcome: RunOutcome = { ok: result.ok && exitCode === 0 };
    if (result.sessionId !== undefined) outcome.sessionId = result.sessionId;
    if (result.costUsd !== undefined) outcome.costUsd = result.costUsd;
    if (result.numTurns !== undefined) outcome.numTurns = result.numTurns;
    if (!outcome.ok) outcome.error = result.error ?? `exit code ${exitCode}`;
    return outcome;
  },
};

function sharedFlags(input: BuildCommandInput): string[] {
  const flags = [
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--dangerously-skip-permissions",
    "--model",
    input.customProvider?.modelId ?? ollamaModelId(input.model),
  ];
  if (input.resumeSessionId) flags.push("--resume", input.resumeSessionId);
  if (input.extraArgs?.length) flags.push(...input.extraArgs);
  return flags;
}
