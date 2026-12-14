import type { AgentDelta, AgentEvent } from "@bento/core";
import type { AskQuestion, BuildCommandInput, LiveAsk, LiveProtocol } from "./adapter.js";
import { METHOD_NOT_FOUND, readRpcLine, RpcCalls, type RpcLine } from "./live-wire.js";

/**
 * Live Codex over `codex app-server` (JSON-RPC on stdio), verified on
 * codex-cli 0.163.0. A message is always `turn/start`, which steers a running
 * turn. A turn's usage is the sum of `last` over `thread/tokenUsage/updated`.
 * Every server request must be answered.
 */
export function codexAppServerProtocol(
  input: BuildCommandInput,
  how: { attach: boolean },
  options: { model: string },
): LiveProtocol {
  const rpc = new RpcCalls<"initialize" | "thread" | "turn" | "interrupt">(false);
  const resuming = input.resumeSessionId;
  let threadId: string | undefined = how.attach ? resuming : undefined;
  // A reattached process with no recorded thread id cannot be addressed: its
  // messages go back for the next run.
  let failed = how.attach && !threadId;
  const held: string[] = [];
  const usage = new Map<string, { input: number; output: number }>();
  let activeTurn: string | undefined;
  let interrupting = false;
  // A turn/start not yet confirmed by turn/started, and an interrupt asked
  // for in that gap.
  let turnRequested = false;
  let deferredInterrupt = false;

  const threadParams = {
    cwd: input.cwd,
    model: options.model,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  };
  const turn = (text: string) => {
    if (!activeTurn) turnRequested = true;
    return rpc.request("turn", "turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
  };
  const release = () => held.splice(0).map(turn);

  return {
    get held() {
      return held.length;
    },

    open(prompt) {
      if (prompt !== null && !failed) held.push(prompt);
      if (how.attach) return threadId ? release() : [];
      return [
        rpc.request("initialize", "initialize", { clientInfo: { name: "bento", version: "1" }, capabilities: null }),
        rpc.notify("initialized"),
        resuming
          ? rpc.request("thread", "thread/resume", { threadId: resuming, ...threadParams })
          : rpc.request("thread", "thread/start", threadParams),
      ];
    },

    send(text) {
      if (failed) return null;
      if (!threadId) {
        held.push(text);
        return [];
      }
      return [turn(text)];
    },

    read(line) {
      const message = readRpcLine(line);
      if (!message) return { write: [] };
      if (message.kind === "request") {
        const asked = message.method === "item/tool/requestUserInput" ? readUserInputRequest(message) : null;
        if (asked) return { write: [], events: [], asks: [asked] };
        return { write: [answer(rpc, message)], events: [] };
      }
      if (message.kind === "response") {
        const tag = rpc.settle(message.id);
        if (!tag) return { write: [], events: [] };
        if (tag === "interrupt") {
          if (message.error) interrupting = false;
          return { write: [], events: [] };
        }
        if (message.error) {
          // A failed turn/start fails that turn; a failed handshake fails the
          // process.
          if (tag !== "turn") {
            failed = true;
            held.length = 0;
          }
          return { write: [], events: [{ type: "result", ok: false, error: handshakeError(tag, message, resuming), raw: message }] };
        }
        if (tag === "thread") {
          const id = (message.result as { thread?: { id?: unknown } } | undefined)?.thread?.id;
          if (typeof id !== "string") return { write: [], events: [] };
          threadId = id;
          return { write: release(), events: [{ type: "init", sessionId: id, model: options.model, raw: message }] };
        }
        return { write: [], events: [] };
      }
      if (message.method === "serverRequest/resolved") {
        const id = (message.params as { requestId?: unknown } | undefined)?.requestId;
        return typeof id === "string" || typeof id === "number" ? { write: [], events: [], withdrawn: [askId(id)] } : { write: [], events: [] };
      }
      if (message.method === "thread/tokenUsage/updated") {
        const params = message.params as { turnId?: unknown; tokenUsage?: { last?: { inputTokens?: unknown; outputTokens?: unknown } } };
        const last = params.tokenUsage?.last;
        if (typeof params.turnId === "string" && last) {
          const sum = usage.get(params.turnId) ?? { input: 0, output: 0 };
          if (typeof last.inputTokens === "number") sum.input += last.inputTokens;
          if (typeof last.outputTokens === "number") sum.output += last.outputTokens;
          usage.set(params.turnId, sum);
        }
        return { write: [], events: [] };
      }
      if (message.method === "turn/started") {
        const id = (message.params as { turn?: { id?: unknown } } | undefined)?.turn?.id;
        if (typeof id === "string") activeTurn = id;
        turnRequested = false;
        if (deferredInterrupt && threadId && activeTurn) {
          deferredInterrupt = false;
          return { write: [rpc.request("interrupt", "turn/interrupt", { threadId, turnId: activeTurn })] };
        }
        return { write: [] };
      }
      if (message.method === "turn/completed") {
        const result = turnResult(message.params, threadId);
        const turnId = (message.params as { turn?: { id?: unknown } }).turn?.id;
        if (turnId === activeTurn) activeTurn = undefined;
        turnRequested = false;
        deferredInterrupt = false;
        if (interrupting) {
          interrupting = false;
          const status = (message.params as { turn?: { status?: unknown } }).turn?.status;
          if (status === "interrupted") {
            result.interrupted = true;
            result.error = "Interrupted.";
          }
        }
        const counted = typeof turnId === "string" ? usage.get(turnId) : undefined;
        if (typeof turnId === "string") usage.delete(turnId);
        if (counted) {
          result.inputTokens = counted.input;
          result.outputTokens = counted.output;
        }
        return { write: [], events: [result] };
      }
      return { write: [] };
    },

    interrupt() {
      if (threadId && activeTurn) {
        interrupting = true;
        return [rpc.request("interrupt", "turn/interrupt", { threadId, turnId: activeTurn })];
      }
      if (turnRequested || held.length > 0) {
        interrupting = true;
        deferredInterrupt = true;
        return [];
      }
      return null;
    },

    answer(ask, answers) {
      return [rpc.reply(requestIdOf(ask), { answers: byQuestionId(ask, (q) => answers[q] ?? "") })];
    },

    decline(ask, reason) {
      return [rpc.reply(requestIdOf(ask), { answers: byQuestionId(ask, () => reason) })];
    },
  };
}

interface UserInputQuestion {
  id?: unknown;
  header?: unknown;
  question?: unknown;
  isSecret?: unknown;
  options?: unknown;
}

/**
 * Null lets `answer` reply. A secret question is never shown: its answer
 * would sit in a row.
 */
function readUserInputRequest(request: Extract<RpcLine, { kind: "request" }>): LiveAsk | null {
  const list = (request.params as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(list)) return null;
  const questions: AskQuestion[] = [];
  for (const item of list as UserInputQuestion[]) {
    if (item.isSecret === true || typeof item.id !== "string" || typeof item.question !== "string" || !item.question) return null;
    const options = (Array.isArray(item.options) ? item.options : [])
      .map((o) => o as { label?: unknown; description?: unknown })
      .filter((o): o is { label: string; description?: unknown } => typeof o.label === "string" && o.label !== "")
      .map((o) => (typeof o.description === "string" && o.description ? { label: o.label, description: o.description } : { label: o.label }));
    const question: AskQuestion = { question: item.question, multiSelect: false, options };
    if (typeof item.header === "string" && item.header) question.header = item.header;
    questions.push(question);
  }
  if (questions.length === 0) return null;
  return { id: askId(request.id), questions, input: request.params };
}

/**
 * Kept with its JSON type: a reply must echo the id exactly, including from a
 * reattached process.
 */
function askId(id: string | number): string {
  return JSON.stringify(id);
}

function requestIdOf(ask: LiveAsk): string | number {
  try {
    const id = JSON.parse(ask.id) as unknown;
    if (typeof id === "string" || typeof id === "number") return id;
  } catch {
  }
  return ask.id;
}

function byQuestionId(ask: LiveAsk, text: (question: string) => string): Record<string, { answers: string[] }> {
  const questions = ((ask.input as { questions?: unknown } | undefined)?.questions ?? []) as UserInputQuestion[];
  const answers: Record<string, { answers: string[] }> = {};
  for (const q of questions) {
    if (typeof q.id !== "string" || typeof q.question !== "string") continue;
    const said = text(q.question);
    answers[q.id] = { answers: said ? [said] : [] };
  }
  return answers;
}

/** Interrupted counts as a failure, marked `interrupted` only when Bento asked. */
function turnResult(params: unknown, threadId: string | undefined): Extract<AgentEvent, { type: "result" }> {
  const turn = (params as { turn?: { status?: unknown; error?: { message?: unknown } | null } } | undefined)?.turn;
  const ok = turn?.status === "completed";
  const result: Extract<AgentEvent, { type: "result" }> = { type: "result", ok, raw: params };
  if (threadId) result.sessionId = threadId;
  if (!ok) {
    const reason = typeof turn?.error?.message === "string" ? turn.error.message : undefined;
    result.error = reason ?? (turn?.status === "interrupted" ? "Codex interrupted the turn" : "turn failed");
  }
  return result;
}

/**
 * A lost thread ("no rollout found for thread id ...") is worded like Claude
 * Code's lost conversation, which starts a fresh run.
 */
function handshakeError(tag: string, message: Extract<RpcLine, { kind: "response" }>, resuming: string | undefined): string {
  const said = message.error?.message ?? "no reason given";
  if (tag === "thread" && resuming && /no rollout found/i.test(said)) {
    return `No conversation found with session ID: ${resuming} (Codex: ${said})`;
  }
  const step = tag === "thread" ? (resuming ? "resume the thread" : "start a thread") : tag === "turn" ? "start the turn" : "initialize";
  return `Codex could not ${step}: ${said}`;
}

/**
 * Every request gets an answer, or the server waits forever: secret or
 * malformed questions get none, elicitations are declined, unknown methods
 * refused.
 */
function answer(rpc: RpcCalls<string>, request: Extract<RpcLine, { kind: "request" }>): string {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return rpc.reply(request.id, { decision: "acceptForSession" });
    case "execCommandApproval":
    case "applyPatchApproval":
      return rpc.reply(request.id, { decision: "approved_for_session" });
    case "item/tool/requestUserInput":
      return rpc.reply(request.id, { answers: {} });
    case "mcpServer/elicitation/request":
      return rpc.reply(request.id, { action: "decline", content: null, _meta: null });
    case "item/tool/call":
      return rpc.reply(request.id, { contentItems: [], success: false });
    default:
      return rpc.refuse(request.id, METHOD_NOT_FOUND, `Bento does not answer ${request.method}`);
  }
}

