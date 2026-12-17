import { Hono, type Context, type Next } from "hono";
import { cors } from "hono/cors";
import { ping } from "@bento/db";
import type { AppContext } from "./context.js";
import { activeOrg, actorMiddleware, maybeActor } from "./middleware/actor.js";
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
import { settingsRoutes } from "./routes/settings.js";
import { teamRoutes } from "./routes/team.js";
import { stageRoutes } from "./routes/stages.js";
import { swarmRoutes } from "./routes/swarms.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { catalogRoutes } from "./routes/catalog.js";
import { and, eq } from "drizzle-orm";
import { invitation, member } from "@bento/db";
import { invitationPreviewRoutes } from "./routes/invitations.js";
import { githubRoutes } from "./routes/github.js";
import { linearRoutes } from "./routes/linear.js";
import { slackRoutes } from "./routes/slack.js";
import { mcpRoutes } from "./routes/mcp.js";
import { mcpGatewayRoutes } from "./routes/mcp-gateway.js";
import { projectChatRoutes } from "./routes/project-chat.js";
import { projectToolRoutes } from "./routes/project-tools.js";
import { modelProxyRoutes } from "./routes/model-proxy.js";
import { mcpConnectionRoutes } from "./routes/mcp-connections.js";
import { mcpEndpointRoutes } from "./routes/mcp-endpoint.js";
import { mcpOAuthConsentRoutes, mcpOAuthPublicRoutes } from "./routes/mcp-oauth.js";
import { mcpWellKnownRoutes } from "./routes/mcp-well-known.js";
import { contactRoutes } from "./routes/contact.js";
import { accountRoutes } from "./routes/account.js";
import { flagRoutes } from "./routes/flags.js";
import { swarmWaitlistRoutes } from "./routes/swarm-waitlist.js";
import { feedbackRoutes } from "./routes/feedback.js";
import { cloneRoutes } from "./routes/clones.js";
import { machineRoutes } from "./routes/machine.js";
import { featureHandoffRoutes, handoffRoutes, workstreamHandoffRoutes } from "./routes/handoff.js";
import { remoteAccessGuard } from "./middleware/remote-access.js";
import { warmSwarmAccess } from "./swarm-access.js";
import { posthogApiKey } from "./env.js";
import { accountDeletionBlockedReason } from "./auth.js";
import { BUILD_HEADER, cachedStatic, createWebShell } from "./web-shell.js";

export interface AppExtras {
  /**
   * Routes from the optional cloud module, under /api/billing. They
   * authenticate through the loader's helpers, not the tenant middleware.
   */
  cloudRoutes?: Hono;
}

