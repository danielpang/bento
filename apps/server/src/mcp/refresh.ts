import { eq, sql } from "drizzle-orm";
import { mcpCredentials, mcpServers } from "@bento/db";
import type { AppContext } from "../context.js";
import { OAuthError, refreshTokens } from "./oauth.js";
import { safeFetchPolicy } from "./safe-fetch.js";

/**
 * Refreshes one OAuth credential once. An inflight map collapses concurrent
 * refreshes in process; across processes pg_try_advisory_xact_lock elects
 * one, and a loser waits and re-reads the row. Never the blocking lock, which
 * pins a pooled connection for the HTTP call.
 */

const inflight = new Map<string, Promise<string | null>>();

export function refreshCredential(
  ctx: AppContext,
  server: typeof mcpServers.$inferSelect,
  credentialId: string,
  /** The access token that just failed or expired; a stored token that
   * differs from it means another refresher already ran. */
  staleToken: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const existing = inflight.get(credentialId);
  if (existing) return existing;
  const p = doRefresh(ctx, server, credentialId, staleToken, signal).finally(() => {
    inflight.delete(credentialId);
  });
  inflight.set(credentialId, p);
  return p;
}

async function doRefresh(
  ctx: AppContext,
  server: typeof mcpServers.$inferSelect,
  credentialId: string,
  staleToken: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const tokenEndpoint = server.tokenEndpoint;
  const clientId = server.clientId;
  if (!tokenEndpoint || !clientId) return null;

  // One short transaction: win the lock and read the row, or lose it. The
  // connection is released before any network call.
  const claim = await ctx.db.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${credentialId}, 0)) as ok`,
    );
    const won = ((locked as unknown as { rows?: { ok: boolean }[] }).rows?.[0]?.ok) === true;
    const [row] = await tx.select().from(mcpCredentials).where(eq(mcpCredentials.id, credentialId)).limit(1);
    return { won, row };
  });

  // Another process is refreshing. Wait briefly, then use what it wrote.
  if (!claim.won) {
    await delay(400, signal);
    const [row] = await ctx.db.select().from(mcpCredentials).where(eq(mcpCredentials.id, credentialId)).limit(1);
    return decryptAccess(ctx, row);
  }

  const row = claim.row;
  if (!row || row.kind !== "oauth" || !row.encryptedRefreshToken) return null;
  // The stored token already differs: another refresher ran, and a second
  // refresh would rotate the refresh token again. Compared by token, not
  // expiry.
  const current = decryptAccess(ctx, row);
  if (current && current !== staleToken) return current;
  // The credential must still belong to the endpoints it was minted against,
  // or a repointed server could receive the refresh token.
  if (row.tokenEndpointOrigin && row.tokenEndpointOrigin !== new URL(tokenEndpoint).origin) return null;

  let refreshToken: string;
  let clientSecret: string | null = null;
  try {
    refreshToken = ctx.secretBox.decrypt(row.encryptedRefreshToken);
    if (server.encryptedClientSecret) clientSecret = ctx.secretBox.decrypt(server.encryptedClientSecret);
  } catch {
    return null;
  }

  // The network call happens with no database connection held.
  let tokens;
  try {
    tokens = await refreshTokens(
      { tokenEndpoint, clientId, clientSecret, refreshToken, resource: server.resource ?? server.url },
      safeFetchPolicy(ctx.env),
      signal,
    );
  } catch (err) {
    // A dead grant or a transient failure both pass the 401 through; the next
    // request tries again.
    if (err instanceof OAuthError) return null;
    throw err;
  }

  await ctx.db
    .update(mcpCredentials)
    .set({
      encryptedSecret: ctx.secretBox.encrypt(tokens.accessToken),
      // Keep the old refresh token when the provider did not rotate it.
      encryptedRefreshToken: tokens.refreshToken
        ? ctx.secretBox.encrypt(tokens.refreshToken)
        : row.encryptedRefreshToken,
      expiresAt: tokens.expiresAt,
      scope: tokens.scope ?? row.scope,
      updatedAt: new Date(),
    })
    .where(eq(mcpCredentials.id, credentialId));
  return tokens.accessToken;
}

function decryptAccess(ctx: AppContext, row: typeof mcpCredentials.$inferSelect | undefined): string | null {
  if (!row) return null;
  try {
    return ctx.secretBox.decrypt(row.encryptedSecret);
  } catch {
    return null;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
