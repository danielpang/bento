import type pg from "pg";

/**
 * Rows per committed transaction. pg-boss's archive is one unbounded move
 * that times out on a backlog (30s query_timeout), rolls back, and repeats. A
 * batch fits the timer and commits.
 */
export const ARCHIVE_BATCH_SIZE = 100;

/**
 * Batches per supervise pass. The rest waits for the next maintenance
 * interval, so a backlog cannot hold a boss-pool connection.
 */
export const ARCHIVE_MAX_BATCHES = 50;

/**
 * Server-side cancel per batch, under the pool's 30s query_timeout so
 * Postgres aborts and the connection can roll back.
 */
export const ARCHIVE_STATEMENT_TIMEOUT_MS = 20_000;

/** Maintenance lock wait, short so the client timer belongs to the batch. */
export const ARCHIVE_LOCK_TIMEOUT_MS = 2_000;

export type PgBossArchivePlan = {
  schema: string;
  where: string;
  columns: string;
};

const SCHEMA = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COLUMNS = /^[a-z_]+(?:\s*,\s*[a-z_]+)*$/;

const ARCHIVE_REFUSAL =
  "pg-boss archive script was not rewritten. Refusing to run it as one statement.";

/**
 * Matches pg-boss 10's archive script (`plans.archive` in `plans.locked`). A
 * script that looks like archive but does not match is refused, never run
 * unbounded.
 */
export function parsePgBossArchive(sql: string): PgBossArchivePlan | null {
  if (!sql.includes("WITH archived_rows AS")) return null;
  const deleted = sql.match(
    /DELETE FROM ([A-Za-z_][A-Za-z0-9_]*)\.job\s+WHERE\s+([\s\S]*?)\s+RETURNING \*/,
  );
  if (!deleted) return null;
  const schema = deleted[1];
  if (!schema || !SCHEMA.test(schema)) return null;
  const where = deleted[2]?.trim();
  if (!where || where.includes(";") || where.includes("$")) return null;
  const inserted = sql.match(new RegExp(`INSERT INTO ${schema}\\.archive \\(([^)]+)\\)`));
  const columns = inserted?.[1]?.trim();
  if (!columns || !COLUMNS.test(columns)) return null;
  if (!sql.includes(`INSERT INTO ${schema}.archive`)) return null;
  return { schema, where, columns };
}

export function looksLikePgBossArchive(sql: string): boolean {
  if (sql.includes("WITH archived_rows AS")) return true;
  return (
    /DELETE\s+FROM\s+[A-Za-z_][A-Za-z0-9_]*\.job\b/.test(sql) &&
    /INSERT\s+INTO\s+[A-Za-z_][A-Za-z0-9_]*\.archive\b/.test(sql)
  );
}

/**
 * The archive plan, or null for other SQL. Throws on archive-shaped SQL it
 * cannot batch, parameters included.
 */
export function matchPgBossArchive(sql: string, values?: unknown[]): PgBossArchivePlan | null {
  if (!looksLikePgBossArchive(sql)) return null;
  if (values !== undefined && values.length > 0) throw new Error(ARCHIVE_REFUSAL);
  const plan = parsePgBossArchive(sql);
  if (!plan) throw new Error(ARCHIVE_REFUSAL);
  return plan;
}

/** Same advisory-lock key pg-boss takes around archive, expire, and drop. */
export function pgBossMaintenanceLockSql(schema: string): string {
  if (!SCHEMA.test(schema)) throw new Error(`refusing to lock schema ${schema}`);
  return `SELECT pg_advisory_xact_lock(
      ('x' || encode(sha224((current_database() || '.pgboss.${schema}')::bytea), 'hex'))::bit(64)::bigint
    )`;
}

export function isQueryReadTimeout(err: unknown): err is Error {
  return err instanceof Error && err.message.includes("Query read timeout");
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = err.code;
  return typeof code === "string" ? code : undefined;
}

/** Postgres `canceling statement due to statement timeout` (57014). */
export function isStatementTimeout(err: unknown): err is Error {
  return err instanceof Error && errorCode(err) === "57014" && /statement timeout/i.test(err.message);
}

/** Postgres `canceling statement due to lock timeout` (55P03). */
export function isLockTimeout(err: unknown): err is Error {
  return err instanceof Error && errorCode(err) === "55P03";
}

