import { and, lt, notInArray, sql } from "drizzle-orm";
import { mcpConnections, mcpOAuthClients, mcpOAuthCodes, mcpOAuthRequests } from "@bento/db";
import type { AppContext } from "../context.js";

/**
 * Reclaims rows an unfinished OAuth flow leaves. `/register` is an
 * unauthenticated insert, so the client table would otherwise grow without
 * bound.
 */

/** Grace before an expired row is deleted. */
const GRACE_MS = 60 * 60_000;

/** How long an unused client registration is kept. */
const UNUSED_CLIENT_MS = 30 * 24 * 60 * 60_000;

export async function sweepExpiredOAuth(ctx: AppContext): Promise<void> {
  const cutoff = new Date(Date.now() - GRACE_MS);
  await ctx.db.delete(mcpOAuthCodes).where(lt(mcpOAuthCodes.expiresAt, cutoff));
  await ctx.db.delete(mcpOAuthRequests).where(lt(mcpOAuthRequests.expiresAt, cutoff));

  /** A client goes only once no connection names it. */
  const used = ctx.db
    .select({ clientId: sql<string>`${mcpConnections.oauthClientId}` })
    .from(mcpConnections)
    .where(sql`${mcpConnections.oauthClientId} is not null`);
  await ctx.db
    .delete(mcpOAuthClients)
    .where(
      and(
        lt(mcpOAuthClients.createdAt, new Date(Date.now() - UNUSED_CLIENT_MS)),
        notInArray(mcpOAuthClients.clientId, used),
      ),
    );
}
