import pg from "pg";
import type { RecordedRunEvent } from "@bento/core";
import type { BusWirePayload, EventBus } from "./events.js";

/** Also named by the grant triggers in migration 0068, which publish onto it. */
const CHANNEL = "bento_bus";

/**
 * NOTIFY rejects payloads near 8000 bytes. Only a delta can grow past that,
 * and a delta is loss-tolerant, so an oversized one is dropped, not split.
 */
const MAX_PAYLOAD_BYTES = 7500;

export interface PgBusOptions {
  bus: EventBus;
  /** For publishing; short queries, a connection is never held. */
  pool: pg.Pool;
  /** For the dedicated LISTEN connection. */
  connectionString: string;
  /**
   * Loads a replicated run event's payload from run_events. The row is
   * persisted before the emit, so a miss means the run was deleted.
   */
  loadRunEvent: (runId: string, seq: number) => Promise<RecordedRunEvent | null>;
}

export interface PgBus {
  stop(): Promise<void>;
}

/**
 * Replicates the in-process EventBus across processes with LISTEN/NOTIFY.
 * Durability comes from run_events: notifications carry coordinates, and
 * payloads only for ephemeral events. Each process drops its own
 * notifications by origin id.
 */
export async function attachPgBus(options: PgBusOptions): Promise<PgBus> {
  const { bus, pool, connectionString, loadRunEvent } = options;
  const origin = crypto.randomUUID();
  let stopped = false;
  let client: pg.Client | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  /**
   * Handled strictly in arrival order: dispatch is async, and an event that
   * resolved late would be discarded as stale by the stream's seq guard.
   */
  let dispatchChain: Promise<void> = Promise.resolve();

  bus.setPublisher((payload: BusWirePayload) => {
    const body = JSON.stringify({ origin, ...payload });
    // Bytes, not code units: NOTIFY's limit is a byte count.
    if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) {
      if (payload.kind === "run_delta") return;
      // Nothing else should get here: run events travel as coordinates.
      console.error(`pg bus: dropping oversized ${payload.kind} notification (${body.length} bytes)`);
      return;
    }
    // Fire and forget: the emit paths have already persisted their event and
    // must not fail afterwards. The resync on reconnect recovers a lost
    // notification.
    pool.query("select pg_notify($1, $2)", [CHANNEL, body]).catch((err) => {
      console.error("pg bus: publish failed:", err);
    });
  });

  const dispatch = async (raw: string): Promise<void> => {
    let message: { origin: string } & BusWirePayload;
    try {
      message = JSON.parse(raw);
    } catch {
      console.error("pg bus: ignoring unparseable notification");
      return;
    }
    if (message.origin === origin) return;
    switch (message.kind) {
      case "run_event": {
        // Skip the fetch when nobody here is watching the run.
        if (!bus.hasRunEventListeners(message.runId)) return;
        const event = await loadRunEvent(message.runId, message.seq);
        if (event) bus.deliverRunEvent({ runId: message.runId, seq: message.seq, event });
        return;
      }
      case "run_delta":
        // Delivered even with no listener: a viewer may subscribe mid
        // message.
        bus.deliverRunDelta(message.runId, message.delta);
        return;
      case "run_done":
        bus.deliverRunDone(message.runId, message.status);
        return;
      case "run_turn":
        // Delivered even with no listener: a later viewer starts from it.
        bus.deliverRunTurn(message.runId, message.state);
        return;
      case "run_control":
        // Every process hears it; only the one holding the run acts.
        bus.deliverRunControl({ runId: message.runId, action: message.action });
        return;
      case "board":
        bus.deliverBoardEvent(message.event);
        return;
      case "grant_changed":
        // From the database's triggers, so every process hears it, the writer
        // too.
        bus.deliverGrantChanged(message.runId);
        return;
    }
  };

  const connect = async (attempt: number): Promise<void> => {
    if (stopped) return;
    const next = new pg.Client({ connectionString });
    try {
      await next.connect();
      await next.query(`listen ${CHANNEL}`);
    } catch (err) {
      await next.end().catch(() => {});
      throw err;
    }
    client = next;
    next.on("notification", (msg) => {
      if (msg.payload === undefined) return;
      const raw = msg.payload;
      dispatchChain = dispatchChain
        .then(() => dispatch(raw))
        .catch((err) => {
          console.error("pg bus: dispatch failed:", err);
        });
    });
    // A dead LISTEN connection makes this process deaf: reconnect, then tell
    // local streams to re-query what they may have missed.
    const onLost = (err?: Error) => {
      if (err) console.error("pg bus: listen connection lost:", err.message);
      next.removeAllListeners();
      void next.end().catch(() => {});
      if (client === next) client = null;
      scheduleReconnect();
    };
    next.once("error", onLost);
    next.once("end", () => onLost());
    if (attempt > 0) bus.emitResync();
  };

  const scheduleReconnect = (attempt = 1): void => {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30_000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect(attempt).catch((err) => {
        console.error("pg bus: reconnect failed:", err);
        scheduleReconnect(attempt + 1);
      });
    }, delay);
  };

  // Awaited, so a boot with an unreachable database fails loudly.
  await connect(0);

  return {
    async stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const current = client;
      client = null;
      if (current) {
        current.removeAllListeners();
        await current.end().catch(() => {});
      }
    },
  };
}
