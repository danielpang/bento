import type { AgentDelta, AgentEvent, RunOutcome } from "@bento/core";
import { lastResultEvent, type AgentAdapter, type BuildCommandInput } from "./adapter.js";

/**
 * Test adapter: Claude-style NDJSON from a shell one-liner, plus a real
 * commit. Prompt keywords: FAIL, SLOW (linger), VERDICT (judge reply,
 * INCOMPLETE with JUDGE_INCOMPLETE), ARTIFACT (drop artifact files),
 * DEADSESSION (a resume fails like a lost claude-code conversation),
 * SPAWN_THREAD (a project coordinator starts one thread with its command),
 * SUGGEST_SKILL (suggests a skill with its command).
 */
export const fakeAdapter: AgentAdapter = {
  cli: "fake",
  requiredEnv: [],

  mcp: {
    renderConfig(servers) {
      return [{ path: "/tmp/bento-mcp.json", content: JSON.stringify({ servers }, null, 2) }];
    },
  },

  buildCommand(input: BuildCommandInput): string[] {
    // An instant error result naming the session, no init, exit 1, like
    // claude-code.
    if (input.prompt.includes("DEADSESSION") && input.resumeSessionId) {
      const session = input.resumeSessionId.replace(/[^a-zA-Z0-9-]/g, "");
      const script = `echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"No conversation found with session ID: ${session}","session_id":"${session}","total_cost_usd":0,"num_turns":0}' && exit 1`;
      return ["sh", "-c", script];
    }
    const shouldFail = input.prompt.includes("FAIL");
    const shouldLinger = input.prompt.includes("SLOW");
    const verdict = input.prompt.includes("VERDICT")
      ? input.prompt.includes("JUDGE_INCOMPLETE")
        ? "VERDICT: INCOMPLETE. The fake judge says no."
        : "VERDICT: COMPLETE. The fake judge approves."
      : null;
    // Model is interpolated into a shell string; restrict to safe chars.
    const model = input.model.replace(/[^a-zA-Z0-9._-]/g, "");
    const script = [
      `echo '{"type":"system","subtype":"init","session_id":"fake-session-1","model":"${model}"}'`,
      // Two fragments, then the whole message, so tests can prove deltas
      // never reach the transcript.
      `echo '{"type":"delta","channel":"text","text":"Working"}'`,
      ...(shouldLinger ? ["sleep 3"] : []),
      `echo '{"type":"delta","channel":"text","text":" on it."}'`,
      ...(shouldLinger ? ["sleep 3"] : []),
      `echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Working on it."}]}}'`,
      ...(verdict
        ? [`echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${verdict}"}]}}'`]
        : []),
      ...(shouldLinger ? ["sleep 24"] : []),
      ...(input.prompt.includes("ARTIFACT")
        ? [
            "mkdir -p ../artifacts",
            `printf '# Fake plan\\n\\nWritten by the fake agent.' > ../artifacts/fake-plan.md`,
            "printf 'not-really-a-png' > ../artifacts/fake-shot.png",
          ]
        : []),
      ...(input.prompt.includes("SPAWN_THREAD")
        ? [
            `(curl -sS -m 20 -X POST "$BENTO_PROJECT_URL/start_thread" -H "Authorization: $BENTO_PROJECT_AUTH" --data-urlencode "title=Fake thread" --data-urlencode "brief=Do the fake work" > ../spawn-reply.txt 2>&1 || true)`,
          ]
        : []),
      ...(input.prompt.includes("SUGGEST_SKILL")
        ? [
            `(curl -sS -m 20 -X POST "$BENTO_PROJECT_URL/save_skill" -H "Authorization: $BENTO_PROJECT_AUTH" --data-urlencode "name=release-notes" --data-urlencode "description=Use when I ask for release notes." --data-urlencode "instructions=1. List the pull requests merged since the last tag." > ../skill-reply.txt 2>&1 || true)`,
          ]
        : []),
      // The prompt as the agent got it, for a test to read.
      `(printf '%s' '${input.prompt.replace(/'/g, "'\\''")}' > ../fake-prompt.txt 2>/dev/null || true)`,
      "echo fake-artifact > .bento-fake-output",
      "git add -A >/dev/null 2>&1 || true",
      'git -c user.email=fake@bento.dev -c user.name=fake commit -qm "fake agent commit" >/dev/null 2>&1 || true',
      shouldFail
        ? `echo '{"type":"result","subtype":"error","is_error":true,"result":"forced failure","session_id":"fake-session-1","total_cost_usd":0,"num_turns":1}'`
        : `echo '{"type":"result","subtype":"success","is_error":false,"session_id":"fake-session-1","total_cost_usd":0.01,"num_turns":1}'`,
      shouldFail ? "exit 1" : "exit 0",
    ].join(" && ");
    return ["sh", "-c", script];
  },

  /**
   * The live fake: one reply and result per stdin line, exit on end-of-input.
   * INTERRUPTIBLE runs a version whose turn an interrupt line cuts short.
   */
  live: {
    delivery: "queue",
    interrupts: true,
    appliesTo: (input: BuildCommandInput) => input.prompt.includes("LIVE"),
    buildCommand(input: BuildCommandInput): string[] {
      const model = input.model.replace(/[^a-zA-Z0-9._-]/g, "");
      if (input.prompt.includes("INTERRUPTIBLE")) return ["node", "-e", interruptibleFake(model)];
      const script = [
        `echo '{"type":"system","subtype":"init","session_id":"fake-live-1","model":"${model}"}'`,
        "while IFS= read -r line; do",
        `  echo '{"type":"delta","channel":"text","text":"Heard."}'`,
        `  echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Heard."}]}}'`,
        "  sleep 2",
        `  echo '{"type":"result","subtype":"success","is_error":false,"session_id":"fake-live-1","total_cost_usd":0,"num_turns":1}'`,
        "done",
        "exit 0",
      ].join("\n");
      return ["sh", "-c", script];
    },
    connect: () => {
      let turns = 0;
      return {
        held: 0,
        get working() {
          return turns > 0;
        },
        open: (prompt) => (prompt === null ? [] : (turns++, [fakeLine(prompt)])),
        send: (text) => (turns++, [fakeLine(text)]),
        interrupt: () => [FAKE_INTERRUPT],
        read(line) {
          if (line.includes('"type":"result"')) turns = Math.max(0, turns - 1);
          if (!line.includes('"subtype":"interrupted"')) return { write: [] };
          const cost = (JSON.parse(line) as { total_cost_usd?: number }).total_cost_usd;
          return {
            write: [],
            events: [{ type: "result", ok: false, interrupted: true, error: "Interrupted.", sessionId: "fake-live-1", ...(cost !== undefined ? { costUsd: cost } : {}) }],
          };
        },
      };
    },
  },

  parseEvent(line: string): AgentEvent | null {
    return claudeStyleParse(line);
  },

  parseDelta(line: string): Pick<AgentDelta, "channel" | "text"> | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{"type":"delta"')) return null;
    try {
      const parsed = JSON.parse(trimmed) as { type?: string; channel?: string; text?: string };
      if (parsed.type !== "delta" || typeof parsed.text !== "string") return null;
      return { channel: parsed.channel === "thinking" ? "thinking" : "text", text: parsed.text };
    } catch {
      return null;
    }
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    const result = lastResultEvent(events);
    if (!result) return { ok: false, error: `the fake agent stopped before reporting a result (exit code ${exitCode})` };
    const outcome: RunOutcome = { ok: result.ok && exitCode === 0 };
    if (result.sessionId !== undefined) outcome.sessionId = result.sessionId;
    if (result.costUsd !== undefined) outcome.costUsd = result.costUsd;
    if (!outcome.ok) outcome.error = result.error ?? `exit code ${exitCode}`;
    return outcome;
  },
};

