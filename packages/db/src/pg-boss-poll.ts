import type pg from "pg";
import { isQueryReadTimeout } from "./pg-boss-archive.js";

/**
 * Timeout for pg-boss's timer statements. After a Fly suspend a poll can draw
 * a dead socket the freeze check missed, and these take milliseconds
 * otherwise.
 */
export const PG_BOSS_POLL_TIMEOUT_MS = 10_000;

const FETCH = /^\s*WITH next as \(\s*SELECT id, singleton_key, policy\s+FROM [A-Za-z_][A-Za-z0-9_]*\.job\b/;
const TRY_SET_TIMESTAMP =
  /^\s*UPDATE [A-Za-z_][A-Za-z0-9_]*\.version SET (?:maintained_on|monitored_on|cron_on) = now\(\)\s+WHERE EXTRACT/;
const GET_TIME = "SELECT round(date_part('epoch', now()) * 1000) as time";

/**
 * pg-boss timer statements that are safe to run twice: a fetch, the version
 * row leases, the clock skew read. Everything else is never retried.
 */
export function isPgBossPoll(sql: string): boolean {
  return FETCH.test(sql) || TRY_SET_TIMESTAMP.test(sql) || sql.trim() === GET_TIME;
}

/**
 * Runs a poll with a short timeout and one retry, which connects fresh
 * because the pool retired its idle clients.
 */
export async function runPgBossPoll(
  pool: Pick<pg.Pool, "query">,
  text: string,
  values: unknown[] | undefined,
  timeoutMs: number = PG_BOSS_POLL_TIMEOUT_MS,
): Promise<pg.QueryResult> {
  // node-pg reads a per-query query_timeout; @types/pg does not declare it.
  const config: pg.QueryConfig & { query_timeout: number } = { text, query_timeout: timeoutMs };
  if (values !== undefined) config.values = values;
  try {
    return await pool.query(config);
  } catch (err) {
    if (!isQueryReadTimeout(err)) throw err;
    return pool.query(config);
  }
}
