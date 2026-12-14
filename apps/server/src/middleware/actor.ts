import type { Context, MiddlewareHandler } from "hono";
import type { AppContext } from "../context.js";

export const ACTOR_KEY = "bentoUserId";
export const ORG_KEY = "bentoOrgId";

/**
 * Resolves the acting user and organization. Local mode: the local user, no
 * org. Multi mode: the better-auth session (cookie or bearer token), else
 * rejected.
 */
export function actorMiddleware(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (ctx.env.BENTO_MODE !== "multi" || !ctx.auth) {
      c.set(ACTOR_KEY, ctx.userId);
      c.set(ORG_KEY, null);
      return next();
    }

    const session = await ctx.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session?.user) {
      return c.json({ error: "sign in required" }, 401);
    }
    c.set(ACTOR_KEY, session.user.id);
    // Set by the organization plugin when the user switches orgs. Null means
    // none picked yet.
    c.set(ORG_KEY, (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null);
    return next();
  };
}

export function actor(c: Context): string {
  const userId = c.get(ACTOR_KEY) as string | undefined;
  if (!userId) throw new Error("actor middleware did not run");
  return userId;
}

/** The organization this request acts in, or null in local mode. */
export function activeOrg(c: Context): string | null {
  return (c.get(ORG_KEY) as string | null | undefined) ?? null;
}

/** The acting user, or null outside the middleware. For the error handler. */
export function maybeActor(c: Context): string | null {
  return (c.get(ACTOR_KEY) as string | undefined) ?? null;
}
