import { foldProgress, isSandboxCapacityError, withoutBootSteps, type RecordedRunEvent } from "@bento/core";
import { CapacityNotice } from "./CapacityNotice.js";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { ThinkingOrb } from "thinking-orbs";
import type { AgentProfile, AgentRun, BentoClient, ConversationBlock, RunQuestion, Stage } from "@bento/api-client";
import {
  forgetsBetweenRuns,
  hasNoLiveTranscript,
  modelGuidanceFor,
  quietRunMessage,
  withProviderOutageAdvice,
  type AgentEvent,
  type TurnState,
} from "@bento/core";
import { linkifiedError } from "../error-text.js";
import { useBetaTesters } from "../beta.js";
import { sandboxProviderWords } from "../sandbox-provider.js";
import type { LineQuote } from "./DiffReview.js";
import { StopButton } from "./IconButtons.js";
import { stopAction, turnRunning } from "../stop-action.js";
import { QuestionCard } from "./QuestionCard.js";
import { INTERRUPTIBLE_TOOLS, runLiveKind } from "./ui.js";
import { toolActivity, type ToolActivity } from "../tool-activity.js";
import { ToolActivityGroup } from "./ToolActivityGroup.js";
import { REDUCED_MOTION, orbStateFor } from "./AgentOrb.js";
import { SendMark, growComposer } from "./ChatComposer.js";
import { copyText } from "../clipboard.js";
import { dayDividers, fullTime, timeOfDay } from "../chat-time.js";

const TERMINAL_RUN = new Set(["succeeded", "failed", "cancelled"]);
/** How long Stop rests after an interrupt whose turn end never arrived. */
const INTERRUPT_SETTLE_MS = 15_000;

/** Pixels from the end that still count as reading the newest line. */
const AT_BOTTOM_SLACK = 120;

/** The conversation renders from these rows, never from raw events. */
export type ChatItem =
  | {
      key: string;
      kind: "message";
      role: "assistant" | "user" | "system";
      text: string;
      speaker: string;
      /** When the server recorded it, in epoch milliseconds. */
      at?: number | undefined;
    }
  | { key: string; kind: "tools"; calls: ToolCall[] }
  | {
      key: string;
      kind: "result";
      ok: boolean;
      costUsd?: number | undefined;
      workedMs?: number | undefined;
      error?: string | undefined;
      /** A turn a person stopped, which is not a failure: the session goes on. */
      interrupted?: boolean | undefined;
    };

type ToolCall = ToolActivity;

interface PendingMessage {
  id: number;
  text: string;
  queued: boolean;
}