export function createApp(ctx: AppContext, extras: AppExtras = {}) {
  const app = new Hono();

  // Ahead of the routes: the build id rides on every API response.
  const shell = ctx.env.BENTO_WEB_DIR ? createWebShell(ctx.env.BENTO_WEB_DIR) : null;
  if (shell && !shell.load()) {
    console.warn(`BENTO_WEB_DIR=${ctx.env.BENTO_WEB_DIR} has no index.html yet: the console is not being served`);
  }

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
    ctx.analytics?.captureException(err, maybeActor(c), activeOrg(c), {
      path: c.req.path,
      method: c.req.method,
    });
    console.error(`unhandled error on ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: "internal server error" }, 500);
  });

  if (ctx.remoteAccess) app.use("*", remoteAccessGuard(ctx.remoteAccess));

  // CORS before the routes. set-auth-token must be exposed or browsers drop
  // the bearer token.
  if (ctx.env.BENTO_MODE === "multi") {
    app.use(
      "/api/*",
      cors({
        origin: ctx.env.BENTO_TRUSTED_ORIGINS,
        allowHeaders: ["Content-Type", "Authorization"],
        allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        exposeHeaders: ["Content-Length", "set-auth-token"],
        credentials: true,
        maxAge: 600,
      }),
    );
  }

  // The console build id, which a tab compares with its own.
  if (shell) {
    app.use("/api/*", async (c, next) => {
      await next();
      if (shell.build) c.res.headers.set(BUILD_HEADER, shell.build);
    });
  }

  app.get("/api/health", async (c) => {
    try {
      await ping(ctx.db);
      // Null in local mode and whenever the key is unset.
      const posthogKey = posthogApiKey(ctx.env);
      return c.json({
        ok: true,
        mode: ctx.env.BENTO_MODE,
        driver: ctx.drivers.default.provider,
        selectableSandboxProviders: ctx.drivers.selectable(),
        build: shell?.build ?? undefined,
        // Without a contact inbox the console opens a GitHub issue instead.
        contact: Boolean(ctx.env.BENTO_CONTACT_EMAIL),
        social: {
          github: Boolean(ctx.env.GITHUB_CLIENT_ID && ctx.env.GITHUB_CLIENT_SECRET),
          google: Boolean(ctx.env.GOOGLE_CLIENT_ID && ctx.env.GOOGLE_CLIENT_SECRET),
        },
        // A public phc_ key, used by the console for exception capture.
        ...(posthogKey
          ? {
              posthog: {
                apiKey: posthogKey,
                host: ctx.env.POSTHOG_HOST,
                environment: ctx.env.BENTO_ENVIRONMENT,
              },
            }
          : {}),
      });
    } catch (err) {
      return c.json({ ok: false, error: String(err) }, 503);
    }
  });

  if (ctx.auth) {
    const auth = ctx.auth;
    /**
     * Owners cannot delete their account. better-auth answers 200 and mails
     * in the background, so the refusal sits in front of it.
     */
    app.post("/api/auth/delete-user", async (c) => {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (session) {
        const reason = await accountDeletionBlockedReason(ctx.db, session.user.id);
        if (reason) return c.json({ message: reason, error: reason }, 400);
      }
      return handleAuth(c);
    });
    /**
     * The plan limit on invitations, in front of better-auth. The
     * organization comes only from a membership this caller holds: the body's
     * organizationId would let anyone read another tenant's plan from the
     * refusal.
     */
    app.post("/api/auth/organization/invite-member", async (c) => {
      if (ctx.entitlements) {
        const body = (await c.req.raw.clone().json().catch(() => null)) as { organizationId?: string } | null;
        const session = await auth.api.getSession({ headers: c.req.raw.headers });
        const activeOrganizationId = session?.session.activeOrganizationId ?? null;
        const wanted = body?.organizationId ?? activeOrganizationId;
        if (session && wanted) {
          const [membership] = await ctx.db
            .select({ id: member.id })
            .from(member)
            .where(and(eq(member.organizationId, wanted), eq(member.userId, session.user.id)))
            .limit(1);
          if (membership) {
            const refusal = await ctx.entitlements.canAddMember(wanted);
            // `message` as well as `error`: better-auth clients read the
            // former.
            if (refusal) return c.json({ message: refusal.reason, error: refusal.reason, code: "PLAN_LIMIT" }, 402);
          }
        }
      }
      return handleAuth(c);
    });
    app.on(["GET", "POST"], "/api/auth/*", (c) => handleAuth(c));

    /**
     * better-auth's handler, plus an announcement of headcount changes. The
     * organization is resolved first because two routes carry only an
     * invitation id.
     */
    async function handleAuth(c: { req: { url: string; raw: Request } }): Promise<Response> {
      const announce = ctx.entitlements?.onMembershipChanged;
      const action = membershipAction(new URL(c.req.url).pathname);
      if (!announce || !action) return auth.handler(c.req.raw);

      const body = (await c.req.raw.clone().json().catch(() => null)) as
        | { organizationId?: string; invitationId?: string }
        | null;
      const organizationId = await organizationForAction(c, body);
      const response = await auth.handler(c.req.raw);
      // Only a change that happened: a refused invitation moves no seat.
      if (organizationId && response.ok) {
        void announce(organizationId).catch((err: unknown) => {
          // The membership change already succeeded. Billing reconciles
          // later.
          console.warn(`membership change announcement failed for ${organizationId}:`, err);
        });
      }
      return response;
    }

    /**
     * Which organization a membership route is about. The body's id is a
     * claim, checked against a membership this caller holds.
     */
    async function organizationForAction(
      c: { req: { url: string; raw: Request } },
      body: { organizationId?: string; invitationId?: string } | null,
    ): Promise<string | null> {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (!session) return null;

      const claimed = body?.organizationId ?? null;
      if (claimed) {
        const [membership] = await ctx.db
          .select({ id: member.id })
          .from(member)
          .where(and(eq(member.organizationId, claimed), eq(member.userId, session.user.id)))
          .limit(1);
        // A leave may have removed the membership. The session's organization
        // answers below.
        if (membership) return claimed;
      }

      if (body?.invitationId) {
        const [row] = await ctx.db
          .select({ organizationId: invitation.organizationId })
          .from(invitation)
          .where(eq(invitation.id, body.invitationId))
          .limit(1);
        if (row) return row.organizationId;
      }
      return session.session.activeOrganizationId ?? null;
    }
  }

  if (extras.cloudRoutes) app.route("/api/billing", extras.cloudRoutes);

  // Webhooks authenticate by signature, not by session.
  app.route("/api/webhooks", webhookRoutes(ctx));

  // Authenticated by a run-scoped grant token. Outside the tenant middleware,
  // with no database connection held across proxied streams.
  app.route("/api/mcp-gateway", mcpGatewayRoutes(ctx));
  // The same grant token, for a project coordinator's thread commands.
  app.route("/api/project-tools", projectToolRoutes(ctx));

  // Same grant token. Outside actor and tenant middleware, with no database
  // connection held while a completion streams.
  app.route("/api/model-proxy", modelProxyRoutes(ctx));

  // Bento as an MCP server. Hosts discover OAuth from a 401 on /mcp. CORS is
  // open: the host is a desktop app.
  const mcpCors = cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "MCP-Protocol-Version", "Last-Event-ID"],
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    exposeHeaders: ["WWW-Authenticate", "MCP-Protocol-Version"],
    maxAge: 600,
  });
  app.use("/mcp", mcpCors);
  app.use("/mcp/*", mcpCors);
  app.use("/mcp-oauth/*", mcpCors);
  app.use("/.well-known/*", mcpCors);
  app.route("/.well-known", mcpWellKnownRoutes(ctx));
  app.route("/mcp", mcpEndpointRoutes(ctx));
  app.route("/mcp-oauth", mcpOAuthPublicRoutes(ctx));
  // Kept as an alias of /mcp so an already-configured PAT still works.
  app.route("/api/mcp-server", mcpEndpointRoutes(ctx));

  // No tenant data, so outside the authenticated routes. See agent-models.ts.
  app.route(
    "/api/catalog",
    catalogRoutes({ askClis: ctx.env.BENTO_MODE === "local" && ctx.drivers?.default?.provider === "local-process" }),
  );

  // Public on purpose: the invitation id is the capability.
  app.route("/api/invitation-preview", invitationPreviewRoutes(ctx));

  /**
   * Waits on PostHog, so it sits outside the tenant transaction. Actor is the
   * whole check.
   */
  app.route("/api/flags", flagRoutes(ctx));
  // Asks sandboxes and CLIs, so it too sits outside the tenant transaction.
  app.route("/api/machine", new Hono().use("*", actorMiddleware(ctx)).route("/", machineRoutes(ctx)));
  // A clone can take minutes, so it too sits outside the tenant transaction.
  app.route("/api/clones", new Hono().use("*", actorMiddleware(ctx)).route("/", cloneRoutes(ctx)));
  // A move streams a card's repositories, so it too sits outside the tenant transaction.
  app.route("/api/handoff", new Hono().use("*", actorMiddleware(ctx)).route("/", handoffRoutes(ctx)));
  app.route("/api/features", new Hono().use("/:id/handoff/*", actorMiddleware(ctx)).use("/:id/handoff", actorMiddleware(ctx)).route("/", featureHandoffRoutes(ctx)));
  const workstreamHandoff = "/:id/chat/sessions/:sessionId/handoff";
  app.route(
    "/api/projects",
    new Hono().use(`${workstreamHandoff}/*`, actorMiddleware(ctx)).use(workstreamHandoff, actorMiddleware(ctx)).route("/", workstreamHandoffRoutes(ctx)),
  );
  app.route("/api/swarm-waitlist", new Hono().use("*", actorMiddleware(ctx)).route("/", swarmWaitlistRoutes(ctx)));
  // Waits on GitHub, so it too sits outside the tenant transaction.
  app.route("/api/feedback", new Hono().use("*", actorMiddleware(ctx)).route("/", feedbackRoutes(ctx)));

  const api = new Hono()
    .use("*", actorMiddleware(ctx))
    .use("*", warmSwarmAccess(ctx))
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
    .route("/slack", slackRoutes(ctx))
    .route("/mcp", mcpRoutes(ctx))
    .route("/mcp-connections", mcpConnectionRoutes(ctx))
    .route("/mcp-oauth", mcpOAuthConsentRoutes(ctx))
    .route("/team", teamRoutes(ctx))
    .route("/account", accountRoutes(ctx))
    .route("/contact", contactRoutes(ctx))
    .route("/settings", settingsRoutes(ctx));

  app.route("/api", api);

  /**
   * The console is served from the API's origin, so cookies and OAuth
   * callbacks need no CORS. Unset in local development.
   */
  if (shell) {
    const webDir = ctx.env.BENTO_WEB_DIR!;
    // no-cache: the shell names hashed chunks. The build id is the ETag.
    const serveShell = (c: Context, next: Next) => {
      const page = shell.load();
      if (!page) return next();
      c.header("cache-control", "no-cache");
      if (page.build) {
        const etag = `"${page.build}"`;
        if (c.req.header("if-none-match") === etag) return c.body(null, 304);
        c.header("etag", etag);
      }
      return c.html(page.html);
    };
    app.get("/", serveShell);
    app.get("/index.html", serveShell);
    // Hashed filenames, so assets can be cached indefinitely.
    app.use("/assets/*", cachedStatic(webDir, "public, max-age=31536000, immutable"));
    /**
     * Unhashed files at the build root (favicons). A miss calls next(). Short
     * cache, because the names carry no hash.
     */
    app.use("*", cachedStatic(webDir, "public, max-age=3600"));
    // Every other non-API path is a client route and gets the shell.
    app.get("*", (c, next) => {
      if (c.req.path.startsWith("/api/")) return next();
      if (c.req.path.startsWith("/.well-known/")) return next();
      if (c.req.path === "/mcp" || c.req.path === "/mcp/") return next();
      if (c.req.path.startsWith("/mcp-oauth/")) return next();
      // A missing file is a 404, not the shell served as a 200.
      if (FILE_PATH.test(c.req.path)) return c.text("not found", 404);
      return serveShell(c, next);
    });
  }

  return app;
}

export type AppType = ReturnType<typeof createApp>;

/** A path whose last segment has an extension. Client routes never do. */
const FILE_PATH = /\.[A-Za-z0-9]+$/;

/**
 * The better-auth routes that change an organization's headcount, or null.
 * Invitations count: per-seat billing counts open invitations too.
 */
function membershipAction(pathname: string): string | null {
  const prefix = "/api/auth/organization/";
  if (!pathname.startsWith(prefix)) return null;
  const action = pathname.slice(prefix.length);
  return MEMBERSHIP_ACTIONS.has(action) ? action : null;
}

const MEMBERSHIP_ACTIONS = new Set([
  "invite-member",
  "accept-invitation",
  "reject-invitation",
  "cancel-invitation",
  "remove-member",
  "leave",
]);
