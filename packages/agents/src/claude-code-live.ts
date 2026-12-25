import type { AgentEvent } from "@bento/core";
import type { LiveAsk, LiveProtocol } from "./adapter.js";
import { readAskQuestions } from "./ask-questions.js";

/**
 * Claude Code's control protocol over stream-json, verified on 2.1.306. An
 * interrupt ends the turn, not the process. AskUserQuestion arrives as a
 * `can_use_tool` request. An answer needs only the stored request id and
 * input, so a reattached server can send it.
 */
export function claudeCodeLiveProtocol(): LiveProtocol {
  let interrupting: string | null = null;
  /**
   * Messages written since the last turn began. The CLI takes all waiting
   * messages into one turn.
   */
  let waitingForTurn = 0;
  let next = 0;
  const prefix = `bento-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const line = (message: unknown) => JSON.stringify(message);
  const reply = (requestId: string, response: unknown) =>
    line({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });

  const message = (text: string) => {
    waitingForTurn += 1;
    return [encodeClaudeMessage(text)];
  };

  return {
    held: 0,
    get working() {
      return waitingForTurn > 0;
    },
    open: (prompt) => (prompt === null ? [] : message(prompt)),
    send: message,

    interrupt() {
      interrupting = `${prefix}-${++next}`;
      return [line({ type: "control_request", request_id: interrupting, request: { subtype: "interrupt" } })];
    },

    answer(ask, answers) {
      const input = (ask.input && typeof ask.input === "object" ? ask.input : {}) as Record<string, unknown>;
      return [reply(ask.id, { behavior: "allow", updatedInput: { ...input, answers } })];
    },

    decline(ask, reason) {
      return [reply(ask.id, { behavior: "deny", message: reason })];
    },

    // Taken mid turn as well (seen on 2.1.358).
    setEnv: (variables) => [line({ type: "update_environment_variables", variables })],

    read(raw) {
      const trimmed = raw.trim();
      /** Matched by content, not prefix: a result line puts `type` near its end. */
      if (trimmed.includes('"subtype":"init"') && trimmed.includes('"type":"system"')) {
        waitingForTurn = 0;
        return { write: [] };
      }
      if (!trimmed.includes('"type":"control_') && !(interrupting && trimmed.includes('"type":"result"'))) {
        return { write: [] };
      }
      let parsed: ClaudeControlLine;
      try {
        parsed = JSON.parse(trimmed) as ClaudeControlLine;
      } catch {
        return { write: [] };
      }
      switch (parsed.type) {
        case "control_request": {
          const request = parsed.request ?? {};
          const id = parsed.request_id;
          if (typeof id !== "string") return { write: [], events: [] };
          if (request.subtype !== "can_use_tool") {
            // Every request gets an answer, or the CLI waits on it.
            return {
              write: [line({ type: "control_response", response: { subtype: "error", request_id: id, error: `Bento does not handle ${String(request.subtype)}` } })],
              events: [],
            };
          }
          if (request.tool_name === "AskUserQuestion") {
            const questions = readAskQuestions(request.input);
            if (questions.length > 0) return { write: [], events: [], asks: [{ id, questions, input: request.input }] };
            return { write: [reply(id, { behavior: "deny", message: "The question could not be shown to anyone." })], events: [] };
          }
          // Other tools are allowed: the sandbox is the boundary.
          return { write: [reply(id, { behavior: "allow", updatedInput: request.input ?? {} })], events: [] };
        }
        case "control_cancel_request":
          return typeof parsed.request_id === "string" ? { write: [], events: [], withdrawn: [parsed.request_id] } : { write: [], events: [] };
        case "control_response":
          // A refused interrupt cut no turn short.
          if (parsed.response?.subtype === "error" && parsed.response.request_id === interrupting) interrupting = null;
          return { write: [], events: [] };
        case "result": {
          interrupting = null;
          /**
           * Only the interrupt's own `error_during_execution` is an
           * interrupted turn. A real failure is never reported as the
           * person's stop.
           */
          if (parsed.is_error === false || parsed.subtype !== "error_during_execution") return { write: [] };
          const ended: AgentEvent = {
            type: "result",
            ok: false,
            interrupted: true,
            error: "Interrupted.",
            raw: parsed,
          };
          if (typeof parsed.session_id === "string") ended.sessionId = parsed.session_id;
          if (typeof parsed.total_cost_usd === "number") ended.costUsd = parsed.total_cost_usd;
          return { write: [], events: [ended] };
        }
        default:
          return { write: [] };
      }
    },
  };
}

export function encodeClaudeMessage(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
}

interface ClaudeControlLine {
  type?: string;
  request_id?: unknown;
  request?: { subtype?: unknown; tool_name?: unknown; input?: unknown };
  response?: { subtype?: unknown; request_id?: unknown };
  subtype?: unknown;
  is_error?: boolean;
  session_id?: unknown;
  total_cost_usd?: unknown;
}
