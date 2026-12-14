import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { agentRuns, mcpRunGrants } from "@bento/db";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES } from "../orchestrator/start-run.js";

/**
 * Run-scoped gateway tokens, the only credential a sandbox holds. One token
 * serves the MCP gateway and the model proxy. Only the sha256 is stored. A
 * token serves only while its run is queued, starting or running
 * (resolveGrant), so it dies however the run ends.
 */

const TOKEN_PREFIX = "bmg_";

export function hashGrantToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Mints or re-mints a run's grant. An upsert on run_id: executeRun can run
 * twice for one run (a crash, a pg-boss re-queue), and the new token must
 * replace the old.
 */
export async function mintRunGrant(
  ctx: AppContext,
  input: {
    runId: string;
    organizationId: string | null;
    actingUserId: string | null;
    serverIds: string[];
    /** The stored secrets the model proxy may use for this run. */
    modelCredentials?: string[];
    /**
     * The run's swarm, copied at mint and checked per call, so the grant
     * cannot follow a run repointed at another swarm.
     */
    swarmId?: string | null;
    ttlMs: number;
  },
): Promise<string> {
  const raw = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + input.ttlMs);
  await ctx.db
    .insert(mcpRunGrants)
    .values({
      runId: input.runId,
      organizationId: input.organizationId,
      actingUserId: input.actingUserId,
      tokenHash: hashGrantToken(raw),
      serverIds: input.serverIds,
      modelCredentials: input.modelCredentials ?? [],
      swarmId: input.swarmId ?? null,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: mcpRunGrants.runId,
      set: {
        tokenHash: hashGrantToken(raw),
        actingUserId: input.actingUserId,
        serverIds: input.serverIds,
        modelCredentials: input.modelCredentials ?? [],
        swarmId: input.swarmId ?? null,
        expiresAt,
        revokedAt: null,
        // A proxy failure in the run's last life is not this one's.
        proxyFailedAt: null,
      },
    });
  return raw;
}

/**
 * Pins a run's MCP servers onto its existing grant. Never re-mint: the
 * sandbox already holds the token. An empty list detaches the servers and
 * keeps the proxy.
 */
export async function setRunGrantServers(ctx: AppContext, runId: string, serverIds: string[]): Promise<void> {
  await ctx.db.update(mcpRunGrants).set({ serverIds }).where(eq(mcpRunGrants.runId, runId));
}

/** Ends the grant with its run. Behind the terminal paths' CAS, so once. */
export async function revokeRunGrant(ctx: AppContext, runId: string): Promise<void> {
  try {
    await ctx.db
      .update(mcpRunGrants)
      .set({ revokedAt: new Date() })
      .where(eq(mcpRunGrants.runId, runId));
  } catch (err) {
    // Revocation must never fail the run's own close; the TTL is the
    // backstop.
    console.error(`could not revoke the MCP grant for run ${runId}:`, err);
  }
}

/**
 * Reattach: the sandbox holds the original token, so the row is extended,
 * never re-minted. A revoked or expired grant stays dead.
 */
export async function extendRunGrant(ctx: AppContext, runId: string, ttlMs: number): Promise<void> {
  await ctx.db
    .update(mcpRunGrants)
    .set({ expiresAt: new Date(Date.now() + ttlMs) })
    .where(and(eq(mcpRunGrants.runId, runId), sql`${mcpRunGrants.revokedAt} is null`));
}

export async function runGrantExists(ctx: AppContext, runId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: mcpRunGrants.id })
    .from(mcpRunGrants)
    .where(eq(mcpRunGrants.runId, runId))
    .limit(1);
  return Boolean(row);
}

/** What a run's live grant covers (MCP servers, proxied keys), or null without one. */
export async function runGrantUses(
  ctx: AppContext,
  runId: string,
): Promise<{ serverIds: string[]; modelCredentials: string[] } | null> {
  const [row] = await ctx.db
    .select({
      serverIds: mcpRunGrants.serverIds,
      modelCredentials: mcpRunGrants.modelCredentials,
      revokedAt: mcpRunGrants.revokedAt,
    })
    .from(mcpRunGrants)
    .where(eq(mcpRunGrants.runId, runId))
    .limit(1);
  if (!row || row.revokedAt) return null;
  return {
    serverIds: Array.isArray(row.serverIds) ? row.serverIds : [],
    modelCredentials: row.modelCredentials ?? [],
  };
}

/** Records that the model proxy itself failed a request. Best effort. */
export async function markModelProxyFailed(ctx: AppContext, grantId: string): Promise<void> {
  try {
    await ctx.db.update(mcpRunGrants).set({ proxyFailedAt: new Date() }).where(eq(mcpRunGrants.id, grantId));
  } catch (err) {
    console.error(`could not record a model proxy failure on grant ${grantId}:`, err);
  }
}

