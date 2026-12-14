import { createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { mcpConnections, member, projects } from "@bento/db";
import { hasBetaFeatures } from "../feature-flags.js";
import type { AppContext } from "../context.js";

/**
 * Inbound MCP connections: tokens outside agents present to Bento's MCP
 * server. Only the sha256 is stored, every refusal is the same null, and
 * membership is re-read per request.
 */

const TOKEN_PREFIX = "bmcp_";
const REFRESH_PREFIX = "bmcr_";
const CODE_PREFIX = "bmcc_";

export function hashConnectionToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function mintPrefixed(prefix: string): { raw: string; hash: string; hint: string } {
  const raw = prefix + randomBytes(32).toString("base64url");
  return { raw, hash: hashConnectionToken(raw), hint: `…${raw.slice(-4)}` };
}

/** A fresh access token. The raw value is shown once and never stored. */
export function mintConnectionToken(): { raw: string; hash: string; hint: string } {
  return mintPrefixed(TOKEN_PREFIX);
}

/** A fresh refresh token. Used only on the OAuth token endpoint. */
export function mintRefreshToken(): { raw: string; hash: string } {
  const minted = mintPrefixed(REFRESH_PREFIX);
  return { raw: minted.raw, hash: minted.hash };
}

/** A fresh authorization code. Single use, exchanged for the token pair. */
export function mintAuthorizationCode(): { raw: string; hash: string } {
  const minted = mintPrefixed(CODE_PREFIX);
  return { raw: minted.raw, hash: minted.hash };
}

export interface ResolvedConnection {
  id: string;
  ownerId: string;
  organizationId: string | null;
  scope: "organization" | "projects";
  projectIds: string[];
}

/**
 * Authenticates the MCP endpoint by token hash, then re-reads membership.
 * Runs on the owner pool, so every later query must filter by the
 * connection's scope.
 */
export async function resolveConnection(ctx: AppContext, rawToken: string): Promise<ResolvedConnection | null> {
  if (!rawToken.startsWith(TOKEN_PREFIX)) return null;
  const [row] = await ctx.db
    .select()
    .from(mcpConnections)
    .where(eq(mcpConnections.tokenHash, hashConnectionToken(rawToken)))
    .limit(1);
  if (!row) return null;
  if (row.organizationId) {
    const [membership] = await ctx.db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, row.organizationId), eq(member.userId, row.ownerId)))
      .limit(1);
    if (!membership) return null;
  }
  return {
    id: row.id,
    ownerId: row.ownerId,
    organizationId: row.organizationId,
    scope: row.scope,
    projectIds: row.projectIds,
  };
}

/**
 * The projects this connection reaches, as a WHERE clause: the organization's
 * (the owner's in local mode), narrowed to the pinned ids under project
 * scope.
 */
export function connectionProjectFilter(conn: ResolvedConnection): SQL {
  const base = conn.organizationId
    ? eq(projects.organizationId, conn.organizationId)
    : and(eq(projects.ownerId, conn.ownerId), isNull(projects.organizationId))!;
  if (conn.scope === "organization") return base;
  if (conn.projectIds.length === 0) return sql`false`;
  return and(base, inArray(projects.id, conn.projectIds))!;
}

export async function projectForConnection(ctx: AppContext, conn: ResolvedConnection, projectId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(projectId)) return null;
  const [project] = await ctx.db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), connectionProjectFilter(conn)))
    .limit(1);
  return project ?? null;
}

/** Usage counters flush at most once per interval, as recordGrantUse does. */
const USAGE_FLUSH_MS = 5_000;
const pendingUsage = new Map<string, { count: number; timer: NodeJS.Timeout }>();

export function recordConnectionUse(ctx: AppContext, connectionId: string): void {
  const pending = pendingUsage.get(connectionId);
  if (pending) {
    pending.count += 1;
    return;
  }
  const timer = setTimeout(() => {
    const entry = pendingUsage.get(connectionId);
    pendingUsage.delete(connectionId);
    if (!entry) return;
    void ctx.db
      .update(mcpConnections)
      .set({
        lastUsedAt: new Date(),
        requestCount: sql`${mcpConnections.requestCount} + ${entry.count}`,
      })
      .where(eq(mcpConnections.id, connectionId))
      .catch(() => {});
  }, USAGE_FLUSH_MS);
  timer.unref?.();
  pendingUsage.set(connectionId, { count: 1, timer });
}

/**
 * Whether Bento's MCP server is on for the connection's member. Checked per
 * call and never cached, so turning beta off stops an existing token.
 */
export async function connectionOwnerIsBetaTester(ctx: AppContext, ownerId: string, organizationId: string | null): Promise<boolean> {
  return hasBetaFeatures(ctx, ownerId, organizationId);
}
