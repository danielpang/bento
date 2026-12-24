import type { Context, MiddlewareHandler } from "hono";
import type { AppContext } from "../context.js";

export const ACTOR_KEY = "bentoUserId";

/** There is no sign in: every request acts as the one local user. */
export function actorMiddleware(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    c.set(ACTOR_KEY, ctx.userId);
    return next();
  };
}

export function actor(c: Context): string {
  const userId = c.get(ACTOR_KEY) as string | undefined;
  if (!userId) throw new Error("actor middleware did not run");
  return userId;
}

/** The acting user, or null outside the middleware. For the error handler. */
export function maybeActor(c: Context): string | null {
  return (c.get(ACTOR_KEY) as string | undefined) ?? null;
}
