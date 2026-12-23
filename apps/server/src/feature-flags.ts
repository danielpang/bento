import type { Context } from "hono";
import type { AppContext } from "./context.js";
import { actor } from "./middleware/actor.js";

/** Whether beta features are on: the startup flag `BENTO_BETA_FEATURES`, and nothing else. */
export function hasBetaFeatures(ctx: AppContext): boolean {
  return ctx.env.BENTO_BETA_FEATURES === true;
}

/** The acting user when beta is on, or null. Beta endpoints treat null as 404. */
export function getBetaTester(ctx: AppContext, c: Context): { userId: string } | null {
  return hasBetaFeatures(ctx) ? { userId: actor(c) } : null;
}

/**
 * Runs as a caller may read them. The sandbox provider is shown to beta
 * testers only and dropped here for everyone else.
 */
export function runsForCaller<T extends { sandboxProvider?: string | null; sandboxExecution?: unknown }>(
  ctx: AppContext,
  c: Context,
  runs: T[],
): T[] {
  if (runs.length === 0) return runs;
  const beta = getBetaTester(ctx, c);
  // Native process identity is recovery bookkeeping, and its nested provider
  // must not bypass the beta-only field.
  return runs.map(({ sandboxExecution: _execution, ...run }) => {
    if (beta) return run as T;
    const { sandboxProvider: _provider, ...rest } = run;
    return rest as T;
  });
}