interface AppServerItem {
  type?: string;
  id?: string;
  text?: string;
  command?: string;
  status?: string;
  changes?: unknown[];
  server?: string;
  tool?: string;
}

/**
 * Stateless notifications, shared with parseEvent so a replayed line renders
 * the same.
 */
export function parseAppServerEvent(method: string, params: unknown): AgentEvent | null {
  const raw = { method, params };
  switch (method) {
    case "thread/started": {
      const id = (params as { thread?: { id?: unknown } }).thread?.id;
      return typeof id === "string" ? { type: "init", sessionId: id, raw } : { type: "init", raw };
    }
    case "item/started":
    case "item/completed": {
      const item = (params as { item?: AppServerItem }).item;
      if (!item) return null;
      const phase = method === "item/started" ? "start" : "end";
      if (item.type === "agentMessage") {
        return phase === "end" && item.text ? { type: "message", role: "assistant", text: item.text, raw } : null;
      }
      if (item.type === "commandExecution") {
        return { type: "tool", name: item.command ?? "command", phase, detail: item.status, raw };
      }
      if (item.type === "fileChange") {
        return { type: "tool", name: "file_change", phase, detail: item.status, raw };
      }
      if (item.type === "mcpToolCall") {
        return { type: "tool", name: [item.server, item.tool].filter(Boolean).join(".") || "mcp", phase, detail: item.status, raw };
      }
      if (item.type === "webSearch") return { type: "tool", name: "web_search", phase, raw };
      return null;
    }
    case "turn/completed": {
      // Normally replaced by the protocol, which knows the usage.
      return turnResult(params, (params as { threadId?: string }).threadId);
    }
    default:
      return null;
  }
}

export function parseAppServerDelta(method: string, params: unknown): Pick<AgentDelta, "channel" | "text"> | null {
  const delta = (params as { delta?: unknown } | undefined)?.delta;
  switch (method) {
    case "item/agentMessage/delta":
      return { channel: "text", text: typeof delta === "string" ? delta : "" };
    case "item/reasoning/textDelta":
    case "item/reasoning/summaryTextDelta":
      return { channel: "thinking", text: typeof delta === "string" ? delta : "" };
    default:
      // Other streaming notifications are chatter: consumed, kept out of the
      // error tail.
      return /Delta$|\/delta$|outputDelta$/.test(method) ? { channel: "text", text: "" } : null;
  }
}
