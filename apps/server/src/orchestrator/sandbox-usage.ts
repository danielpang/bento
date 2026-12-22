import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { sandboxes, sandboxUsageLeases } from "@bento/db";
import type { ExecOptions, SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";

type Db = AppContext["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export const USAGE_LEASE_MS = 90_000;
export class SandboxInUse extends Error {
  constructor() { super("Sandbox is in use; its lifecycle operation must wait"); this.name = "SandboxInUse"; }
}
export class SandboxUsageLost extends Error {
  constructor() { super("Sandbox usage lease could not be renewed"); this.name = "SandboxUsageLost"; }
}

/** Called under the sandbox row lock, shared with lease acquisition. */
export async function sandboxHasUsage(db: Db | Tx, sandboxId: string): Promise<boolean> {
  const [lease] = await db.select({ id: sandboxUsageLeases.id }).from(sandboxUsageLeases).where(and(
    eq(sandboxUsageLeases.sandboxId, sandboxId), gt(sandboxUsageLeases.expiresAt, sql`now()`),
  )).limit(1);
  return Boolean(lease);
}

export async function acquireSandboxUsage(ctx: AppContext, sandboxId: string, purpose: string) {
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).for("update");
    if (!row || row.status === "destroyed") throw new SandboxUsageLost();
    const [lease] = await tx.insert(sandboxUsageLeases).values({ sandboxId, purpose, generation: row.generation,
      expiresAt: sql`clock_timestamp() + interval '90 seconds'` }).returning();
    if (!lease) throw new SandboxUsageLost();
    return lease;
  });
}

export async function renewSandboxUsage(ctx: AppContext, id: string): Promise<boolean> {
  // Lock in the same order as acquisition and cleanup. A statement snapshot
  // taken before a lock wait must not renew a claim that expired during the
  // wait.
  return ctx.db.transaction(async (tx) => {
    const [lease] = await tx.select().from(sandboxUsageLeases).where(eq(sandboxUsageLeases.id, id));
    if (!lease) return false;
    const [sandbox] = await tx.select().from(sandboxes).where(eq(sandboxes.id, lease.sandboxId)).for("update");
    if (!sandbox || sandbox.status === "destroyed" || sandbox.generation !== lease.generation) return false;
    await tx.select({ id: sandboxUsageLeases.id }).from(sandboxUsageLeases).where(eq(sandboxUsageLeases.id, id)).for("update");
    const rows = await tx.update(sandboxUsageLeases).set({ expiresAt: sql`clock_timestamp() + interval '90 seconds'` })
      .where(and(eq(sandboxUsageLeases.id, id), gt(sandboxUsageLeases.expiresAt, sql`clock_timestamp()`)))
      .returning({ id: sandboxUsageLeases.id });
    return rows.length === 1;
  });
}

/**
 * Renews a lease, or takes a new one when it lapsed while the machine stayed
 * up. Null when the machine was destroyed or recycled meanwhile.
 */
export async function renewOrReacquireSandboxUsage(ctx: AppContext, sandboxId: string, leaseId: string, purpose: string): Promise<string | null> {
  if (await renewSandboxUsage(ctx, leaseId)) return leaseId;
  try {
    return (await acquireSandboxUsage(ctx, sandboxId, purpose)).id;
  } catch (err) {
    if (err instanceof SandboxUsageLost) return null;
    throw err;
  }
}

/**
 * The local process driver's machine is the host, which nothing hibernates or
 * recycles under a command, and a host that sleeps past the lease would
 * otherwise SIGTERM every agent on wake. Its commands keep running and the
 * lease is taken again.
 */
export function commandSurvivesLeaseLoss(driver: Pick<SandboxDriver, "provider">): boolean {
  return driver.provider === "local-process";
}

async function holdUsage(ctx: AppContext, sandboxId: string, purpose: string, survivesLoss = false) {
  const acquiredAt = performance.now();
  const lease = await acquireSandboxUsage(ctx, sandboxId, purpose);
  let leaseId = lease.id;
  const controller = new AbortController();
  let closed = false;
  let renewing = false;
  const armDeadline = (requestedAt: number) => {
    if (survivesLoss) return undefined;
    const remaining = USAGE_LEASE_MS - 5_000 - (performance.now() - requestedAt);
    if (remaining <= 0) controller.abort(new SandboxUsageLost());
    const timer = setTimeout(() => controller.abort(new SandboxUsageLost()), Math.max(0, remaining));
    timer.unref();
    return timer;
  };
  let deadline = armDeadline(acquiredAt);
  const timer = setInterval(async () => {
    if (renewing || closed || controller.signal.aborted) return;
    renewing = true;
    const requestedAt = performance.now();
    try {
      if (survivesLoss) {
        const kept = await renewOrReacquireSandboxUsage(ctx, sandboxId, leaseId, purpose);
        if (kept) leaseId = kept;
        return;
      }
      if (!await renewSandboxUsage(ctx, leaseId)) throw new SandboxUsageLost();
      if (!closed && !controller.signal.aborted) {
        clearTimeout(deadline);
        deadline = armDeadline(requestedAt);
      }
    } catch (err) {
      if (survivesLoss) console.warn(`could not renew the usage lease on sandbox ${sandboxId}; retrying:`, err);
      else controller.abort(new SandboxUsageLost());
    }
    finally { renewing = false; }
  }, 20_000);
  timer.unref();
  let releasing: Promise<unknown> | undefined;
  return { signal: controller.signal, release: () => {
    closed = true;
    clearTimeout(timer); clearTimeout(deadline);
    return releasing ??= ctx.db.delete(sandboxUsageLeases).where(eq(sandboxUsageLeases.id, leaseId)).execute();
  } };
}

