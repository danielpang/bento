import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { ping } from "@bento/db";
import type { AppContext } from "./context.js";
import { actorMiddleware, maybeActor } from "./middleware/actor.js";
import { tenantMiddleware } from "./middleware/tenant.js";
import { artifactRoutes } from "./routes/artifacts.js";
import { boardEventRoutes, runRoutes } from "./routes/runs.js";
import { featureRoutes } from "./routes/features.js";
import { profileRoutes } from "./routes/profiles.js";
import { projectRoutes } from "./routes/projects.js";
import { runnerRoutes } from "./routes/runner.js";
import { agentAccountRoutes } from "./routes/agent-accounts.js";
import { secretRoutes } from "./routes/secrets.js";
import { customProviderRoutes } from "./routes/custom-providers.js";
import { usageRoutes } from "./routes/usage.js";
import { settingsRoutes } from "./routes/settings.js";
import { skillProposalRoutes } from "./routes/skill-proposals.js";
import { skillRoutes } from "./routes/skills.js";
import { stageRoutes } from "./routes/stages.js";
import { swarmRoutes } from "./routes/swarms.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { catalogRoutes } from "./routes/catalog.js";
import { githubRoutes } from "./routes/github.js";
import { linearRoutes } from "./routes/linear.js";
import { mcpRoutes } from "./routes/mcp.js";
import { mcpGatewayRoutes } from "./routes/mcp-gateway.js";
import { projectChatRoutes } from "./routes/project-chat.js";
import { BrowserHost } from "./browser/host.js";
import { browserHostRoutes, browserToolRoutes } from "./routes/browser.js";
import { projectToolRoutes } from "./routes/project-tools.js";
import { commitSigningRoutes } from "./routes/commit-signing.js";
import { modelProxyRoutes } from "./routes/model-proxy.js";
import { accountRoutes } from "./routes/account.js";
import { flagRoutes } from "./routes/flags.js";
import { feedbackRoutes } from "./routes/feedback.js";

export function createApp(ctx: AppContext) {
  const app = new Hono();

  /**
   * Last stop for an uncaught error. The HTTPException check is duck-typed,
   * not instanceof, so one thrown by a second resolved copy of hono keeps its
   * status.
   */
  app.onError((err, c) => {
    const refusal = err as { getResponse?: () => Response };
    if (typeof refusal.getResponse === "function") {
      const res = refusal.getResponse();
      // The cast bridges Node's two ReadableStream declarations.
      return c.newResponse(res.body as unknown as ReadableStream | null, res);
    }
    ctx.analytics?.captureException(err, maybeActor(c), null, {
      path: c.req.path,
      method: c.req.method,
    });
    console.error(`unhandled error on ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: "internal server error" }, 500);
  });

  app.get("/api/health", async (c) => {
    try {
      await ping(ctx.db);
      return c.json({ ok: true, mode: ctx.env.BENTO_MODE, driver: ctx.drivers.default.provider, sandbox: ctx.env.BENTO_SANDBOX_DRIVER });
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 503);
    }
  });

  // Webhooks authenticate by signature, not by session.
  app.route("/api/webhooks", webhookRoutes(ctx));

  // Authenticated by a run-scoped grant token. Outside the tenant middleware,
  // with no database connection held across proxied streams.
  app.route("/api/mcp-gateway", mcpGatewayRoutes(ctx));
  // The same grant token, for a project coordinator's thread commands.
  app.route("/api/project-tools", projectToolRoutes(ctx));
  // And for signing the commits of an agent kept from the person's key.
  app.route("/api/commit-signatures", commitSigningRoutes(ctx));
  // And for agents using the desktop app's browser panel.
  const browserHost = new BrowserHost();
  app.route("/api/browser-tools", browserToolRoutes(ctx, browserHost));
  app.route("/api/browser", browserHostRoutes(ctx, browserHost));

  // Same grant token. Outside actor and tenant middleware, with no database
  // connection held while a completion streams.
  app.route("/api/model-proxy", modelProxyRoutes(ctx));

  // No tenant data, so outside the authenticated routes. See agent-models.ts.
  app.route(
    "/api/catalog",
    catalogRoutes({ askClis: ctx.drivers?.default?.provider === "local-process" }),
  );

  app.route("/api/flags", flagRoutes(ctx));
  app.route("/api/feedback", new Hono().use("*", actorMiddleware(ctx)).route("/", feedbackRoutes(ctx)));

  const api = new Hono()
    .use("*", actorMiddleware(ctx))
    .use("*", tenantMiddleware(ctx))
    .route("/projects", projectRoutes(ctx))
    .route("/projects", projectChatRoutes(ctx))
    .route("/board", boardEventRoutes(ctx))
    .route("/features", featureRoutes(ctx))
    .route("/artifacts", artifactRoutes(ctx))
    .route("/profiles", profileRoutes(ctx))
    .route("/stages", stageRoutes(ctx))
    .route("/swarms", swarmRoutes(ctx))
    .route("/runs", runRoutes(ctx))
    .route("/runner", runnerRoutes(ctx))
    .route("/secrets", secretRoutes(ctx))
    .route("/agent-accounts", agentAccountRoutes(ctx))
    .route("/custom-providers", customProviderRoutes(ctx))
    .route("/github", githubRoutes(ctx))
    .route("/linear", linearRoutes(ctx))
    .route("/mcp", mcpRoutes(ctx))
    .route("/account", accountRoutes(ctx))
    .route("/settings", settingsRoutes(ctx))
    .route("/skills", skillRoutes(ctx))
    .route("/features", skillProposalRoutes(ctx))
    .route("/usage", usageRoutes(ctx));

  app.route("/api", api);

  // A browser sign in ends on a redirect to a page of this origin.
  const webDir = ctx.env.BENTO_WEB_DIR;
  if (webDir) {
    app.get("*", async (c, next) => {
      if (c.req.path.startsWith("/api/")) return next();
      try {
        c.header("cache-control", "no-cache");
        return c.html(await readFile(path.join(webDir, "index.html"), "utf8"));
      } catch {
        return next();
      }
    });
  }

  return app;
}

export type AppType = ReturnType<typeof createApp>;

