import { EventEmitter } from "node:events";
import type { AgentDelta, AgentEvent, RecordedRunEvent, TurnState } from "@bento/core";

export function recordedRunEvent(row: { payload: unknown; ts: Date | string }): RecordedRunEvent {
  return { ...(row.payload as AgentEvent), recordedAt: new Date(row.ts).toISOString() };
}

export interface RunEventEnvelope {
  runId: string;
  seq: number;
  event: RecordedRunEvent;
}

export interface CardBoardEvent {
  /** On feature_deleted a client drops the card instead of refetching. */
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
 * Delivered on the card events' channel. No text field on purpose: reports
 * and titles are agent output, so clients refetch.
 */
export interface SwarmBoardEvent {
  type: "swarm_updated" | "swarm_task_updated";
  projectId: string;
  swarmId: string;
  taskId?: string;
  /** The swarm's status, or the task's, after the change. */
  status?: string;
}

/** A stage changed, which affects every card in that stage. */
export interface StageBoardEvent {
  type: "stage_updated";
  projectId: string;
  stageId: string;
}

export type BoardEvent = CardBoardEvent | SwarmBoardEvent | StageBoardEvent;

/**
 * What travels between server processes (see pg-bus.ts). A run_event carries
 * only its coordinates: payloads can exceed the NOTIFY size limit.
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
 * A request to whichever process holds a run: published to all, acted on by
 * the holder. "close" ends the live session once nothing is waiting,
 * "release" only if it is held open between turns, and "queued" wakes run
 * workers. The wire carries ids only, never message text.
 */
export type RunControlAction = "cancel" | "nudge" | "released" | "close" | "release" | "tick" | "queued" | "interrupt";

export interface RunControl {
  runId: string;
  action: RunControlAction;
}

/**
 * Fan-out to SSE subscribers. Every emit delivers in-process and hands a wire
 * payload to the publisher. The deliver* methods emit locally without
 * republishing, so a replicated event cannot echo.
 */
export class EventBus {
  private emitter = new EventEmitter();
  /**
   * The message each run is composing, so a viewer subscribing mid message
   * gets the whole draft. Text only. Cleared when the finished message lands
   * and when the run ends.
   */
  private runDrafts = new Map<string, string>();
  /** Each live run's turn state, as its holder last announced. */
  private runTurns = new Map<string, TurnState>();

  private publisher: ((payload: BusWirePayload) => void) | undefined;

  constructor() {
    this.emitter.setMaxListeners(1000);
  }

  /** The publisher must not throw: it is called synchronously inside every emit. */
  setPublisher(publisher: (payload: BusWirePayload) => void): void {
    this.publisher = publisher;
  }

  emitRunEvent(envelope: RunEventEnvelope): void {
    this.deliverRunEvent(envelope);
    this.publisher?.({ kind: "run_event", runId: envelope.runId, seq: envelope.seq });
  }

  deliverRunEvent(envelope: RunEventEnvelope): void {
    /**
     * The persisted message supersedes its draft. Assistant messages and
     * results only: clearing on a user or system line would desynchronize
     * this map from runAgent's offset counter.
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

  /** Fragments of the message being composed. Bus only, never the database. */
  emitRunDelta(runId: string, delta: AgentDelta): void {
    this.deliverRunDelta(runId, delta);
    this.publisher?.({ kind: "run_delta", runId, delta });
  }

  /**
   * The draft bookkeeping runs even with no listener, for a viewer that
   * subscribes here mid message.
   */
  deliverRunDelta(runId: string, delta: AgentDelta): void {
    if (delta.channel === "text") {
      const current = this.runDrafts.get(runId) ?? "";
      if (delta.offset === 0) this.runDrafts.set(runId, delta.text);
      else if (delta.offset === current.length) this.runDrafts.set(runId, current + delta.text);
      // A gap means the draft lost its head. Drop it.
      else this.runDrafts.delete(runId);
    }
    this.emitter.emit(`run_delta:${runId}`, delta);
  }

  onRunDelta(runId: string, listener: (delta: AgentDelta) => void): () => void {
    const key = `run_delta:${runId}`;
    this.emitter.on(key, listener);
    return () => this.emitter.off(key, listener);
  }

  runDraft(runId: string): string | undefined {
    return this.runDrafts.get(runId);
  }

  /**
   * Drops a run's draft without signalling, for a run that never reaches a
   * terminal event.
   */
  dropRunDraft(runId: string): void {
    this.runDrafts.delete(runId);
    this.runTurns.delete(runId);
  }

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

  runTurn(runId: string): TurnState | undefined {
    return this.runTurns.get(runId);
  }

  /** Streams listen for this instead of polling. */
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

  /** Asks whichever process holds the run to act on it. Delivered here too. */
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
   * A run's grant changed or the run left the active statuses. Published by
   * database triggers (migration 0068). The model proxy's grant cache evicts
   * on it. Run id only.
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

  /** The replication listener asks before fetching a replicated event's payload. */
  hasRunEventListeners(runId: string): boolean {
    return this.emitter.listenerCount(`run:${runId}`) > 0;
  }

  /**
   * The LISTEN connection came back, so run streams re-query past their last
   * seq. Local only.
   */
  emitResync(): void {
    this.emitter.emit("resync");
  }

  onResync(listener: () => void): () => void {
    this.emitter.on("resync", listener);
    return () => this.emitter.off("resync", listener);
  }
}