function claudeStyleParse(line: string): AgentEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (parsed.type === "system") {
    const ev: AgentEvent = { type: "init", raw: parsed };
    if (typeof parsed.session_id === "string") ev.sessionId = parsed.session_id;
    return ev;
  }
  if (parsed.type === "assistant") {
    const message = parsed.message as { content?: { type: string; text?: string }[] } | undefined;
    const text = (message?.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("\n");
    return { type: "message", role: "assistant", text, raw: parsed };
  }
  if (parsed.type === "result") {
    const ev: AgentEvent = { type: "result", ok: parsed.is_error === false, raw: parsed };
    if (typeof parsed.session_id === "string") ev.sessionId = parsed.session_id;
    if (typeof parsed.total_cost_usd === "number") ev.costUsd = parsed.total_cost_usd;
    if (parsed.is_error === true && typeof parsed.result === "string") ev.error = parsed.result;
    return ev;
  }
  return null;
}

const FAKE_INTERRUPT = "BENTO_FAKE_INTERRUPT";

function fakeLine(text: string): string {
  return text.replaceAll(/[\r\n]+/g, " ");
}

function interruptibleFake(model: string): string {
  return `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const result = (extra) => out({ type: "result", is_error: false, session_id: "fake-live-1", total_cost_usd: 0, num_turns: 1, subtype: "success", ...extra });
let turn = null;
out({ type: "system", subtype: "init", session_id: "fake-live-1", model: ${JSON.stringify(model)} });
require("readline").createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line === ${JSON.stringify(FAKE_INTERRUPT)}) {
      if (turn) { clearTimeout(turn); turn = null; result({ subtype: "interrupted", is_error: true, total_cost_usd: 0.02 }); }
      return;
    }
    out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Heard." }] } });
    turn = setTimeout(() => { turn = null; result({}); }, line.includes("SLOW") ? 20000 : 1000);
  })
  .on("close", () => process.exit(0));
`;
}