/**
 * Clears the failure stamp once a later request reaches the provider. Only a
 * stamp older than that request is cleared. Best effort.
 */
export async function clearModelProxyFailure(ctx: AppContext, grantId: string, before: Date): Promise<void> {
  try {
    await ctx.db
      .update(mcpRunGrants)
      .set({ proxyFailedAt: null })
      .where(and(eq(mcpRunGrants.id, grantId), lt(mcpRunGrants.proxyFailedAt, before)));
  } catch (err) {
    console.error(`could not clear the model proxy failure on grant ${grantId}:`, err);
  }
}

/**
 * Whether the proxy's last word was its own failure, so a failed run is not
 * billed. Read from the grant, never from the run's error text.
 */
export async function runHadModelProxyFailure(ctx: AppContext, runId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ proxyFailedAt: mcpRunGrants.proxyFailedAt })
    .from(mcpRunGrants)
    .where(eq(mcpRunGrants.runId, runId))
    .limit(1);
  return Boolean(row?.proxyFailedAt);
}

/** Whether the run has a live grant pinning a server (the resume path's MCP flags). */
export async function runHasActiveMcp(ctx: AppContext, runId: string): Promise<boolean> {
  return (await runGrantServerIds(ctx, runId)).length > 0;
}

/**
 * The servers a live grant pins. The resume path uses it for the MCP flags
 * and for what the prompt may claim.
 */
export async function runGrantServerIds(ctx: AppContext, runId: string): Promise<string[]> {
  const [row] = await ctx.db
    .select({ serverIds: mcpRunGrants.serverIds, revokedAt: mcpRunGrants.revokedAt })
    .from(mcpRunGrants)
    .where(eq(mcpRunGrants.runId, runId))
    .limit(1);
  if (!row || row.revokedAt || !Array.isArray(row.serverIds)) return [];
  return row.serverIds;
}

/** Sweep: deletes rows expired for more than a week. */
export async function sweepExpiredGrants(ctx: AppContext): Promise<void> {
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60_000);
  await ctx.db.delete(mcpRunGrants).where(lt(mcpRunGrants.expiresAt, cutoff));
}

export interface ResolvedGrant {
  id: string;
  runId: string;
  organizationId: string | null;
  actingUserId: string | null;
  serverIds: string[];
  modelCredentials: string[];
  swarmId: string | null;
  /** When the grant stops serving, whatever its run does. */
  expiresAt: Date;
  proxyFailed: boolean;
}

/**
 * Authenticates the gateway and the model proxy by token hash. Every refusal
 * is the same null. A grant serves only while its run is queued, starting or
 * running, which covers every path that ends a run without revoking.
 */
export async function resolveGrant(ctx: AppContext, rawToken: string): Promise<ResolvedGrant | null> {
  if (!rawToken.startsWith(TOKEN_PREFIX)) return null;
  const [found] = await ctx.db
    .select({ grant: mcpRunGrants })
    .from(mcpRunGrants)
    .innerJoin(agentRuns, eq(agentRuns.id, mcpRunGrants.runId))
    .where(and(eq(mcpRunGrants.tokenHash, hashGrantToken(rawToken)), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  const row = found?.grant;
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() < Date.now()) return null;
  return {
    id: row.id,
    runId: row.runId,
    organizationId: row.organizationId,
    actingUserId: row.actingUserId,
    serverIds: row.serverIds,
    modelCredentials: row.modelCredentials ?? [],
    swarmId: row.swarmId,
    expiresAt: row.expiresAt,
    proxyFailed: row.proxyFailedAt !== null,
  };
}

/** Usage counters flush at most once per interval per grant. */
const USAGE_FLUSH_MS = 5_000;
const pendingUsage = new Map<string, { count: number; timer: NodeJS.Timeout }>();

export function recordGrantUse(ctx: AppContext, grantId: string): void {
  const pending = pendingUsage.get(grantId);
  if (pending) {
    pending.count += 1;
    return;
  }
  const timer = setTimeout(() => {
    const entry = pendingUsage.get(grantId);
    pendingUsage.delete(grantId);
    if (!entry) return;
    void ctx.db
      .update(mcpRunGrants)
      .set({
        lastUsedAt: new Date(),
        requestCount: sql`${mcpRunGrants.requestCount} + ${entry.count}`,
      })
      .where(and(eq(mcpRunGrants.id, grantId), isNotNull(mcpRunGrants.id)))
      .catch(() => {});
  }, USAGE_FLUSH_MS);
  timer.unref?.();
  pendingUsage.set(grantId, { count: 1, timer });
}
