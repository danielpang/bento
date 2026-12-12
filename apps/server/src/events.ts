import { EventEmitter } from "node:events";
import type { AgentDelta, AgentEvent, RecordedRunEvent, TurnState } from "@bento/core";

/** The same database timestamp accompanies replayed and live transcript events. */
export function recordedRunEvent(row: { payload: unknown; ts: Date | string }): RecordedRunEvent {
  return { ...(row.payload as AgentEvent), recordedAt: new Date(row.ts).toISOString() };
}

export interface RunEventEnvelope {
  runId: string;
  seq: number;
  event: RecordedRunEvent;
}

/** What happened on the pipeline board: a card, or a card's run. */
export interface CardBoardEvent {
  /**
   * feature_deleted is not an update: a client seeing it has to drop
   * the card rather than refetch and re-render it, and a viewer with
   * that card open has to be told, not left holding a drawer whose
   * every action now answers 404.
   */
  type: "feature_updated" | "run_updated" | "run_output" | "feature_deleted";
  projectId: string;
  featureId: string;
  runId?: string;
  status?: string;
  currentStageId?: string | null;
  /** For run_output: the agent's latest line, truncated for a card. */
  text?: string;
}

/**
 * What happened on the swarm board: the swarm itself, or one node of
 * its plan.
 *
 * Keyed by project like the card events, and delivered on the same
 * channel, because the two boards belong to one project: the strip
 * that shows a project's swarms is watching the project, and the swarm
 * page filters the same stream down to its own id. A separate channel
 * would mean every viewer holds two subscriptions to say one thing.
 *
 * No text field, deliberately. A worker's report and a task's title are
 * agent output, and this event exists to tell a client that something
 * changed, not to carry untrusted prose onto a board that would then
 * have to decide how to render it. Clients refetch.
 */
export interface SwarmBoardEvent {
  type: "swarm_updated" | "swarm_task_updated";
  projectId: string;
  swarmId: string;
  /** The node that changed, for swarm_task_updated. */
  taskId?: string;
  /** The swarm's status, or the task's, after the change. */
  status?: string;
}

/**
 * A stage changed, which is a fact about the pipeline rather than
 * about any one card: the board pill that switches a stage's agent
 * moves every card sitting in that stage at once.
 */
export interface StageBoardEvent {
  type: "stage_updated";
  projectId: string;
  stageId: string;
}

export type BoardEvent = CardBoardEvent | SwarmBoardEvent | StageBoardEvent;

/**
 * What travels between server processes when the bus is replicated
 * (see pg-bus.ts). A run_event carries only its coordinates: the row
 * is already persisted by the time it is emitted, payloads can exceed
 * the NOTIFY size limit, and a receiver with no viewer for that run
 * should not pay to move the bytes at all. Everything else is small
 * and loss-tolerant, so it travels inline.
 */
export type BusWirePayload =
  | { kind: "run_event"; runId: string; seq: number }
  | { kind: "run_delta"; runId: string; delta: AgentDelta }
  | { kind: "run_done"; runId: string; status: string }
  | { kind: "run_turn"; runId: string; state: TurnState }
  | { kind: "run_control"; runId: string; action: RunControlAction }
  | { kind: "board"; event: BoardEvent }
  | { kind: "grant_changed"; runId: string };

/**
 * A request addressed to whichever process is driving a run, in the
 * shape a chat server routes a message to the one holding the socket:
 * published to every process, acted on by the one that has the run in
 * memory, ignored by the rest. The agent's stream, abort handle and
 * stdin live in exactly one process, and before this a route that
 * landed anywhere else could only change the row and hope.
 *
 * - cancel: abort the agent. The route has already marked the row;
 *   the holder's loop sees the abort and closes as a cancel would.
 * - nudge: messages were parked for this run in the database. The
 *   holder claims them and writes them into the live session, if it
 *   has one; a run with no live session leaves them for its end.
 * - released: the process that held this run let it go on purpose (a
 *   shutdown), so a live server may adopt it now rather than when the
 *   lease runs out.
 * - close: end the run's live session once nothing is waiting to be
 *   read. The swarm coordinator's answer to a held planner refused
 *   another turn, when the tick ran on a process that does not hold it.
 * - release: end the run's live session only if it is held open
 *   between turns, waiting for a message. Sent when the card needs to
 *   move on (an approval, a drag, a run somebody started) and the only
 *   thing in its way is an agent with nothing to do. An agent that is
 *   working ignores it, which is the difference from close.
 * - tick: the holder of this run (a swarm planner held open between
 *   turns) should run its swarm's tick itself, because a tick elsewhere
 *   had news for the planner and only the holder can write it in.
 * - queued: a run was just queued; every process with run workers
 *   wakes them, so a run queued on a machine without workers (the web
 *   app of a split deployment) starts now rather than on the next poll.
 *
 * Coordinates only, never payloads: a message's text is a row the
 * holder reads, so the wire carries ids and the database stays the
 * one source of what was said.
 */
