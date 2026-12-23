import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { agentRuns, features } from "@bento/db";
import { z } from "zod";
import type { BrowserAnswer, BrowserHost, BrowserRequest } from "../browser/host.js";
import { handleBrowserMcp } from "../browser/tools.js";
import type { AppContext } from "../context.js";
import { recordGrantUse, resolveGrant } from "../mcp/grants.js";
import { isLoopbackHost } from "./settings.js";

const KEEPALIVE_MS = 25_000;
/** A screenshot is the largest answer. */
const ANSWER_MAX_CHARS = 20_000_000;

const page = { url: z.string(), title: z.string(), loading: z.boolean() };
const answerBody = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), ...page, value: z.string().optional(), image: z.string().max(ANSWER_MAX_CHARS).optional() }),
  z.object({ ok: z.literal(false), error: z.string().max(2000) }),
]);

/** The desktop app's end of its browser panel. Local mode only: the app and the server share a person. */
export function browserHostRoutes(ctx: AppContext, host: BrowserHost) {
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    if (ctx.env.BENTO_MODE === "multi" || !isLoopbackHost(c.req.url)) return c.json({ error: "not found" }, 404);
    await next();
  });

  /** What agents ask of the panel, as they ask it. */
  routes.get("/requests", (c) => {
    // Every browser names one of these from another site; the app sends neither. A web page must not take the panel's place.
    if (c.req.header("origin") || c.req.header("sec-fetch-site")) return c.json({ error: "not found" }, 404);
    return streamSSE(c, async (stream) => {
      let ended = () => {};
      const end = new Promise<void>((resolve) => (ended = resolve));
      const disconnect = host.connect((request: BrowserRequest) => {
        void stream.writeSSE({ event: "browser_request", data: JSON.stringify(request) });
      });
      const alive = setInterval(() => void stream.writeSSE({ event: "keepalive", data: "" }), KEEPALIVE_MS);
      stream.onAbort(ended);
      try {
        await stream.writeSSE({ event: "keepalive", data: "" });
        await end;
      } finally {
        clearInterval(alive);
        disconnect();
      }
    });
  });

  routes.post("/requests/:id", async (c) => {
    const answer = answerBody.safeParse(await c.req.json().catch(() => null));
    if (!answer.success) return c.json({ error: "not an answer" }, 400);
    return host.settle(c.req.param("id"), answer.data) ? c.body(null, 204) : c.json({ error: "not found" }, 404);
  });
  return routes;
}

/**
 * The browser panel as an agent's MCP server. The run's grant token says which
 * card is asking, and it is served only while that card is on Bento's browser.
 */
export function browserToolRoutes(ctx: AppContext, host: BrowserHost) {
  return new Hono().post("/mcp", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const grant = auth.startsWith("Bearer ") ? await resolveGrant(ctx, auth.slice("Bearer ".length).trim()) : null;
    if (!grant) return c.json({ error: "not found" }, 404);
    const [feature] = await ctx.db
      .select({ id: features.id, browser: features.browser })
      .from(agentRuns)
      .innerJoin(features, eq(features.id, agentRuns.featureId))
      .where(eq(agentRuns.id, grant.runId))
      .limit(1);
    if (feature?.browser !== "bento") return c.json({ error: "not found" }, 404);
    recordGrantUse(ctx, grant.id);
    const answer = await handleBrowserMcp((command) => host.ask(feature.id, command), await c.req.json().catch(() => null));
    return answer ? c.json(answer) : c.body(null, 202);
  });
}
