import { sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Db } from "@bento/db";
import type { AppContext } from "../context.js";
import { actor, activeOrg } from "./actor.js";

export const TENANT_DB_KEY = "bentoDb";
const AFTER_COMMIT_KEY = "bentoAfterCommit";
const ON_ROLLBACK_KEY = "bentoOnRollback";

/**
 * Runs a request in a transaction under row-level security: a role without
 * BYPASSRLS and the request's organization, both LOCAL so neither leaks to
 * the pool. Background workers skip this and keep cross-organization reach.
 * Streams are excluded: they would hold a connection for a whole run.
 */
export function tenantMiddleware(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    const deferred: (() => Promise<void>)[] = [];
    const onRollback: (() => Promise<void>)[] = [];
    c.set(AFTER_COMMIT_KEY, deferred);
    c.set(ON_ROLLBACK_KEY, onRollback);

    if (ctx.env.BENTO_MODE !== "multi" || isStream(c.req.path)) {
      // No transaction here, so rows a handler wrote before it failed stay.
      c.set(TENANT_DB_KEY, ctx.db);
      await next();
      if (!c.error) await runDeferred(deferred, ctx);
      return;
    }

    const orgId = activeOrg(c) ?? "";
    try {
      await ctx.db.transaction(async (tx) => {
        // Both settings in one statement. set_config, not SET LOCAL ROLE,
        // because Postgres refuses more than one command in a parameterized
        // statement.
        await tx.execute(
          sql`select set_config('role', 'bento_user', true), set_config('bento.org_id', ${orgId}, true), set_config('bento.user_id', ${actor(c)}, true)`,
        );
        c.set(TENANT_DB_KEY, tx as unknown as Db);
        await next();
        /*
         * Hono gives the middleware a finished response with the error on the
         * context. Rethrown so the transaction rolls back.
         */
        if (c.error) throw c.error;
      });
    } catch (err) {
      await runDeferred(onRollback, ctx);
      throw err;
    }
    await runDeferred(deferred, ctx);
  };
}

/**
 * Undoes work done outside the database (artifact store bytes) when the
 * request rolls back. Never runs after a commit or in local mode.
 */
export function deferOnRollback(
  c: { get: (key: string) => unknown },
  task: () => Promise<void>,
): void {
  const tasks = c.get(ON_ROLLBACK_KEY) as (() => Promise<void>)[] | undefined;
  // No tenant middleware in this chain (a test mounting a route bare), so
  // nothing rolls back.
  if (!tasks) return;
  tasks.push(task);
}

/**
 * Defers work until the request commits. pg-boss commits on its own
 * connection, so a job sent inside the transaction could be claimed before
 * its row is visible and dropped.
 */
/**
 * Replaces the response after commit: `produce` runs with the rows visible to
 * other servers, and null keeps the provisional response.
 */
export function respondAfterCommit(
  c: { get: (key: string) => unknown; set res(value: Response) },
  produce: () => Promise<Response | null>,
): void {
  deferAfterCommit(c, async () => {
    const response = await produce();
    if (response) c.res = response;
  });
}

export function deferAfterCommit(
  c: { get: (key: string) => unknown },
  task: () => Promise<void>,
): void {
  const deferred = c.get(AFTER_COMMIT_KEY) as (() => Promise<void>)[] | undefined;
  if (!deferred) {
    // No tenant middleware in this chain (tests mounting a route bare).
    void task().catch((err) => console.error("deferred task failed:", err));
    return;
  }
  deferred.push(task);
}

async function runDeferred(tasks: (() => Promise<void>)[], ctx?: AppContext): Promise<void> {
  for (const task of tasks) {
    try {
      await task();
    } catch (err) {
      console.error("deferred task failed:", err);
      ctx?.analytics?.captureException(err, null, null, { source: "deferred_after_commit" });
    }
  }
}

/** The database handle for this request: scoped in multi mode. */
export function tenantDb(c: { get: (key: string) => unknown }, ctx: AppContext): Db {
  return (c.get(TENANT_DB_KEY) as Db | undefined) ?? ctx.db;
}

function isStream(path: string): boolean {
  return path.endsWith("/events");
}