export function AgentSession({
  client,
  featureId,
  runs,
  profiles,
  stages,
  finished,
  onChanged,
  onEvent,
  expandHref,
  quote,
  onQuoteClear,
  defaultShowDetail,
  showDetail: controlledShowDetail,
  visible = true,
  blocked,
}: {
  client: BentoClient;
  featureId: string;
  runs: AgentRun[];
  profiles: AgentProfile[];
  stages?: Stage[];
  finished: boolean;
  onChanged: () => void;
  onEvent?: (featureId: string, event: AgentEvent) => void;
  expandHref?: string;
  /** A diff line the user picked to ask about; sent with the message. */
  quote?: LineQuote | null;
  onQuoteClear?: () => void;
  /** Falls back to this when localStorage has no saved detail preference yet. */
  defaultShowDetail?: boolean;
  /** Fully controlled: wins over the saved preference and defaultShowDetail. */
  showDetail?: boolean;
  /** Hidden drawer tabs keep the stream and draft, but defer scrolling. */
  visible?: boolean;
  /** A message would start a run that cannot: the composer shows why. */
  blocked?: { message: string; action: string; onFix?: () => void };
}) {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  /** The finished part of the conversation, every prior run in order. */
  const [blocks, setBlocks] = useState<ConversationBlock[]>([]);
  /** Loading state for a long run's earlier lines, fetched a page at a time. */
  const [loadingEarlier, setLoadingEarlier] = useState<string | null>(null);
  const loadEarlier = useCallback(
    async (runId: string) => {
      const block = blocks.find((b) => b.runId === runId);
      if (!block || block.firstSeq === null || block.earlier <= 0) return;
      setLoadingEarlier(runId);
      try {
        const page = await client.getEventsBefore(runId, block.firstSeq);
        setBlocks((prev) =>
          prev.map((b) =>
            b.runId === runId
              ? { ...b, events: [...page.events, ...b.events], firstSeq: page.firstSeq ?? b.firstSeq, earlier: page.earlier }
              : b,
          ),
        );
      } catch {
      } finally {
        setLoadingEarlier(null);
      }
    },
    [blocks, client],
  );
  // Detail is a reading preference, not per-card state. Only an absent
  // preference falls back to defaultShowDetail; a saved "0" still means
  // hidden.
  const [showDetailState, setShowDetailState] = useState(() => {
    const saved = localStorage.getItem("bento:logDetail");
    return saved === null ? (defaultShowDetail ?? false) : saved === "1";
  });
  const showDetail = controlledShowDetail ?? showDetailState;
  // Which sandbox provider ran each run, for beta testers only (see
  // sandbox-provider.ts).
  const showsSandbox = useBetaTesters();
  const [say, setSay] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // null follows the newest run, and a new run snaps back to it.
  const [viewedRunId, setViewedRunId] = useState<string | null>(null);
  /** Sent messages not yet echoed, reconciled so nothing shows twice. */
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const pendingId = useRef(0);
  /** What the agent is doing between spoken lines, fed by tool events. */
  const [activity, setActivity] = useState<{ tool: string | null; steps: number }>({ tool: null, steps: 0 });
  const stepsSinceMessage = useRef(0);
  /** Highest seq applied, so a re-delivered event renders once. */
  const lastSeq = useRef(0);
  /**
   * The message being typed. Fragments reach state once a frame, and it
   * clears when the finished message or result lands.
   */
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const draftFrame = useRef<number | null>(null);
  const clearDraft = () => {
    draftRef.current = "";
    if (draftFrame.current !== null) {
      cancelAnimationFrame(draftFrame.current);
      draftFrame.current = null;
    }
    setDraft("");
  };
  const paneRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottom = useRef(true);
  const [sentCount, setSentCount] = useState(0);
  /** State, not a ref, because it decides what renders. */
  const [scrolledUp, setScrolledUp] = useState(false);
  const [clock, setClock] = useState(() => Date.now());

  /** Reads the pane's position once so the pin and the button cannot disagree. */
  const readPosition = () => {
    const el = paneRef.current;
    if (!el || el.clientHeight === 0) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_SLACK;
    stickToBottom.current = atBottom;
    setScrolledUp(!atBottom);
  };

  /** Not a smooth scroll: mid-scroll frames would flicker this button. */
  const jumpToBottom = () => {
    const el = paneRef.current;
    stickToBottom.current = true;
    setScrolledUp(false);
    if (el) el.scrollTop = el.scrollHeight;
  };

  const latestRun = runs[0];
  const viewedRun = runs.find((r) => r.id === viewedRunId) ?? latestRun;
  const viewedAgent = profiles.find((p) => p.id === viewedRun?.agentProfileId);
  const latestAgent = profiles.find((p) => p.id === latestRun?.agentProfileId);
  const runActive = !!latestRun && !TERMINAL_RUN.has(latestRun.status);
  const liveKind = latestAgent ? runLiveKind(latestAgent.cli, latestRun?.liveSession) : undefined;
  /** Interrupts and questions, only on a live run whose tool supports them. */
  const liveRun = runActive && latestRun?.liveSession === true;
  const canInterrupt =
    liveRun && (latestRun.role ?? "stage") === "stage" && Boolean(latestAgent && INTERRUPTIBLE_TOOLS.has(latestAgent.cli));
  /** Stop rests until the turn ends or INTERRUPT_SETTLE_MS passes. */
  const [interruptPending, setInterruptPending] = useState(false);
  useEffect(() => {
    if (!interruptPending) return;
    const timer = setTimeout(() => setInterruptPending(false), INTERRUPT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [interruptPending]);
  // The events are the latest run's only while no earlier run is open.
  /** Whether the agent is in a turn, as the server holding the run last said; null until it does. */
  const [turn, setTurn] = useState<TurnState | null>(null);
  const stopDoes = interruptPending ? "none" : stopAction(canInterrupt && !viewedRunId, events, turn);
  const [questions, setQuestions] = useState<RunQuestion[]>([]);
  /** Bumped when the transcript says a question arrived or a turn ended, to fetch them again. */
  const [questionsTick, setQuestionsTick] = useState(0);
  useEffect(() => {
    if (!liveRun || !latestRun) {
      setQuestions([]);
      return;
    }
    let current = true;
    client
      .listRunQuestions(latestRun.id)
      .then((open) => {
        if (current) setQuestions(open);
      })
      .catch(() => {
      });
    return () => {
      current = false;
    };
  }, [client, liveRun, latestRun?.id, questionsTick]);
  const resumes = !latestAgent || !forgetsBetweenRuns(latestAgent.cli);
  const quietTool = Boolean(latestAgent && hasNoLiveTranscript(latestAgent.cli));
  const quietLabel = latestAgent ? (modelGuidanceFor(latestAgent.cli)?.label ?? latestAgent.cli) : "";

  useEffect(() => {
    if (!runActive || !quietTool) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [latestRun?.id, quietTool, runActive]);

  useEffect(() => {
    setViewedRunId(null);
  }, [featureId, latestRun?.id]);

  useEffect(() => {
    setPending([]);
  }, [featureId]);

  const finishedCount = runs.filter((r) => TERMINAL_RUN.has(r.status)).length;
  useEffect(() => {
    void client
      .getConversation(featureId)
      .then((conv) => {
        setBlocks(conv.blocks);
        /**
         * Messages parked on the server outlive this tab; merge them behind
         * what is showing.
         */
        setPending((prev) => {
          const showing = new Set(prev.map((p) => p.text));
          const parked = (conv.pending ?? [])
            .filter((m) => !showing.has(m.text))
            .map((m) => ({ id: ++pendingId.current, text: m.text, queued: true }));
          return parked.length > 0 ? [...parked, ...prev] : prev;
        });
      })
      .catch(() => setBlocks([]));
  }, [client, featureId, finishedCount]);

  const streamedRun = viewedRunId ? viewedRun : runActive ? latestRun : null;
  useEffect(() => {
    setEvents([]);
    setInterruptPending(false);
    setTurn(null);
    clearDraft();
    lastSeq.current = 0;
    if (!streamedRun) return;
    stepsSinceMessage.current = 0;
    setActivity({ tool: null, steps: 0 });
    const stop = client.streamRun(streamedRun.id, {
      onEvent: (event, seq) => {
        // Replays and reconnects re-deliver; seq is the exactly-once cursor.
        if (seq > 0 && seq <= lastSeq.current) return;
        if (seq > lastSeq.current) lastSeq.current = seq;
        onEvent?.(featureId, event);
        // A question arrived, or a turn ended (which withdraws an interrupted
        // question).
        if (
          event.type === "result" ||
          (event.type === "message" && (event.raw as { bento?: unknown } | undefined)?.bento === "question")
        ) {
          setQuestionsTick((tick) => tick + 1);
        }
        if (event.type === "result") setInterruptPending(false);
        // The persisted line supersedes its fragments. Assistant lines and
        // results only: clearing on a mid-turn steer leaves the draft behind
        // the stream's offsets.
        if (event.type === "result" || (event.type === "message" && event.role === "assistant")) {
          clearDraft();
        }
        if (event.type === "tool") {
          if (event.phase === "start" && event.name !== "tool_result") {
            stepsSinceMessage.current += 1;
            setActivity({ tool: event.name, steps: stepsSinceMessage.current });
          }
        } else {
          stepsSinceMessage.current = 0;
          setActivity({ tool: null, steps: 0 });
        }
        // The pane keeps the tail; what the cap drops returns with the
        // finished run's block.
        setEvents((prev) => [...prev.slice(-1999), event]);
      },
      onDelta: (delta) => {
        if (delta.channel === "thinking") {
          setActivity((prev) => (prev.tool === "thinking" ? prev : { tool: "thinking", steps: prev.steps }));
          return;
        }
        setActivity((prev) => (prev.tool === "thinking" ? { tool: null, steps: prev.steps } : prev));
        /**
         * Offset zero starts a draft; any other offset must continue it or is
         * dropped.
         */
        if (delta.offset === 0) draftRef.current = delta.text;
        else if (delta.offset === draftRef.current.length) draftRef.current += delta.text;
        else return;
        if (draftFrame.current === null) {
          draftFrame.current = requestAnimationFrame(() => {
            draftFrame.current = null;
            setDraft(draftRef.current);
          });
        }
      },
      onTurn: (state) => {
        setTurn(state);
        if (state === "waiting") setInterruptPending(false);
      },
      onDone: () => {
        // A cancelled run ends with no result event, so the draft is cleared
        // here.
        clearDraft();
        onChanged();
      },
    });
    return () => {
      stop();
      if (draftFrame.current !== null) {
        cancelAnimationFrame(draftFrame.current);
        draftFrame.current = null;
      }
    };
  }, [client, streamedRun?.id]);

  /**
   * One section per run, newest last. The live run's events stay until its
   * block arrives. A picked run shows alone.
   */
  const sections = useMemo(() => {
    const out: {
      key: string;
      runId: string;
      agentName: string;
      when: string;
      status: string;
      items: ChatItem[];
      earlier?: number;
      /** The next message of the section above: drawn without a header. */
      continues?: boolean;
    }[] = [];
    const itemsFor = (runId: string, runEvents: AgentEvent[], agentName: string, prefix: string): ChatItem[] => {
      const sourceRun = runs.find((run) => run.id === runId);
      const sourceAgent = profiles.find((profile) => profile.id === sourceRun?.agentProfileId);
      const working = Boolean(sourceRun && !TERMINAL_RUN.has(sourceRun.status));
      // A run that continues the conversation shows no sandbox boot
      // under the reply, except while that boot is all there is to see.
      const shown = sourceRun?.continues ? withoutBootSteps(runEvents, !working) : runEvents;
      const items = withProviderOutageErrors(toChatItems(shown, agentName, prefix, working), sourceAgent);
      if (
        sourceRun &&
        TERMINAL_RUN.has(sourceRun.status) &&
        sourceAgent &&
        hasNoLiveTranscript(sourceAgent.cli) &&
        items.some((item) => item.kind === "message" && item.role === "assistant")
      ) {
        return withNoLiveTranscriptNote(
          items,
          prefix,
          modelGuidanceFor(sourceAgent.cli)?.label ?? sourceAgent.cli,
        );
      }
      return items;
    };
    if (viewedRunId) {
      if (viewedRun) {
        out.push({
          key: viewedRun.id,
          runId: viewedRun.id,
          agentName: viewedAgent?.name ?? "agent",
          when: runTime(viewedRun.queuedAt),
          status: runWords(viewedRun.status),
          items: itemsFor(viewedRun.id, events, viewedAgent?.name ?? "agent", `v-${viewedRun.id}`),
        });
      }
      return out;
    }
    const inBlocks = new Set(blocks.map((b) => b.runId));
    for (const block of blocks) {
      out.push({
        key: block.runId,
        runId: block.runId,
        agentName: block.agentName,
        when: runTime(block.queuedAt),
        status: runWords(block.status),
        items: itemsFor(block.runId, block.events, block.agentName, block.runId),
        earlier: block.earlier,
        continues: block.continues === true,
      });
    }
    if (latestRun && !inBlocks.has(latestRun.id)) {
      out.push({
        key: latestRun.id,
        runId: latestRun.id,
        agentName: latestAgent?.name ?? "agent",
        when: runTime(latestRun.queuedAt),
        status: runActive ? "working" : runWords(latestRun.status),
        items: itemsFor(latestRun.id, events, latestAgent?.name ?? "agent", latestRun.id),
        continues: latestRun.continues === true,
      });
    }
    return out;
  }, [events, blocks, viewedRunId, viewedRun, latestRun, runActive, viewedAgent?.name, latestAgent?.name, profiles, runs]);
  const days = useMemo(() => dayDividers(sections.flatMap((section) => section.items.filter((item) => item.kind === "message")), Date.now()), [sections]);

  /** Counts occurrences, so identical messages reconcile one at a time. */
  const visiblePending = useMemo(() => {
    const echoed = new Map<string, number>();
    const count = (text: string) => echoed.set(text, (echoed.get(text) ?? 0) + 1);
    if (!viewedRunId) {
      for (const block of blocks) {
        for (const event of block.events) {
          if (event.type === "message" && event.role === "user") count(event.text);
        }
      }
      for (const event of events) {
        if (event.type === "message" && event.role === "user") count(event.text);
      }
    }
    return pending.filter((p) => {
      const left = echoed.get(p.text) ?? 0;
      if (left > 0) {
        echoed.set(p.text, left - 1);
        return false;
      }
      return true;
    });
  }, [pending, blocks, events, viewedRunId]);

  const hasMessages = sections.some((s) => s.items.length > 0) || visiblePending.length > 0;

  useEffect(() => {
    // After paint, because the pane is not laid out on first render. Only
    // when pinned, so reading history is not yanked to the newest line.
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      const el = paneRef.current;
      if (!el) return;
      if (stickToBottom.current) el.scrollTop = el.scrollHeight;
      // Output arriving while the reader is up in history must also
      // reconsider the jump offer.
      readPosition();
    });
    return () => cancelAnimationFrame(frame);
  }, [sections, visiblePending.length, draft, visible]);

  useLayoutEffect(() => {
    if (sentCount > 0) jumpToBottom();
  }, [sentCount]);

  /** Fits the composer to its text. Resetting height first lets it shrink. */
  useLayoutEffect(() => {
    growComposer(composerRef.current);
  }, [say]);

  async function send() {
    const question = say.trim();
    if (!question) return;
    // A picked diff line travels with the question.
    const prompt = quote
      ? `In ${quote.repo}/${quote.file} at line ${quote.line}:\n> ${quote.text.trim()}\n\n${question}`
      : question;
    setBusy(true);
    setError("");
    try {
      const sent = await client.messageFeature(featureId, prompt);
      onQuoteClear?.();
      setSay("");
      setViewedRunId(null);
      setSentCount((count) => count + 1);
      // Live deliveries echo back through the event stream; anything else is
      // shown now and reconciled later.
      if (!sent.live) {
        setPending((prev) => [...prev, { id: ++pendingId.current, text: prompt, queued: sent.queued }]);
      }
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const workingName = latestAgent?.name ?? "the agent";
  const composer = composerPrompt(runActive, liveKind);

  return (
    <section className="section agent-session">
      <span className="label session-label">
        <span>
          Conversation
          {viewedRun && viewedRun.id !== latestRun?.id ? ` (run from ${runTime(viewedRun.queuedAt)})` : ""}
        </span>
        <span className="session-tools">
          <button
            type="button"
            className="session-expand"
            aria-pressed={showDetail}
            onClick={() => {
              // Controlled previews pin the mode; only the uncontrolled path
              // saves a preference.
              if (controlledShowDetail !== undefined) return;
              const next = !showDetailState;
              setShowDetailState(next);
              localStorage.setItem("bento:logDetail", next ? "1" : "0");
            }}
          >
            {showDetail ? "Collapse tools" : "Expand tools"}
          </button>
          {expandHref && (
            <a className="session-expand" href={expandHref} target="_blank" rel="noreferrer">
              Open full view ↗
            </a>
          )}
        </span>
      </span>
      {/* Earlier runs stay reachable through this picker. Picking the newest
          hands the pane back to "follow the latest". */}
      {runs.length > 0 && viewedRun && (
        <div className="session-runs">
          <RunPicker
            runs={runs}
            profiles={profiles}
            stages={stages}
            value={viewedRun.id}
            onValueChange={(id) => setViewedRunId(id === latestRun?.id ? null : id)}
          />
        </div>
      )}
      {latestRun ? (
        !hasMessages && !draft && runActive && !viewedRunId ? (
          <div className="chat orb-hero" aria-label={quietTool ? quietRunMessage(quietLabel) : "The agent is starting"}>
            {/* fx prints nothing until it exits, so this orb stays for the whole run. */}
            <ThinkingOrb state="shaping" size={64} paused={REDUCED_MOTION} />
            {quietTool ? (
              <QuietRunCopy label={quietLabel} startedAt={latestRun.startedAt} clock={clock} />
            ) : (
              <span className="muted">{workingName} is getting started...</span>
            )}
          </div>
        ) : (
          <div className="chat" ref={paneRef} onScroll={readPosition}>
            {sections.length === 0 && !hasMessages && !draft && !quietTool && <p className="muted">Waiting for output...</p>}
            {sections.map((section, index) => {
              // A day that opens with this run is drawn above its header.
              const opening = section.items.find((item) => item.kind === "message" && item.at !== undefined);
              const openingDay = opening ? days.get(opening.key) : undefined;
              return (
              <div className="chat-section" key={section.key}>
                {openingDay && <DayDivider label={openingDay} />}
                {/* A follow-up answered in the same session gets no header.
                    The first section shown always has one. */}
                {(!section.continues || index === 0) && (
                  <div className="chat-run">
                    <span>
                      {section.agentName} · {section.when} · {section.status}
                      {showsSandbox && sandboxLabel(runs, section.runId)}
                    </span>
                  </div>
                )}
                {(section.earlier ?? 0) > 0 && (
                  <button
                    type="button"
                    className="chat-earlier"
                    disabled={loadingEarlier === section.runId}
                    onClick={() => void loadEarlier(section.runId)}
                  >
                    {loadingEarlier === section.runId
                      ? "Loading earlier output..."
                      : `Show ${section.earlier} earlier ${section.earlier === 1 ? "line" : "lines"}`}
                  </button>
                )}
                {section.items.map((item) => (
                  <Fragment key={item.key}>
                    {item !== opening && days.has(item.key) && <DayDivider label={days.get(item.key)!} />}
                    <ChatRow item={item} showDetail={showDetail} />
                  </Fragment>
                ))}
              </div>
              );
            })}
            {quietTool && runActive && !viewedRunId && (
              <div className="quiet-run" role="status" aria-label={quietRunMessage(quietLabel)}>
                <ThinkingOrb state="shaping" size={64} paused={REDUCED_MOTION} />
                <QuietRunCopy label={quietLabel} startedAt={latestRun.startedAt} clock={clock} />
              </div>
            )}
            {/* The message being typed. Only the live run produces fragments. */}
            {!viewedRunId && draft && (
              <MessageBubble role="assistant" speaker={workingName} text={draft} state="draft" />
            )}
            {!viewedRunId &&
              visiblePending.map((p) => (
                <MessageBubble
                  key={`pending-${p.id}`}
                  role="user"
                  speaker={`you${p.queued ? " · queued until the agent finishes" : ""}`}
                  text={p.text}
                  state="pending"
                />
              ))}
            {/* The way back down, pinned to the bottom of the pane while the
                newest line is out of sight. */}
            {scrolledUp && (
              <div className="chat-jump-anchor">
                <button type="button" className="chat-jump" onClick={jumpToBottom}>
                  Jump to latest ↓
                </button>
              </div>
            )}
          </div>
        )
      ) : (
        <p className="muted">
          No agent has run on this card yet. Start it from the card's Actions, and the conversation
          appears here.
        </p>
      )}
      {runActive && !viewedRunId && hasMessages && !quietTool && (!liveRun || turnRunning(events, turn)) && (
        <div className="working-row" role="status">
          <ThinkingOrb state={orbStateFor(activity.tool)} size={20} paused={REDUCED_MOTION} aria-label="Agent working" />
          <span className="muted">
            {workingName} is working
            {activity.tool ? `: ${activity.tool}` : ""}
            {activity.steps > 1 ? ` · step ${activity.steps}` : ""}
          </span>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {/* Talking never demands a stop: live tools hear the message while
          working, the rest receive it when the run ends. */}
      {quote && (
        <div className="quote-chip">
          <span className="quote-chip-text" title={quote.text}>
            {quote.file}:{quote.line} · {quote.text.trim().slice(0, 80) || "(blank line)"}
          </span>
          <button type="button" className="btn btn-ghost" aria-label="Remove the quoted line" onClick={() => onQuoteClear?.()}>
            ✕
          </button>
        </div>
      )}
      {latestRun && !finished && (
        <div className="composer-dock">
          {questions.map((asked) => (
            <QuestionCard
              key={asked.id}
              asked={asked}
              agentName={latestAgent?.name ?? "The agent"}
              onAnswer={async (choices) => {
                await client.answerRunQuestion(latestRun.id, asked.id, choices);
                setQuestions((prev) => prev.filter((q) => q.id !== asked.id));
              }}
            />
          ))}
          {blocked && (
            <div className="setup-prompt setup-prompt-inline" role="status">
              <span>{blocked.message}</span>
              {blocked.onFix && (
                <button className="btn btn-primary" type="button" onClick={blocked.onFix}>
                  {blocked.action}
                </button>
              )}
            </div>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              if (blocked) return;
              void send();
            }}
          >
            <textarea
              ref={composerRef}
              className="input composer-input"
              rows={1}
              value={say}
              onChange={(e) => setSay(e.target.value)}
              disabled={busy || !!blocked}
              placeholder={blocked ? "Add a repository before sending" : composer.placeholder}
              aria-label={composer.ariaLabel}
              // Enter sends, Shift+Enter is a newline.
              onKeyDown={(e) => {
                if (blocked) return;
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            {runActive && (
              <StopButton
                disabled={busy || stopDoes === "none"}
                label={
                  stopDoes === "end"
                    ? "Stop the agent"
                    : stopDoes === "interrupt"
                      ? "Stop this turn. The agent waits for your next message."
                      : interruptPending
                        ? "Stopping this turn."
                        : "The agent is waiting for your next message."
                }
                onClick={() => {
                  setBusy(true);
                  setError("");
                  if (stopDoes === "interrupt") {
                    setInterruptPending(true);
                    void client
                      .interruptRun(latestRun.id)
                      .then(({ interrupted }) => {
                        if (!interrupted) setInterruptPending(false);
                      })
                      .catch((err: unknown) => {
                        setInterruptPending(false);
                        setError(err instanceof Error ? err.message : String(err));
                      })
                      .finally(() => setBusy(false));
                    return;
                  }
                  void client
                    .cancelRun(latestRun.id)
                    .then(() => onChanged())
                    .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusy(false));
                }}
              />
            )}
            <button
              className="btn btn-primary composer-send"
              type="submit"
              disabled={busy || !!blocked || !say.trim()}
              aria-label={composer.ariaLabel}
              title={composer.ariaLabel}
            >
              <SendMark />
            </button>
          </form>
          {!blocked && (
          <p className="muted composer-hint">
          {/* Nothing is running, so no delivery rule is stated. */}
          {!runActive
            ? resumes
              ? "The agent has stopped for now. Your message picks this conversation up where it left off."
              : "Nothing is running. Your message starts a new run on this card, with a compacted transcript of this conversation."
            : liveKind === "steer"
              ? `${latestAgent?.name ?? "This agent"} holds a live session: your message steers it while it works.`
              : liveKind === "queue"
                ? `${latestAgent?.name ?? "This agent"} holds a live session: your message is read after the current step, in the same conversation.`
                : resumes
                  ? "This tool takes messages between runs: yours is delivered the moment the current run ends."
                  : "This tool takes messages between runs: yours is delivered the moment the current run ends, as a new run with a compacted transcript of this conversation."}
          </p>
          )}
        </div>
      )}

    </section>
  );
}

export function MessageBubble({
  role,
  speaker,
  text,
  state,
  at,
}: {
  role: "assistant" | "user";
  speaker: string;
  text: string;
  state?: "pending" | "draft";
  /** When it was said, in epoch milliseconds. */
  at?: number | undefined;
}) {
  return (
    <div className={`chat-row chat-row-${role}`}>
      <div
        className={`chat-bubble chat-bubble-${role}`}
        data-pending={state === "pending" || undefined}
        data-draft={state === "draft" || undefined}
      >
        <span className="chat-meta">{speaker}</span>
        <span className="chat-text">{text}</span>
        {!state && <MessageActions text={text} at={at} />}
      </div>
    </div>
  );
}

/** Shown over a message's top corner while the pointer is on it: when it was said, and a copy of it. */
export function MessageActions({ text, at }: { text: string; at?: number | undefined }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? "Copied" : "Copy message";
  return (
    <span className="chat-actions">
      {at !== undefined && (
        <time className="chat-time" dateTime={new Date(at).toISOString()} title={fullTime(at)}>
          {timeOfDay(at)}
        </time>
      )}
      <button
        type="button"
        className="chat-action"
        title={label}
        aria-label={label}
        onClick={() => void copyText(text.trim()).then(() => setCopied(true), () => setCopied(false))}
      >
        {copied ? (
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
            <path d="M10.5 3.5v-.3c0-.4-.3-.7-.7-.7H3.7c-.4 0-.7.3-.7.7v6.1c0 .4.3.7.7.7h.3" />
          </svg>
        )}
      </button>
    </span>
  );
}

/** Where a conversation that runs over several days picks up on a new one. */
export function DayDivider({ label }: { label: string }) {
  return (
    <div className="chat-day" role="separator" aria-label={label}>
      <span>{label}</span>
    </div>
  );
}

export function ChatRow({ item, showDetail }: { item: ChatItem; showDetail: boolean }) {
  if (item.kind === "message") {
    if (item.role === "user") {
      return <MessageBubble role="user" speaker="you" text={item.text} at={item.at} />;
    }
    if (item.role === "system") {
      return (
        <div className="chat-row chat-row-system">
          <span className="chat-note">{item.text}</span>
        </div>
      );
    }
    return <MessageBubble role="assistant" speaker={item.speaker} text={item.text} at={item.at} />;
  }
  if (item.kind === "tools") {
    return <ToolActivityGroup calls={item.calls} showDetail={showDetail} />;
  }
  if (!item.ok && !item.interrupted && isSandboxCapacityError(item.error)) return <CapacityNotice />;
  if (item.interrupted) {
    return (
      <div className="chat-row chat-row-system">
        <span className="chat-result" data-ok="interrupted">turn stopped</span>
      </div>
    );
  }
  return (
    <div className="chat-row chat-row-system">
      {/* A finished turn is one quiet line with how long it worked. */}
      {item.ok
        ? <span className="chat-worked">{item.workedMs !== undefined ? `Worked for ${workedFor(item.workedMs)}` : "Done"}</span>
        : <span className="chat-result" data-ok={false}>failed: {linkifiedError(item.error ?? "no reason reported")}</span>}
    </div>
  );
}

export function workedFor(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 60)}h`;
}

/** Folds a run's events into rows; consecutive tool events share one. Pure. */
export function toChatItems(
  events: AgentEvent[],
  agentName: string,
  keyPrefix: string,
  running = false,
): ChatItem[] {
  const items: ChatItem[] = [];
  let calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  let callNumber = 0;
  let n = 0;
  /** The agent's own start when there is one, else the first event not from Bento. */
  let turnStart: number | undefined;
  let turnStartIsInit = false;
  const stamp = (event: AgentEvent) => {
    const at = Date.parse((event as RecordedRunEvent).recordedAt ?? "");
    return Number.isNaN(at) ? undefined : at;
  };
  const flush = () => {
    if (calls.length === 0) return;
    items.push({ key: `${keyPrefix}-tools-${n}`, kind: "tools", calls });
    n += 1;
    calls = [];
  };
  for (const event of foldProgress(events, running)) {
    if (event.type === "thread_todos") continue;
    if (event.type === "init" && !turnStartIsInit) {
      turnStart = stamp(event);
      turnStartIsInit = true;
    } else if (turnStart === undefined && event.type !== "result" && !(event.type === "message" && event.role === "system")) {
      turnStart = stamp(event);
    }
    if (event.type === "tool") {
      const call = toolActivity(event);
      call.stopped = !running && call.phase === "start";
      const previous = call.id ? byId.get(call.id) : undefined;
      if (previous) {
        Object.assign(previous, {
          ...call,
          summary: call.hasInput ? call.summary : previous.summary,
          input: call.input || previous.input,
          output: call.output || previous.output,
        });
      } else {
        call.key = `${keyPrefix}-call-${callNumber++}`;
        calls.push(call);
        if (call.id) byId.set(call.id, call);
      }
      continue;
    }
    if (event.type === "init") continue; // The run divider already says a session began.
    flush();
    if (event.type === "message") {
      // Pool's thought record is agent output, not a Bento notice.
      // Keep its native event role in storage while showing it in a bubble.
      const poolThought = event.role === "system" && typeof event.raw === "object" && event.raw !== null
        && "type" in event.raw && event.raw.type === "thought";
      items.push({
        key: `${keyPrefix}-${n}`,
        kind: "message",
        role: poolThought ? "assistant" : event.role,
        text: event.text,
        speaker: poolThought ? `${agentName} thinking` : event.role === "assistant" ? agentName : event.role === "user" ? "you" : "bento",
        at: stamp(event),
      });
      n += 1;
      continue;
    }
    items.push({
      key: `${keyPrefix}-${n}`,
      kind: "result",
      ok: event.ok,
      costUsd: event.costUsd,
      workedMs: (() => {
        const end = stamp(event);
        return end !== undefined && turnStart !== undefined && end >= turnStart ? end - turnStart : undefined;
      })(),
      error: event.error,
      interrupted: event.interrupted,
    });
    turnStart = undefined;
    turnStartIsInit = false;
    n += 1;
  }
  flush();
  return items;
}

/** Says whether the message is delivered now or waits. */
export function composerPrompt(
  runActive: boolean,
  liveKind: "steer" | "queue" | undefined,
): { placeholder: string; ariaLabel: string } {
  if (!runActive || liveKind === "steer") {
    return { placeholder: "Send a message...", ariaLabel: "Send a message" };
  }
  return { placeholder: "Queue a message...", ariaLabel: "Queue a message" };
}

export function runWords(status: string): string {
  switch (status) {
    case "queued":
      return "waiting to start";
    case "starting":
      return "starting";
    case "running":
      return "working";
    case "succeeded":
      return "finished";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    default:
      return status;
  }
}

export function runTime(iso: string): string {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function elapsedMs(startedAt: string | null, now: number): number {
  return startedAt ? Math.max(0, now - new Date(startedAt).getTime()) : 0;
}

export function runDuration(startedAt: string | null, now: number): string {
  const seconds = Math.floor(elapsedMs(startedAt, now) / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export function isLongQuietRun(startedAt: string | null, now: number): boolean {
  return elapsedMs(startedAt, now) >= 30 * 60 * 1000;
}

function QuietRunCopy({
  label,
  startedAt,
  clock,
}: {
  label: string;
  startedAt: string | null;
  clock: number;
}) {
  return (
    <div className="quiet-run-copy">
      <span className="muted">{quietRunMessage(label)}</span>
      <span className="muted">Working for {runDuration(startedAt, clock)}.</span>
      {isLongQuietRun(startedAt, clock) && (
        <span className="warn">
          Still working after 30 minutes, with nothing printed. Nothing on this card can tell whether it is
          progressing, because the tool prints nothing until it ends. Stop it if this looks wrong.
        </span>
      )}
    </div>
  );
}

/** Adds the provider's status page to an outage result, at display time. */
export function withProviderOutageErrors(
  items: ChatItem[],
  agent?: { cli: string; model: string } | undefined,
): ChatItem[] {
  return items.map((item) => {
    if (item.kind !== "result" || item.ok || item.interrupted || !item.error) return item;
    return { ...item, error: withProviderOutageAdvice(item.error, agent) };
  });
}

export function withNoLiveTranscriptNote(items: ChatItem[], prefix: string, toolLabel = "This tool"): ChatItem[] {
  const assistantIndex = items.findIndex((item) => item.kind === "message" && item.role === "assistant");
  if (assistantIndex < 0) return items;
  const noted = [...items];
  noted.splice(assistantIndex, 0, {
    key: `${prefix}-quiet-note`,
    kind: "message",
    role: "system",
    speaker: "system",
    text: `${toolLabel} printed its final message. There are no tool steps or thinking to show, because this tool does not print them while it works.`,
  });
  return noted;
}

/** One mapping for every run list. Only statuses in motion breathe. */
export function runDot(status: string): "succeeded" | "failed" | "cancelled" | "running" {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "running";
  }
}

function RunPicker({
  runs,
  profiles,
  stages,
  value,
  onValueChange,
}: {
  runs: AgentRun[];
  profiles: AgentProfile[];
  stages?: Stage[];
  value: string;
  onValueChange: (id: string) => void;
}) {
  const selected = runs.find((run) => run.id === value) ?? runs[0];
  const selectedCaption = selected ? runCaption(selected, profiles, stages) : "";
  const selectedStatus = selected ? runWords(selected.status) : "";

  return (
    <Menu.Root>
      <Menu.Trigger
        className="select run-picker"
        aria-label={
          selected
            ? `Run shown in the conversation: ${selectedStatus}, ${selectedCaption}`
            : "Run shown in the conversation"
        }
      >
        {selected && <RunStatusDot status={selected.status} />}
        {selected && <span className="run-picker-label">{selectedCaption}</span>}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="picker-menu run-picker-menu" align="start" sideOffset={4} data-portal-layer="">
          <Menu.RadioGroup className="picker-group" value={value} onValueChange={onValueChange}>
            {runs.map((run) => (
              <Menu.RadioItem key={run.id} value={run.id} className="picker-item">
                <RunStatusDot status={run.status} />
                <span className="visually-hidden">{runWords(run.status)}. </span>
                <span className="picker-item-name">{runCaption(run, profiles, stages)}</span>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function sandboxLabel(runs: AgentRun[], runId: string): string {
  const words = sandboxProviderWords(runs.find((run) => run.id === runId)?.sandboxProvider);
  return words ? ` · ${words}` : "";
}

function runCaption(run: AgentRun, profiles: AgentProfile[], stages: Stage[] | undefined): string {
  const stage = stages?.find((s) => s.id === run.stageId)?.name;
  const agent = profiles.find((p) => p.id === run.agentProfileId)?.name ?? "agent";
  return `${stage ?? agent} · ${runTime(run.queuedAt)}`;
}

function RunStatusDot({ status }: { status: string }) {
  return <span className="dot" data-state={runDot(status)} aria-hidden="true" />;
}
