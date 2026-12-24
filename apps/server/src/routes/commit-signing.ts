import { Hono } from "hono";
import type { AppContext } from "../context.js";
import { resolveGrant } from "../mcp/grants.js";
import { TokenBuckets } from "../mcp/rate-limit.js";
import { COMMIT_PAYLOAD_MAX, isGitObject, personSigningKey, signGitObject } from "../orchestrator/commit-signing.js";

const buckets = new TokenBuckets({ capacity: 60, refillPerMs: 6 / 1000 });

/**
 * Signs a commit for an agent whose sandbox keeps it from the person's key.
 * Authenticated by the run's grant, so it serves only while the run lives.
 * The key never leaves this process; every refusal is the same 404.
 */
export function commitSigningRoutes(ctx: AppContext) {
  return new Hono().post("/", async (c) => {
    const refused = () => c.text("not found\n", 404);
    if (ctx.env.BENTO_SANDBOX_DRIVER !== "sandbox-runtime") return refused();
    const auth = c.req.header("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return refused();
    const grant = await resolveGrant(ctx, auth.slice("Bearer ".length).trim());
    if (!grant) return refused();
    if (!buckets.take(grant.runId)) return c.text("Too many signatures. Wait a few seconds.\n", 429);
    if (Number(c.req.header("content-length") ?? 0) > COMMIT_PAYLOAD_MAX) return refused();
    const payload = Buffer.from(await c.req.arrayBuffer());
    if (payload.length > COMMIT_PAYLOAD_MAX || !isGitObject(payload)) return refused();
    const key = await personSigningKey();
    if (!key) return refused();
    try {
      return c.text(await signGitObject(key, payload));
    } catch (err) {
      console.error(`could not sign a commit for run ${grant.runId}:`, err);
      return refused();
    }
  });
}