export type RunControlAction = "cancel" | "nudge" | "released" | "close" | "release" | "tick" | "queued" | "interrupt";

export interface RunControl {
  runId: string;
  action: RunControlAction;
}

/**
 * Fan-out from the orchestrator to SSE subscribers.
 *
 * Delivery is in-process (an EventEmitter), and every emit also hands
 * a wire payload to the publisher, if one is attached, so a second
 * server process can deliver the same event to its own subscribers.
 * The deliver* methods are the receiving half: local bookkeeping and
 * emit, without republishing, so a replicated event cannot echo.
 * Without a publisher this collapses to the plain single-process bus.
 */
export class EventBus {
  private emitter = new EventEmitter();
  /**
   * The message each run is composing right now, accumulated from its
   * text fragments. Exists because fragments are fire-and-forget: a
   * viewer that subscribes mid message missed the head of the draft
   * forever, and on a fast driver the subscription reliably loses that
   * race even when the page was open before the run began. The
   * snapshot lets the stream start a late subscriber from the whole
   * draft. Text only: thinking fragments are a sign of life, not a
   * draft, and accumulating them here built kilobyte strings nothing
   * ever read. Cleared when the finished message lands and when the
   * run ends, so it holds at most one in-flight message per active
   * run.
   */
  private runDrafts = new Map<string, string>();
  /**
   * Whether each live run's agent is working or waiting, as its holder
   * last announced, so a viewer subscribing between announcements
   * starts from the current state. Cleared when the run ends.
   */
  private runTurns = new Map<string, TurnState>();

  private publisher: ((payload: BusWirePayload) => void) | undefined;

  constructor() {
    this.emitter.setMaxListeners(1000);
  }

  /**
   * Attaches the cross-process side. The publisher must not throw:
   * it is called synchronously inside every emit, on paths that have
   * already persisted their event and must not fail after the fact.
   */
  setPublisher(publisher: (payload: BusWirePayload) => void): void {
    this.publisher = publisher;
  }

  emitRunEvent(envelope: RunEventEnvelope): void {
    this.deliverRunEvent(envelope);
    this.publisher?.({ kind: "run_event", runId: envelope.runId, seq: envelope.seq });
  }

  /** Local delivery of a run event, whether emitted here or replicated. */
  deliverRunEvent(envelope: RunEventEnvelope): void {
    /**
     * The persisted message supersedes the fragments that previewed
     * it; a draft kept past this point would replay as a duplicate.
     *
     * Assistant messages and results only. A user or system line
     * (a steer delivered mid turn, a progress note) says nothing
     * about the message the agent is still composing, and clearing on
     * it desynchronized this map from runAgent's offset counter: the
     * next fragment rebuilt the draft from mid sentence and every
     * late subscriber received the tail stamped as a whole message.
     */
    if (
      envelope.event.type === "result"
      || (envelope.event.type === "message" && envelope.event.role === "assistant")
    ) {
      this.runDrafts.delete(envelope.runId);
    }
    this.emitter.emit(`run:${envelope.runId}`, envelope);
  }

  onRunEvent(runId: string, listener: (envelope: RunEventEnvelope) => void): () => void {
    const key = `run:${runId}`;
    this.emitter.on(key, listener);
    return () => this.emitter.off(key, listener);
  }

  /**
   * Streaming fragments of the message the agent is composing. Bus
   * only, never the database: a fragment missed is a fragment gone,
   * and that is fine, because the finished message follows as a
   * persisted run event. Late subscribers see nothing and lose
   * nothing.
   */
  emitRunDelta(runId: string, delta: AgentDelta): void {
    this.deliverRunDelta(runId, delta);
    this.publisher?.({ kind: "run_delta", runId, delta });
  }

  /**
   * Local delivery of a delta. Runs the draft bookkeeping even with
   * no listener: it is what lets a viewer subscribe on this process
   * mid message and still receive the whole draft, when the run is
   * executing on another process entirely.
   */
  deliverRunDelta(runId: string, delta: AgentDelta): void {
    if (delta.channel === "text") {
      const current = this.runDrafts.get(runId) ?? "";
      if (delta.offset === 0) this.runDrafts.set(runId, delta.text);
      else if (delta.offset === current.length) this.runDrafts.set(runId, current + delta.text);
      // A gap means this draft lost its head somewhere; refusing to
      // snapshot a torn draft beats serving one as authoritative. The
      // stream recovers at the next message's offset zero.
      else this.runDrafts.delete(runId);
    }
    this.emitter.emit(`run_delta:${runId}`, delta);
  }

