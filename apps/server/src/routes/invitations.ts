import { Hono } from "hono";
import { and, eq, gt } from "drizzle-orm";
import { invitation, organization, user } from "@bento/db";
import type { AppContext } from "../context.js";

/**
 * The invitation link's pre-session read: for a live id only, who was
 * invited, the team, and whether the address has an account. The id is the
 * capability; anything else is 404. userExists is a considered disclosure,
 * braked by invite-member and the metering below.
 */
export function invitationPreviewRoutes(ctx: AppContext) {
  /**
   * One budget per invitation id and one per caller, in memory on purpose: it
   * only stops tight loops. Per id alone cannot meter a sweep of distinct
   * ids, and the caller budget also bounds this map.
   */
  const hits = new Map<string, { windowStart: number; count: number }>();
  const WINDOW_MS = 60_000;
  const MAX_PER_ID = 60;
  const MAX_PER_CLIENT = 120;

  /** Only expired windows: clearing the map would let junk ids reset real counters. */
  function sweepExpired(now: number): void {
    for (const [key, hit] of hits) {
      if (now - hit.windowStart > WINDOW_MS) hits.delete(key);
    }
  }

  function allow(key: string, max: number): boolean {
    const now = Date.now();
    const hit = hits.get(key);
    if (!hit || now - hit.windowStart > WINDOW_MS) {
      if (hits.size > 10_000) sweepExpired(now);
      hits.set(key, { windowStart: now, count: 1 });
      return true;
    }
    hit.count += 1;
    return hit.count <= max;
  }

  return new Hono().get("/", async (c) => {
    // The body names a personal address and the URL is the capability, so
    // nothing is cached.
    c.header("cache-control", "no-store");
    const id = c.req.query("id");
    // Bounded rather than exact: an id that could not exist is refused for
    // the cost of a regex, not a three table join.
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return c.json({ error: "not found" }, 404);
    // The first forwarded hop, as the hosted proxy writes it. Metered only
    // when present: one shared bucket would lock every visitor out together.
    const client = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (client && !allow(`client:${client}`, MAX_PER_CLIENT)) {
      return c.json({ error: "too many requests" }, 429);
    }
    if (!allow(`id:${id}`, MAX_PER_ID)) return c.json({ error: "too many requests" }, 429);
    // One indexed query. better-auth lowercases emails on write, so plain
    // equality uses the unique index: do not re-fold case. Liveness is in the
    // WHERE, so an expired invitation reads as none.
    const [row] = await ctx.db
      .select({
        email: invitation.email,
        organizationName: organization.name,
        userId: user.id,
      })
      .from(invitation)
      .innerJoin(organization, eq(organization.id, invitation.organizationId))
      .leftJoin(user, eq(user.email, invitation.email))
      .where(and(eq(invitation.id, id), eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date())))
      .limit(1);
    if (!row) return c.json({ error: "not found" }, 404);
    return c.json({
      email: row.email,
      organizationName: row.organizationName,
      userExists: row.userId !== null,
    });
  });
}
