import type { AgentDelta, AgentEvent } from "@bento/core";
import type { BuildCommandInput, LiveProtocol } from "./adapter.js";
import { METHOD_NOT_FOUND, readRpcLine, RpcCalls, type RpcLine } from "./live-wire.js";

/**
 * Live opencode over `opencode acp` (JSON-RPC 2.0 on stdio), verified on
 * 1.19.3. The model is set by `session/set_config_option`. opencode queues a
 * `session/prompt` sent mid turn, so the turn ends when none is outstanding.
 * Text arrives only as `agent_message_chunk` fragments, assembled here.
 */
export function opencodeAcpProtocol(input: BuildCommandInput, how: { attach: boolean }): LiveProtocol {
  const rpc = new RpcCalls<"initialize" | "session" | "model" | "prompt">(true);
  const resuming = input.resumeSessionId;
  let sessionId: string | undefined = how.attach ? resuming : undefined;
  let ready = how.attach && Boolean(sessionId);
  let failed = how.attach && !sessionId;
  const held: string[] = [];
  let outstanding = 0;
  let turnUsage: { input: number; output: number } | null = null;
  let stop: string | null = null;
  let interrupting = false;
  let cancelled = false;
  /**
   * "held" until the prompt goes out, then "sent" with the cancel behind it.
   * opencode 1.19.3 answers that prompt with an internal error, read as the
   * stop.
   */
  let deferredCancel: "held" | "sent" | null = null;
  let draft: { messageId: string | undefined; role: "assistant" | "system"; text: string } | null = null;

  const prompt = (text: string) => {
    outstanding += 1;
    return rpc.request("prompt", "session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  };
  const release = () => {
    const lines = held.splice(0).map(prompt);
    if (deferredCancel === "held" && lines.length > 0) {
      deferredCancel = "sent";
      interrupting = true;
      lines.push(rpc.notify("session/cancel", { sessionId }));
    }
    return lines;
  };

  const flush = (): AgentEvent[] => {
    const done = draft;
    draft = null;
    // Reasoning streams live on the thinking channel only, as Claude Code's and Codex's do.
    if (!done || !done.text || done.role !== "assistant") return [];
    const raw = {
      type: "text",
      acp: true,
      sessionID: sessionId,
      // No part id: ACP names only the message. Recovery matches a one-part
      // message by message id.
      part: { messageID: done.messageId, type: "text", text: done.text },
    };
    return [{ type: "message", role: done.role, text: done.text, raw }];
  };

  const fail = (error: string, raw: unknown): { write: string[]; events: AgentEvent[] } => {
    failed = true;
    held.length = 0;
    return { write: [], events: [...flush(), { type: "result", ok: false, error, raw }] };
  };

  return {
    get held() {
      return held.length;
    },

    open(text) {
      if (text !== null && !failed) held.push(text);
      if (how.attach) return ready ? release() : [];
      return [
        rpc.request("initialize", "initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }),
      ];
    },

    send(text) {
      if (failed) return null;
      if (!ready) {
        held.push(text);
        return [];
      }
      return [prompt(text)];
    },

    interrupt() {
      if (sessionId && outstanding > 0) {
        interrupting = true;
        return [rpc.notify("session/cancel", { sessionId })];
      }
      // A prompt still waiting on the handshake is cancelled as it goes out.
      if (held.length > 0 && !failed) {
        deferredCancel = "held";
        return [];
      }
      return null;
    },

    read(line) {
      const message = readRpcLine(line);
      if (!message) return { write: [] };
      if (message.kind === "request") return { write: [answer(rpc, message)], events: [] };

      if (message.kind === "response") {
        const tag = rpc.settle(message.id);
        if (!tag) return { write: [], events: [] };
        const said = message.error?.message ?? "no reason given";
        switch (tag) {
          case "initialize":
            if (message.error) return fail(`opencode could not initialize: ${said}`, message);
            return {
              write: [
                resuming
                  ? rpc.request("session", "session/resume", { sessionId: resuming, cwd: input.cwd, mcpServers: [] })
                  : rpc.request("session", "session/new", { cwd: input.cwd, mcpServers: [] }),
              ],
              events: [],
            };
          case "session": {
            if (message.error) {
              return fail(`opencode could not ${resuming ? `resume session ${resuming}` : "start a session"}: ${said}`, message);
            }
            const id = resuming ?? (message.result as { sessionId?: unknown } | undefined)?.sessionId;
            if (typeof id !== "string") return fail("opencode started a session without naming it", message);
            sessionId = id;
            return {
              write: [rpc.request("model", "session/set_config_option", { sessionId: id, configId: "model", value: input.model })],
              events: [{ type: "init", sessionId: id, model: input.model, raw: message }],
            };
          }
          case "model":
            if (message.error) return fail(`opencode cannot use model ${input.model}: ${said}`, message);
            ready = true;
            return { write: release(), events: [] };
          case "prompt": {
            outstanding = Math.max(0, outstanding - 1);
            const events = flush();
            const result = message.result as { stopReason?: unknown; usage?: { inputTokens?: unknown; outputTokens?: unknown } } | undefined;
            if (message.error && deferredCancel === "sent") {
              cancelled = true;
            } else if (message.error) {
              stop = `opencode failed the turn: ${said}`;
            } else {
              if (interrupting && result?.stopReason === "cancelled") cancelled = true;
              else if (result?.stopReason !== "end_turn" && !stop) stop = stopReasonError(result?.stopReason);
              const used = result?.usage;
              if (used && (typeof used.inputTokens === "number" || typeof used.outputTokens === "number")) {
                turnUsage ??= { input: 0, output: 0 };
                if (typeof used.inputTokens === "number") turnUsage.input += used.inputTokens;
                if (typeof used.outputTokens === "number") turnUsage.output += used.outputTokens;
              }
            }
            if (outstanding > 0) return { write: [], events };
            const end: Extract<AgentEvent, { type: "result" }> = { type: "result", ok: stop === null && !cancelled, raw: message };
            if (sessionId) end.sessionId = sessionId;
            if (stop) end.error = stop;
            else if (cancelled) {
              end.interrupted = true;
              end.error = "Interrupted.";
            }
            interrupting = false;
            cancelled = false;
            deferredCancel = null;
            if (turnUsage) {
              end.inputTokens = turnUsage.input;
              end.outputTokens = turnUsage.output;
            }
            stop = null;
            turnUsage = null;
            return { write: [], events: [...events, end] };
          }
        }
        return { write: [], events: [] };
      }

      if (message.method !== "session/update") return { write: [], events: [] };
      const update = (message.params as { update?: AcpUpdate } | undefined)?.update;
      return readUpdate(update, message.params);
    },
  };

  function readUpdate(update: AcpUpdate | undefined, raw: unknown): { write: string[]; events: AgentEvent[] } {
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const role = update.sessionUpdate === "agent_message_chunk" ? "assistant" : "system";
        const text = update.content?.type === "text" && typeof update.content.text === "string" ? update.content.text : "";
        const events = draft && (draft.messageId !== update.messageId || draft.role !== role) ? flush() : [];
        draft ??= { messageId: update.messageId, role, text: "" };
        draft.text += text;
        return { write: [], events };
      }
      case "tool_call":
        return {
          write: [],
          events: [...flush(), { type: "tool", name: toolName(update), phase: "start", detail: update.status, raw }],
        };
      case "tool_call_update":
        if (update.status !== "completed" && update.status !== "failed") return { write: [], events: [] };
        return {
          write: [],
          events: [...flush(), { type: "tool", name: toolName(update), phase: "end", detail: update.status, raw }],
        };
      default:
        return { write: [], events: [] };
    }
  }
}

interface AcpUpdate {
  sessionUpdate?: string;
  messageId?: string;
  content?: { type?: string; text?: unknown };
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: { command?: unknown };
}

function toolName(update: AcpUpdate): string {
  const command = update.rawInput?.command;
  if (typeof command === "string" && command) return command;
  return update.title ?? update.kind ?? "tool";
}

function stopReasonError(reason: unknown): string {
  switch (reason) {
    case "max_tokens":
      return "opencode stopped: the model reached its output limit";
    case "max_turn_requests":
      return "opencode stopped: the turn reached its step limit";
    case "refusal":
      return "opencode stopped: the model refused";
    case "cancelled":
      return "opencode cancelled the turn";
    default:
      return `opencode stopped: ${typeof reason === "string" ? reason : "no reason given"}`;
  }
}

/**
 * Picks the allowing option, preferably session-long. File system and
 * terminal calls are refused: Bento advertises neither.
 */
function answer(rpc: RpcCalls<string>, request: Extract<RpcLine, { kind: "request" }>): string {
  if (request.method === "session/request_permission") {
    const options = (request.params as { options?: { optionId?: string; kind?: string }[] } | undefined)?.options ?? [];
    const pick = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once");
    return pick?.optionId
      ? rpc.reply(request.id, { outcome: { outcome: "selected", optionId: pick.optionId } })
      : rpc.reply(request.id, { outcome: { outcome: "cancelled" } });
  }
  return rpc.refuse(request.id, METHOD_NOT_FOUND, `Bento does not answer ${request.method}`);
}

export function parseAcpDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
  if (!line.includes('"session/update"') || !/"agent_(message|thought)_chunk"/.test(line)) return null;
  const message = readRpcLine(line);
  if (message?.kind !== "notification") return null;
  const update = (message.params as { update?: AcpUpdate } | undefined)?.update;
  const text = update?.content?.type === "text" && typeof update.content.text === "string" ? update.content.text : "";
  if (update?.sessionUpdate === "agent_message_chunk") return { channel: "text", text };
  if (update?.sessionUpdate === "agent_thought_chunk") return { channel: "thinking", text };
  return null;
}