  onRunDelta(runId: string, listener: (delta: AgentDelta) => void): () => void {
    const key = `run_delta:${runId}`;
    this.emitter.on(key, listener);
    return () => this.emitter.off(key, listener);
  }

  /** The in-flight message so far, for a subscriber arriving mid stream. */
  runDraft(runId: string): string | undefined {
    return this.runDrafts.get(runId);
  }

  /**
   * Drops a run's draft without signalling anything. For the crash
   * path: a run whose executor threw outside its own error handling
   * never reaches a terminal event, and without this its entry would
   * sit in the map for the life of the process.
   */
  dropRunDraft(runId: string): void {
    this.runDrafts.delete(runId);
    this.runTurns.delete(runId);
  }

  /** The holder of a live run announcing a turn starting or ending. */
  emitRunTurn(runId: string, state: TurnState): void {
    this.deliverRunTurn(runId, state);
    this.publisher?.({ kind: "run_turn", runId, state });
  }

  deliverRunTurn(runId: string, state: TurnState): void {
    this.runTurns.set(runId, state);
    this.emitter.emit(`run_turn:${runId}`, state);
  }

  onRunTurn(runId: string, listener: (state: TurnState) => void): () => void {
    const key = `run_turn:${runId}`;
    this.emitter.on(key, listener);
    return () => this.emitter.off(key, listener);
  }

  /** The last announced turn state, for a subscriber arriving between announcements. */
  runTurn(runId: string): TurnState | undefined {
    return this.runTurns.get(runId);
  }

  /**
   * Signals that a run reached a terminal status. Streams listen for
   * this instead of polling the database to notice the run ended.
   */
  emitRunDone(runId: string, status: string): void {
    this.deliverRunDone(runId, status);
    this.publisher?.({ kind: "run_done", runId, status });
  }

  deliverRunDone(runId: string, status: string): void {
    this.runDrafts.delete(runId);
    this.runTurns.delete(runId);
    this.emitter.emit(`run_done:${runId}`, status);
  }

  onRunDone(runId: string, listener: (status: string) => void): () => void {
    this.emitter.on(`run_done:${runId}`, listener);
    return () => this.emitter.off(`run_done:${runId}`, listener);
  }

  emitBoardEvent(event: BoardEvent): void {
    this.deliverBoardEvent(event);
    this.publisher?.({ kind: "board", event });
  }

  /**
   * Asks whichever process holds the run to act on it. Delivered here
   * too, so a holder on this process answers without a round trip and
   * a single-process deployment needs no replication to work.
   */
  emitRunControl(control: RunControl): void {
    this.deliverRunControl(control);
    this.publisher?.({ kind: "run_control", runId: control.runId, action: control.action });
  }

  deliverRunControl(control: RunControl): void {
    this.emitter.emit("run_control", control);
  }

  onRunControl(listener: (control: RunControl) => void): () => void {
    this.emitter.on("run_control", listener);
    return () => this.emitter.off("run_control", listener);
  }

  /**
   * A run's gateway grant changed in a way its holders must hear (it
   * was revoked, re-minted, stamped or cleared, extended, or deleted),
   * or the run left the queued, starting and running statuses. Published
   * by the database itself, from triggers on mcp_run_grants and
   * agent_runs (migration 0068), onto the channel pg-bus.ts listens on,
   * so every path that ends a run is heard, including a bare update
   * that never calls revokeRunGrant. The model proxy's grant cache is
   * the listener: it drops the run's entries, so the next request reads
   * the row again. Run id only; never a token or a key.
   */
  deliverGrantChanged(runId: string): void {
    this.emitter.emit("grant_changed", runId);
  }

  onGrantChanged(listener: (runId: string) => void): () => void {
    this.emitter.on("grant_changed", listener);
    return () => this.emitter.off("grant_changed", listener);
  }

  deliverBoardEvent(event: BoardEvent): void {
    this.emitter.emit(`board:${event.projectId}`, event);
  }

  onBoardEvent(projectId: string, listener: (event: BoardEvent) => void): () => void {
    const key = `board:${projectId}`;
    this.emitter.on(key, listener);
    return () => this.emitter.off(key, listener);
  }

  /**
   * Whether any stream on this process is watching the run. The
   * replication listener asks before fetching a replicated run
   * event's payload, so a process with no viewer for the run does
   * zero queries for it.
   */
  hasRunEventListeners(runId: string): boolean {
    return this.emitter.listenerCount(`run:${runId}`) > 0;
  }

  /**
   * Signals that this process may have missed replicated events: the
   * LISTEN connection dropped and has just come back. Run streams
   * answer by re-querying past their last written seq, the same
   * catch-up they run at open. Local only, never published.
   */
  emitResync(): void {
    this.emitter.emit("resync");
  }

  onResync(listener: () => void): () => void {
    this.emitter.on("resync", listener);
    return () => this.emitter.off("resync", listener);
  }
}
