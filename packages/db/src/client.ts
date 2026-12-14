import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { archivePgBossJobs, isQueryReadTimeout, matchPgBossArchive } from "./pg-boss-archive.js";
import { isPgBossPoll, runPgBossPoll } from "./pg-boss-poll.js";
import * as schema from "./schema/index.js";

export type Db = NodePgDatabase<typeof schema>;

/**
 * App-pool size for this many runs. Runs, HTTP and gates share the pool, so
 * node-pg's default of 10 stalls the board.
 */
export function poolMaxForRuns(concurrentRuns: number): number {
  return Math.max(10, concurrentRuns + 16);
}

/**
 * Closes idle clients before cloud Postgres (Neon PgBouncer, a Fly proxy, a
 * NAT) silently drops them and the next checkout hangs.
 */
export const POOL_IDLE_TIMEOUT_MS = 4_000;

/** Bounds connect and checkout. node-pg's default 0 waits for the OS to give up. */
export const POOL_CONNECTION_TIMEOUT_MS = 10_000;

/** Recycles busy clients before a proxy or Neon's suspend invalidates them. */
export const POOL_MAX_LIFETIME_SECONDS = 240;

/** Start TCP keepalive after this much idle. Linux otherwise waits two hours. */
export const POOL_KEEPALIVE_INITIAL_DELAY_MS = 10_000;

/**
 * How long one query may wait before its client is destroyed. A query on a
 * dead socket otherwise hangs about fifteen minutes (tcp_retries2), pg-boss's
 * cron and fetches with it. pg-boss archive runs past this, so pgBossDatabase
 * batches it.
 */
export const POOL_QUERY_TIMEOUT_MS = 30_000;

/**
 * A wall clock gap with no pool activity that means the process was
 * suspended: a Fly suspend stops timers while the wall clock jumps, so an
 * idle client older than this has a dead peer. Above any event loop stall,
 * below Neon's five minute suspend.
 */
export const POOL_FROZEN_GAP_MS = 30_000;

/** Shared by the app pool and pg-boss, which builds its own `pg.Pool` from it. */
export function postgresPoolConfig(
  databaseUrl: string,
  options?: { max?: number },
): pg.PoolConfig {
  return {
    connectionString: databaseUrl,
    keepAlive: true,
    keepAliveInitialDelayMillis: POOL_KEEPALIVE_INITIAL_DELAY_MS,
    idleTimeoutMillis: POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
    maxLifetimeSeconds: POOL_MAX_LIFETIME_SECONDS,
    query_timeout: POOL_QUERY_TIMEOUT_MS,
    ...(options?.max !== undefined ? { max: options.max } : {}),
  };
}

type ConnectCallback = (
  err: Error | undefined,
  client: pg.PoolClient | undefined,
  done: (release?: unknown) => void,
) => void;

/**
 * A pg.Pool that drops the sockets it was suspended with: after a wall clock
 * gap, or when a query times out (Fly's clock can lag after resume), idle
 * clients are checked out and released with an error so the next checkout
 * connects fresh.
 */
class RecyclingPool extends pg.Pool {
  private lastActivityAt = Date.now();

  constructor(config: pg.PoolConfig) {
    super(config);
    this.on("release", (err: unknown) => {
      this.lastActivityAt = Date.now();
      if (isQueryReadTimeout(err)) this.retireIdleClients("idle beside a connection whose query timed out");
    });
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    this.retireIdleClientsAfterFreeze();
    return callback ? super.connect(callback) : super.connect();
  }

  private retireIdleClientsAfterFreeze(): void {
    const now = Date.now();
    const frozen = now - this.lastActivityAt >= POOL_FROZEN_GAP_MS;
    this.lastActivityAt = now;
    if (frozen) this.retireIdleClients("connection predates a process suspend and is presumed dead");
  }

  private retireIdleClients(reason: string): void {
    const stale = this.idleCount;
    for (let i = 0; i < stale; i++) {
      super.connect((err, client, release) => {
        if (err || !client) return;
        release(new Error(reason));
      });
    }
  }
}

export function createPool(databaseUrl: string, options?: { max?: number }): pg.Pool {
  const pool = new RecyclingPool(postgresPoolConfig(databaseUrl, options));
  // Needed so a discarded idle client is not an unhandled pool error.
  pool.on("error", () => {});
  return pool;
}

/**
 * pg-boss 10's `executeSql` over this pool, so its cron shares the pool's
 * keepalive and recycling. pg-boss will not close it: call `pool.end()`.
 * Archive runs as committed batches or is refused. Timer statements get a
 * short timeout and one retry (`runPgBossPoll`).
 */
export function pgBossDatabase(
  pool: pg.Pool,
  options?: { archiveBatchSize?: number; archiveMaxBatches?: number; pollTimeoutMs?: number },
): {
  executeSql(text: string, values?: unknown[]): Promise<pg.QueryResult>;
} {
  return {
    executeSql(text, values) {
      // A refusal must reject, not throw: pg-boss awaits executeSql.
      let archive;
      try {
        archive = matchPgBossArchive(text, values);
      } catch (err) {
        return Promise.reject(err);
      }
      if (archive) {
        const batch: { batchSize?: number; maxBatches?: number } = {};
        if (options?.archiveBatchSize !== undefined) batch.batchSize = options.archiveBatchSize;
        if (options?.archiveMaxBatches !== undefined) batch.maxBatches = options.archiveMaxBatches;
        return archivePgBossJobs(pool, archive, batch);
      }
      if (isPgBossPoll(text)) return runPgBossPoll(pool, text, values, options?.pollTimeoutMs);
      return pool.query(text, values);
    },
  };
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

/** Throws if the database is unreachable. */
export async function ping(db: Db): Promise<void> {
  await db.execute(sql`select 1`);
}