const current = new AsyncLocalStorage<{ sandboxId: string; signal: AbortSignal }>();
export async function withSandboxUsage<T>(ctx: AppContext, sandboxId: string, purpose: string,
  work: (signal: AbortSignal) => Promise<T>, survivesLoss = false): Promise<T> {
  const held = current.getStore();
  if (held?.sandboxId === sandboxId) { held.signal.throwIfAborted(); return work(held.signal); }
  const lease = await holdUsage(ctx, sandboxId, purpose, survivesLoss);
  try {
    lease.signal.throwIfAborted();
    const result = await current.run({ sandboxId, signal: lease.signal }, () => work(lease.signal));
    lease.signal.throwIfAborted();
    return result;
  } finally { await lease.release(); }
}

/** One interface covers runs, exports, imports, checks, and publishing callers. */
export function usingSandboxDriver(ctx: AppContext, driver: SandboxDriver, sandboxId: string): SandboxDriver {
  const survivesLoss = commandSurvivesLeaseLoss(driver);
  const signals = (opts: ExecOptions | undefined, signal: AbortSignal): ExecOptions => {
    const combined = opts?.signal ? AbortSignal.any([opts.signal, signal]) : signal;
    // Some drivers listen only for future abort events, so never start one
    // with an already aborted signal.
    combined.throwIfAborted();
    return { ...opts, signal: combined };
  };
  const proxy: SandboxDriver = new Proxy(driver, {
    get(target, property) {
      if (property === "exec") return async function* (handle: SandboxHandle, argv: string[], opts?: ExecOptions) {
        const held = current.getStore();
        if (held?.sandboxId === sandboxId) {
          held.signal.throwIfAborted();
          yield* target.exec(handle, argv, signals(opts, held.signal));
          return;
        }
        const lease = await holdUsage(ctx, sandboxId, "command", survivesLoss);
        try {
          yield* target.exec(handle, argv, signals(opts, lease.signal));
          lease.signal.throwIfAborted();
        } finally { await lease.release(); }
      };
      if (property === "attach" && target.attach) return async (handle: SandboxHandle, argv: string[], opts?: ExecOptions) => {
        const lease = await holdUsage(ctx, sandboxId, "reattach", survivesLoss);
        try {
          const stream = await target.attach!(handle, argv, signals(opts, lease.signal));
          if (!stream) { await lease.release(); return null; }
          const iterator = stream[Symbol.asyncIterator]();
          // An attach is live before its first next(). A generator's finally
          // does not run when return() precedes next(), and consumers may
          // stop on an exit chunk without asking for done.
          const close = async () => {
            try { await iterator.return?.(); }
            finally { await lease.release(); }
          };
          return {
            [Symbol.asyncIterator]() { return this; },
            async next() {
              try {
                const result = await iterator.next();
                lease.signal.throwIfAborted();
                if (result.done || result.value.kind === "exit") await close();
                return result;
              } catch (err) { await close(); throw err; }
            },
            async return() { await close(); return { done: true, value: undefined } as const; },
            async throw(err: unknown) { await close(); throw err; },
          };
        } catch (err) { await lease.release(); throw err; }
      };
      const value = Reflect.get(target, property, target);
      if ((property === "exportRepository" || property === "importRepository") && typeof value === "function") {
        return (...args: unknown[]) => withSandboxUsage(ctx, sandboxId, property, (signal) => {
          args[3] = signals(args[3] as ExecOptions | undefined, signal);
          return value.apply(proxy, args);
        }, survivesLoss);

      }
      if (property === "snapshot" && typeof value === "function") {
        return (...args: unknown[]) => withSandboxUsage(ctx, sandboxId, property, () => value.apply(proxy, args), survivesLoss);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return proxy;
}

/** Expired receipts are not live claims and need no permanent history. */
export async function pruneSandboxUsage(ctx: AppContext): Promise<void> {
  await ctx.db.delete(sandboxUsageLeases).where(lt(sandboxUsageLeases.expiresAt, sql`now() - interval '1 day'`));
}
