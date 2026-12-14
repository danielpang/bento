import type { AgentDelta, AgentEvent } from "@bento/core";
import type { AgentAdapter } from "./adapter.js";

export interface ExecChunk {
  kind: "stdout" | "stderr" | "exit";
  data?: string;
  exitCode?: number;
  cursor?: number;
  neverStarted?: "refused" | "gone";
}

export interface RunAgentInput {
  adapter: AgentAdapter;
  argv: string[];
  exec: () => AsyncIterable<ExecChunk>;
  onEvent?: (event: AgentEvent, cursor?: number) => void | Promise<void>;
  initialEvents?: AgentEvent[];
  /**
   * Fragments are display-only and never persisted, so this is synchronous.
   * Use onEvent for durability.
   */
  onDelta?: (delta: AgentDelta) => void;
  /**
   * Sees every stdout line first, for a live protocol (LiveProtocol.read).
   * Returned events replace parseEvent's; undefined leaves the line to the
   * adapter.
   */
  readLine?: (line: string) => AgentEvent[] | undefined;
}

export interface RunAgentResult {
  events: AgentEvent[];
  exitCode: number;
  outcome: ReturnType<AgentAdapter["extractOutcome"]>;
  /** From the driver's exit, never from the output, which the agent writes. */
  neverStarted?: "refused" | "gone";
}

/**
 * Drives one agent process, for the orchestrator and the local runner alike.
 * Only complete lines are parsed; a trailing partial line is parsed at the
 * end.
 */
export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
  const { adapter, exec, onEvent, onDelta } = input;
  const events: AgentEvent[] = [...(input.initialEvents ?? [])];
  let buffer = "";
  let exitCode = -1;
  let neverStarted: "refused" | "gone" | undefined;
  const textOutput = createBoundedText(256 * 1024);
  /**
   * Output outside the event stream. When a CLI dies before emitting events,
   * the reason is only here.
   */
  let tail = "";
  const keep = (text: string) => {
    tail = (tail + " " + text.replaceAll(/\s+/g, " ").trim()).trimStart().slice(-600);
  };

  // Keeps the first init: opencode emits one before every loop step.
  let initialized = events.some((event) => event.type === "init");
  let lastCursor: number | undefined;

  /** Per channel offsets of the message being composed, reset when a message arrives. */
  const streamed = { text: 0, thinking: 0 };

  const record = async (event: AgentEvent, cursor?: number) => {
    if (event.type === "init" && initialized) return;
    if (event.type === "init") initialized = true;
    // Only assistant messages and results reset the offsets, not an echoed
    // user line.
    if (event.type === "result" || (event.type === "message" && event.role === "assistant")) {
      streamed.text = 0;
      streamed.thinking = 0;
    }
    events.push(event);
    await onEvent?.(event, cursor);
  };

  const emit = async (line: string, cursor?: number) => {
    /**
     * A live protocol's events come before the line's own fragment: closing
     * the earlier message resets the offsets.
     */
    const owned = input.readLine?.(line);
    if (owned) for (const event of owned) await record(event, cursor);
    /**
     * Deltas first: a per token line must never reach the transcript or the
     * stderr tail.
     */
    const fragment = adapter.parseDelta?.(line);
    if (fragment) {
      if (fragment.text) {
        onDelta?.({ ...fragment, offset: streamed[fragment.channel] });
        streamed[fragment.channel] += fragment.text.length;
      }
      return;
    }
    if (owned) return;
    const event = adapter.parseEvent(line);
    if (!event) {
      if (line.trim()) keep(line);
      return;
    }
    await record(event, cursor);
  };

  for await (const chunk of exec()) {
    if (chunk.cursor !== undefined) lastCursor = chunk.cursor;
    if (chunk.kind === "exit") {
      exitCode = chunk.exitCode ?? -1;
      neverStarted = chunk.neverStarted;
      break;
    }
    if (chunk.kind === "stderr") {
      if (chunk.data?.trim()) keep(chunk.data);
      continue;
    }

    if (adapter.stdoutMode === "text") {
      textOutput.append(chunk.data ?? "");
      continue;
    }

    buffer += chunk.data ?? "";
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      await emit(line, chunk.cursor);
      newline = buffer.indexOf("\n");
    }
  }
  if (adapter.stdoutMode !== "text" && buffer.trim()) await emit(buffer, lastCursor);
  if (adapter.stdoutMode === "text") {
    const text = textOutput.value().trim();
    if (text) {
      const event: AgentEvent = { type: "message", role: "assistant", text };
      events.push(event);
      await onEvent?.(event, lastCursor);
    }
  }

  const outcome = adapter.extractOutcome(events, exitCode);
  // The tail is appended only when the result explained nothing: missing,
  // pointing at logs (opencode), or without error text (claude-code).
  const explained = events.some((event) => event.type === "result" && (event.ok || Boolean(event.error)));
  const unexplained =
    !explained ||
    /check server logs/i.test(outcome.error ?? "") ||
    /^Claude Code reported /.test(outcome.error ?? "");
  const started = neverStarted ? { neverStarted } : {};
  if (!outcome.ok && unexplained && tail) {
    return { events, exitCode, outcome: { ...outcome, error: `${outcome.error ?? "failed"}: ${tail}` }, ...started };
  }
  return { events, exitCode, outcome, ...started };
}

function createBoundedText(limit: number): { append(text: string): void; value(): string } {
  const marker = "\n...[stdout truncated]...\n";
  const headLimit = Math.floor(limit / 2);
  const tailLimit = limit - headLimit;
  let head = "";
  let tail = "";
  let length = 0;

  return {
    append(text: string) {
      length += text.length;
      if (head.length < headLimit) {
        const needed = headLimit - head.length;
        head += text.slice(0, needed);
        text = text.slice(needed);
      }
      if (text) tail = (tail + text).slice(-tailLimit);
    },
    value() {
      if (length <= limit) return head + tail;
      return head + marker + tail.slice(-(limit - marker.length - head.length));
    },
  };
}