function batchSql(plan: PgBossArchivePlan): string {
  // doomed locks the capped candidates, skipping rows another session holds.
  // seen versus moved tells "drained" from "the rest are locked".
  return `
    WITH candidates AS MATERIALIZED (
      SELECT name, id
      FROM ${plan.schema}.job
      WHERE ${plan.where}
      LIMIT $1
    ),
    doomed AS (
      SELECT j.name, j.id
      FROM ${plan.schema}.job j
      JOIN candidates c ON c.name = j.name AND c.id = j.id
      FOR UPDATE OF j SKIP LOCKED
    ),
    archived_rows AS (
      DELETE FROM ${plan.schema}.job j
      USING doomed d
      WHERE j.name = d.name AND j.id = d.id
      RETURNING j.*
    ),
    inserted AS (
      INSERT INTO ${plan.schema}.archive (${plan.columns})
      SELECT ${plan.columns}
      FROM archived_rows
      ON CONFLICT DO NOTHING
      RETURNING 1
    )
    SELECT
      (SELECT count(*)::int FROM candidates) AS seen,
      (SELECT count(*)::int FROM archived_rows) AS moved,
      -- Referenced so the insert runs. moved counts deletes, which
      -- still advance the backlog when a row was already archived.
      (SELECT count(*)::int FROM inserted) AS inserted
  `;
}

type BatchClient = Pick<pg.PoolClient, "query" | "release">;

async function rollbackQuietly(client: Pick<pg.PoolClient, "query">): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // The transaction is already closed, or the socket is gone.
  }
}

type BatchOutcome = { seen: number; moved: number };

async function runBatch(
  client: Pick<pg.PoolClient, "query">,
  plan: PgBossArchivePlan,
  batchSize: number,
): Promise<BatchOutcome> {
  await client.query("BEGIN");
  await client.query(`SET LOCAL lock_timeout = '${ARCHIVE_LOCK_TIMEOUT_MS}ms'`);
  await client.query(`SET LOCAL statement_timeout = ${ARCHIVE_STATEMENT_TIMEOUT_MS}`);
  await client.query(pgBossMaintenanceLockSql(plan.schema));
  const result = await client.query<{ seen: number; moved: number }>(batchSql(plan), [batchSize]);
  await client.query("COMMIT");
  const row = result.rows[0];
  return { seen: Number(row?.seen ?? 0), moved: Number(row?.moved ?? 0) };
}

/**
 * Runs an archive script as committed batches. A "Query read timeout"
 * destroys the client and retries once. A statement timeout retries a smaller
 * batch. A held lock or unlockable rows throw, so pg-boss does not count the
 * pass as finished.
 */
export async function archivePgBossJobs(
  pool: pg.Pool,
  plan: PgBossArchivePlan,
  options?: { batchSize?: number; maxBatches?: number },
): Promise<pg.QueryResult> {
  let batchSize = options?.batchSize ?? ARCHIVE_BATCH_SIZE;
  const maxBatches = options?.maxBatches ?? ARCHIVE_MAX_BATCHES;
  let client: BatchClient = await pool.connect();
  let released = false;
  const release = (err?: Error) => {
    if (released) return;
    released = true;
    client.release(err);
  };
  let moved = 0;
  try {
    let batches = 0;
    while (batches < maxBatches) {
      let outcome: BatchOutcome;
      try {
        outcome = await runBatch(client, plan, batchSize);
      } catch (err) {
        if (isQueryReadTimeout(err)) {
          // Destroy the socket first: a ROLLBACK would wait behind the
          // in-flight statement.
          release(err);
          client = await pool.connect();
          released = false;
          try {
            outcome = await runBatch(client, plan, batchSize);
          } catch (retryErr) {
            if (isQueryReadTimeout(retryErr)) release(retryErr);
            else if (!released) await rollbackQuietly(client);
            throw retryErr;
          }
        } else if (isStatementTimeout(err)) {
          await rollbackQuietly(client);
          if (batchSize <= 1) throw err;
          batchSize = Math.max(1, Math.floor(batchSize / 2));
          continue;
        } else if (isLockTimeout(err)) {
          await rollbackQuietly(client);
          throw new Error(
            "pg-boss archive could not take the maintenance lock. Eligible jobs stay until the next pass.",
            { cause: err },
          );
        } else {
          await rollbackQuietly(client);
          throw err;
        }
      }
      moved += outcome.moved;
      batches += 1;
      if (outcome.moved < outcome.seen && (outcome.seen < batchSize || outcome.moved === 0)) {
        // Locked rows are committed. Skipped ones wait, so the pass is not
        // reported finished.
        throw new Error("pg-boss archive left eligible jobs locked. They stay until the next pass.");
      }
      if (outcome.seen < batchSize) break;
    }
  } catch (err) {
    if (isQueryReadTimeout(err)) release(err);
    else if (!released) await rollbackQuietly(client);
    throw err;
  } finally {
    release();
  }
  return { command: "INSERT", rowCount: moved, rows: [], oid: 0, fields: [] };
}
