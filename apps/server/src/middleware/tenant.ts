import type { MiddlewareHandler } from "hono";
import type { Db } from "@bento/db";
import type { AppContext } from "../context.js";

const AFTER_COMMIT_KEY = "bentoAfterCommit";

/**
 * Collects what a handler deferred and runs it once the handler returned
 * without an error. Handlers write through ctx.db with no transaction, so rows
 * written before a failure stay.
 */
export function tenantMiddleware(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    const deferred: (() => Promise<void>)[] = [];
    c.set(AFTER_COMMIT_KEY, deferred);
    await next();
    if (!c.error) await runDeferred(deferred, ctx);
  };
}

/** Replaces the response once the handler is done; null keeps the provisional response. */
export function respondAfterCommit(
  c: { get: (key: string) => unknown; set res(value: Response) },
  produce: () => Promise<Response | null>,
): void {
  deferAfterCommit(c, async () => {
    const response = await produce();
    if (response) c.res = response;
  });
}

/** Defers work until the handler has returned without an error. */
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

/** The database handle for a request. */
export function tenantDb(_c: unknown, ctx: AppContext): Db {
  return ctx.db;
}
