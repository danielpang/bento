import type { AskQuestion, LiveAsk, LiveProtocol } from "./adapter.js";
import { readAskQuestions } from "./ask-questions.js";

/**
 * pi's live session (`pi --mode rpc`), verified on 0.70.1 and 0.73.1. Later
 * messages are a `prompt` with `streamingBehavior: "steer"`: a bare `steer`
 * to an idle agent starts nothing. Blocking dialogs other than ask_user are
 * cancelled. `abort` is sent only while a turn runs.
 */
export function piLiveProtocol(): LiveProtocol {
  let running = false;
  // A prompt not yet confirmed by agent_start, and an abort asked for in that
  // gap.
  let starting = false;
  let deferredAbort = false;
  const line = (message: unknown) => JSON.stringify(message);
  const prompt = (message: Record<string, unknown>) => {
    if (!running) starting = true;
    return line({ type: "prompt", ...message });
  };
  const respond = (id: string, value: unknown) => line({ type: "extension_ui_response", id, value: JSON.stringify(value) });

  return {
    held: 0,
    open: (text) => (text === null ? [] : [prompt({ message: text })]),
    // steer, not followUp, to reach the agent mid work.
    send: (text) => [prompt({ message: text, streamingBehavior: "steer" })],

    answer(ask, answers) {
      return [respond(ask.id, { answers })];
    },

    decline(ask, reason) {
      return [respond(ask.id, { declined: reason })];
    },

    interrupt() {
      if (running) return [line({ type: "abort" })];
      if (starting) {
        deferredAbort = true;
        return [];
      }
      return null;
    },

    read(raw) {
      if (raw.includes('"agent_start"') || raw.includes('"agent_end"')) {
        const type = topLevelType(raw);
        if (type === "agent_start") {
          running = true;
          starting = false;
          if (deferredAbort) {
            deferredAbort = false;
            return { write: [line({ type: "abort" })] };
          }
        }
        if (type === "agent_end") running = starting = deferredAbort = false;
        return { write: [] };
      }
      if (!raw.includes('"extension_ui_request"')) return { write: [] };
      let parsed: PiDialogLine;
      try {
        parsed = JSON.parse(raw.trim()) as PiDialogLine;
      } catch {
        return { write: [] };
      }
      if (parsed.type !== "extension_ui_request" || typeof parsed.id !== "string") return { write: [] };
      if (!DIALOGS.has(String(parsed.method))) return { write: [], events: [] };
      if (parsed.method === "input" && parsed.title === PI_ASK_USER_TITLE) {
        const questions = readQuestions(parsed.placeholder);
        if (questions.length > 0) return { write: [], events: [], asks: [{ id: parsed.id, questions, input: { questions } }] };
        return { write: [respond(parsed.id, { declined: "The question could not be shown to anyone." })], events: [] };
      }
      return { write: [line({ type: "extension_ui_response", id: parsed.id, cancelled: true })], events: [] };
    },
  };
}

function topLevelType(raw: string): unknown {
  try {
    return (JSON.parse(raw.trim()) as { type?: unknown }).type;
  } catch {
    return undefined;
  }
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

/** The title Bento's extension gives its dialog, so no other extension's input is taken for a question. */
export const PI_ASK_USER_TITLE = "bento:ask_user";

/** pi's global extensions folder, because `-e` does not expand `~`. */
export const PI_ASK_USER_PATH = "~/.pi/agent/extensions/bento-ask-user.ts";

export const PI_ASK_USER_ENV = "BENTO_PI_ASK_USER";

interface PiDialogLine {
  type?: string;
  id?: unknown;
  method?: unknown;
  title?: unknown;
  placeholder?: unknown;
}

function readQuestions(placeholder: unknown): AskQuestion[] {
  if (typeof placeholder !== "string") return [];
  try {
    return readAskQuestions(JSON.parse(placeholder));
  } catch {
    return [];
  }
}

/**
 * No imports: the name of pi's bundled schema library changed between
 * versions, and plain JSON Schema works on all.
 */
export const PI_ASK_USER_EXTENSION = `// Written by Bento. Lets the agent ask the person watching the card.
const TITLE = ${JSON.stringify(PI_ASK_USER_TITLE)};

export default function (pi) {
  // Only a run a person is watching; Bento sets this for no other.
  if (process.env.${PI_ASK_USER_ENV} !== "1") return;
  pi.registerTool({
    name: "ask_user",
    label: "Ask the user",
    description:
      "Ask the user one to four questions and wait for the answers. Use it when a decision is theirs to make " +
      "and you cannot proceed well without it. Give each question two to four options; set multiSelect when " +
      "several may apply. The user can always answer in their own words instead.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              question: { type: "string", description: "The question, as one sentence." },
              header: { type: "string", description: "A short label, 12 characters or fewer." },
              multiSelect: { type: "boolean", description: "True when several options may be chosen." },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: {
                  type: "object",
                  properties: { label: { type: "string" }, description: { type: "string" } },
                  required: ["label"],
                },
              },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });
      if (!ctx.hasUI) return text("Nobody is available to answer questions in this session. Proceed with your best judgement.");
      const reply = await ctx.ui.input(TITLE, JSON.stringify({ questions: params.questions }), { signal });
      if (reply === undefined) return text("The question was withdrawn before anyone answered.");
      let said;
      try {
        said = JSON.parse(reply);
      } catch {
        return text("The user answered: " + reply);
      }
      if (said.declined) return text(said.declined);
      const lines = Object.entries(said.answers ?? {}).map(([q, a]) => JSON.stringify(q) + "=" + JSON.stringify(a));
      return text("The user answered your questions: " + lines.join(", ") + ". Continue with these answers in mind.");
    },
  });
}
`;
