import { eq } from "drizzle-orm";
import type { SwarmAccessState } from "@bento/core";
import { user } from "@bento/db";
import type { Context, MiddlewareHandler } from "hono";
import type { AppContext } from "./context.js";
import { actor } from "./middleware/actor.js";

/** The PostHog flag for hosted swarms. It matches the person property `email`. */
export const HOSTED_SWARMS_FLAG = "hosted-swarms";

export interface SwarmFlagPerson {
  email: string;
}

const ANSWER_TTL_MS = 60_000;
/** A flag PostHog could not answer is asked again sooner. */
const FAILURE_TTL_MS = 10_000;
const FLAG_TIMEOUT_MS = 3_000;
const MAX_CACHED = 10_000;

class ExpiringCache<V> {
  private entries = new Map<string, { value: V; expires: number }>();

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires > Date.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    if (this.entries.size >= MAX_CACHED) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expires: Date.now() + ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

const answers = new ExpiringCache<SwarmAccessState>();

/** Drops every cached answer, so a test can change what PostHog says. */
export function forgetSwarmAccess(): void {
  answers.clear();
}

/**
 * Whether this person may run swarms. Local Bento and a server with no
 * PostHog key are open. An unanswered flag is "unavailable": refused, never
 * read as the waitlist.
 */
export async function swarmAccessFor(ctx: AppContext, userId: string): Promise<SwarmAccessState> {
  if (ctx.env.BENTO_MODE !== "multi") return "open";
  const isFeatureEnabled = ctx.analytics?.isFeatureEnabled;
  if (!isFeatureEnabled) return "open";

  const cached = answers.get(userId);
  if (cached) return cached;

  const [person] = await ctx.db.select({ email: user.email }).from(user).where(eq(user.id, userId)).limit(1);
  if (!person) return "unavailable";
  const properties: SwarmFlagPerson = { email: person.email };
  try {
    const enabled = await withTimeout(
      isFeatureEnabled.call(ctx.analytics, HOSTED_SWARMS_FLAG, userId, { ...properties }),
      FLAG_TIMEOUT_MS,
    );
    if (enabled === undefined) throw new Error("PostHog did not answer");
    const state: SwarmAccessState = enabled ? "open" : "waitlist";
    answers.set(userId, state, ANSWER_TTL_MS);
    return state;
  } catch (err) {
    console.warn(`[swarms] ${HOSTED_SWARMS_FLAG} could not be evaluated for user ${userId}:`, err);
    answers.set(userId, "unavailable", FAILURE_TTL_MS);
    return "unavailable";
  }
}

const REQUEST_KEY = "swarmAccess";

export async function requestSwarmAccess(ctx: AppContext, c: Context): Promise<SwarmAccessState> {
  const stored = c.get(REQUEST_KEY) as SwarmAccessState | undefined;
  if (stored) return stored;
  const state = await swarmAccessFor(ctx, actor(c));
  c.set(REQUEST_KEY, state);
  return state;
}

/**
 * Asks before the tenant transaction opens, so the PostHog round trip never
 * holds a pooled connection.
 */
export function warmSwarmAccess(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== "GET" && /^\/api\/swarms(\/|$)/.test(c.req.path)) await requestSwarmAccess(ctx, c);
    await next();
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
