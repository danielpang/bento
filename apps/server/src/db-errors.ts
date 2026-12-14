/**
 * Reads a Postgres error through its wrapper. Drizzle's DrizzleQueryError
 * hangs the driver's error off `cause`, so `String(err)` carries no
 * constraint name.
 */

const FOREIGN_KEY_VIOLATION = "23503";

interface PostgresError {
  code?: string;
  constraint?: string;
  table?: string;
  detail?: string;
}

/** The driver's error, from anywhere in the cause chain. */
export function postgresError(err: unknown): PostgresError | null {
  let current: unknown = err;
  // Bounded against a cycle in `cause`.
  for (let depth = 0; current && depth < 8; depth += 1) {
    const candidate = current as PostgresError & { cause?: unknown };
    if (typeof candidate.code === "string") return candidate;
    current = candidate.cause;
  }
  return null;
}

/**
 * The constraint a delete or insert ran into, or null. Callers match on the
 * constraint name, which is stable, not the message.
 */
export function foreignKeyViolation(err: unknown): string | null {
  const pg = postgresError(err);
  return pg?.code === FOREIGN_KEY_VIOLATION ? (pg.constraint ?? "") : null;
}
