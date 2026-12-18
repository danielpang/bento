import { getRequestListener, serve } from "@hono/node-server";
import type { Server } from "node:http";
import { createDb, createPool, pgBossDatabase, poolMaxForRuns, runMigrations, runEvents } from "@bento/db";
import { createAnalytics } from "./analytics.js";
import { startLogExport } from "./log-export.js";
import { attachPgBus } from "./pg-bus.js";
import { WorktreeManager } from "@bento/sandbox";
import PgBoss from "pg-boss";
import { createApp } from "./app.js";
import { createArtifactStore } from "./artifact-store.js";
import { createAuth, type AuthHooks } from "./auth.js";
import { reportAuthEvent } from "./auth-events.js";
import { createMailer, noticeMessage, type NoticeEmailInput } from "./mail.js";
import { SecretBox } from "./secrets.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import { member, user } from "@bento/db";
import {
  createDrivers,
  createGitHubApp,
  ensureLocalUser,
  reportSpriteLookupRetry,
  type AppContext,
} from "./context.js";
import { EventBus, recordedRunEvent } from "./events.js";
import { loadEnv, posthogApiKey, remoteAccessEnabled, runSlots, type Env } from "./env.js";
import { hasRemoteToken, remoteAccessFile, remoteAccessVerifier, writeLocalKey } from "./remote-access.js";
import { registerJobs } from "./orchestrator/run-executor.js";
import { releaseOwnedRuns } from "./orchestrator/run-ownership.js";
import { refreshModelCatalog } from "./orchestrator/model-catalog.js";
import { QUEUE_POLL_SECONDS } from "./orchestrator/queue.js";
import { applyInitialAgentAuthSharing } from "./settings.js";
import { createCloudPool } from "./cloud-pool.js";
import { createDiskSpaceMonitor } from "./disk-space.js";

export interface StartOptions {
  env?: Partial<Record<keyof NodeJS.ProcessEnv, string>>;
  /** Apply pending migrations before serving. Embedded callers want this. */
  migrate?: boolean;
  /** Suppress the startup banner (the TUI draws its own chrome). */
  quiet?: boolean;
  /** Save an initial local login-sharing choice. Settings can change it after startup. */
  initialShareAgentAuth?: boolean;
  /** An embedded caller can reserve its HTTP port before booting the stack. */
  listener?: Server;
  /** Reported by GET /api/machine, so a client can compare it with its own. */
  version?: string;
}

/**
 * Delay before the sign up capture reads the row back, to let better-auth's
 * transaction settle.
 */
const SIGNUP_CONFIRM_DELAY_MS = 1000;

export interface RunningServer {
  url: string;
  port: number;
  mode: Env["BENTO_MODE"];
  sandboxDriver: Env["BENTO_SANDBOX_DRIVER"];
  stop(): Promise<void>;
}

/** Boots the full stack. Exported so the TUI can run it in one process. */
export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  const reservedAddress = options.listener?.address();
  if (options.listener && (!reservedAddress || typeof reservedAddress === "string")) {
    throw new Error("The embedded HTTP listener must already be listening on a TCP port.");
  }
  // Kept for the cloud module, whose variables this schema does not know.
  const rawEnv = { ...process.env, ...options.env } as NodeJS.ProcessEnv;
  const env = loadEnv(rawEnv);
  // Before anything starts: a server that would answer without its token must not come up.
  if (remoteAccessEnabled(env) && !hasRemoteToken(env.BENTO_DATA_DIR)) {
    throw new Error(
      `Remote access is on but ${remoteAccessFile(env.BENTO_DATA_DIR)} holds no token. Create one with: bento remote token`,
    );
  }
  await applyInitialAgentAuthSharing({ env }, options.initialShareAgentAuth);

  // Migrations hold a session advisory lock, which a transaction mode pooler
  // cannot carry, so the direct URL is used when set.
  if (options.migrate) await runMigrations(env.BENTO_DIRECT_DATABASE_URL ?? env.DATABASE_URL);

  // Before anything logs: the export wraps console.
  const logExport = startLogExport(env);
  const analytics = createAnalytics(env);

  /**
   * A throw below must undo the process-global installs above (wrapped
   * console, exception listeners): the embedded TUI survives a failed boot.
   */
  let cloudPool: ReturnType<typeof createPool> | undefined;
  try {
    const slots = runSlots(env);
    const poolMax = poolMaxForRuns(slots);
    const pool = createPool(env.DATABASE_URL, { max: poolMax });
    const db = createDb(pool);

    // pg-boss would otherwise `new pg.Pool(config)` from a bare connection
    // string, without createPool's protection against sockets Neon dropped.
    // pg-boss will not close this pool.
    const bossPool = createPool(env.DATABASE_URL, {
      // Polling does not need a connection per worker, only enough for a
      // burst of completions.
      max: Math.min(poolMax, Math.max(10, Math.ceil(slots / 2))),
    });
    const boss = new PgBoss({
      db: pgBossDatabase(bossPool),
      schema: "pgboss",
      // Idle workers poll slowly on purpose; see orchestrator/queue.ts.
      pollingIntervalSeconds: QUEUE_POLL_SECONDS,
    });
    boss.on("error", (err) => {
      console.error("pg-boss error:", err);
      analytics?.captureException(err, null, null, { source: "pg-boss" });
    });
    await boss.start();

    const userId = env.BENTO_MODE === "multi" ? "" : await ensureLocalUser(db);
    const mailer = createMailer(env);
    /** A holder: auth is built before the cloud module that fills it. */
    const authHooks: AuthHooks = {};
    if (analytics) {
      const posthog = analytics;
      authHooks.onUserSignedUp = (u) => {
        /**
         * The hook runs inside the sign up's transaction, which may roll
         * back. The capture writes PII, so read the row back first.
         */
        setTimeout(() => {
          void db
            .select({ id: user.id })
            .from(user)
            .where(eq(user.id, u.id))
            .limit(1)
            .then(([row]) => {
              if (!row) return;
              posthog.capture({
                event: "user signed up",
                userId: u.id,
                properties: { $set: { email: u.email, name: u.name } },
              });
              // Counted on a row that exists: the after hook cannot tell a
              // hosted duplicate from a real sign up.
              reportAuthEvent(posthog, {
                flow: "sign up",
                outcome: "succeeded",
                userId: u.id,
                properties: { method: u.method, route: u.route },
              });
            })
            .catch((err: unknown) => {
              console.warn("could not record the sign up:", err);
              posthog.captureException(err, u.id, null, { source: "signup_capture" });
            });
        }, SIGNUP_CONFIRM_DELAY_MS).unref();
      };
      authHooks.onAuthEvent = (event) => reportAuthEvent(posthog, event);
    }
    const auth = createAuth(env, db, mailer, authHooks);

    if (env.BENTO_MODE === "multi" && !env.BENTO_SECRET_KEY) {
      throw new Error("BENTO_SECRET_KEY is required in multi mode. Generate one with: openssl rand -hex 32");
    }
    // Local mode has one trusted user, so a key derived from the install is
    // enough. Hashed rather than concatenated: a short data directory would
    // produce a key below the minimum length.
    const secretBox = new SecretBox(
      env.BENTO_SECRET_KEY ?? createHash("sha256").update(`bento-local:${env.BENTO_DATA_DIR}`).digest("hex"),
    );

    const artifacts = createArtifactStore(env);
    if (env.BENTO_MODE === "multi" && !artifacts) {
      console.warn(
        "No artifact bucket is configured, so agents' binary artifacts (screenshots, HTML previews) are not kept. Run `fly storage create`, or set BENTO_ARTIFACTS_BUCKET, _ENDPOINT, _ACCESS_KEY_ID, and _SECRET_ACCESS_KEY.",
      );
    }
    // Warn a hosted deployment that analytics is off. Local installs and the
    // TUI stay quiet and never send.
    if (env.BENTO_MODE === "multi" && !posthogApiKey(env) && !options.quiet) {
      console.warn(
        "POSTHOG_API_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This warning stops appearing once POSTHOG_API_KEY is configured.",
      );
    }

    const ctx: AppContext = {
      env,
      db,
      pool,
      boss,
      bus: new EventBus(),
      drivers: createDrivers(env, {
        onSpriteLookupRetry: (info) => reportSpriteLookupRetry(analytics, info),
      }),
      worktrees: new WorktreeManager(env.BENTO_DATA_DIR),
      secretBox,
      artifacts,
      running: new Map(),
      liveInputs: new Map(),
      userId,
      draining: false,
      ...(remoteAccessEnabled(env)
        ? { remoteAccess: remoteAccessVerifier(env.BENTO_DATA_DIR, writeLocalKey(env.BENTO_DATA_DIR)) }
        : {}),
      ...(options.version ? { version: options.version } : {}),
    };
    if (env.BENTO_MODE === "local" && ctx.drivers.default.provider !== "sprite") {
      ctx.diskSpace = createDiskSpaceMonitor({
        hostPath: env.BENTO_DATA_DIR,
        thresholdBytes: env.BENTO_LOW_DISK_WARNING_GB * 1024 ** 3,
        driver: ctx.drivers.default,
      });
    }
    const githubApp = createGitHubApp(env);
    if (githubApp) ctx.githubApp = githubApp;
    if (auth) ctx.auth = auth;
    if (analytics) ctx.analytics = analytics;

    await registerJobs(ctx);
    // Covers a deploy that would otherwise wait for the daily job.
    void refreshModelCatalog(ctx).then((result) => {
      if (!result.ok) console.warn(`model catalog refresh skipped: ${result.reason}`);
    }).catch((err: unknown) => {
      console.warn("model catalog refresh failed:", err);
      analytics?.captureException(err, null, null, { source: "model_catalog" });
    });

    /**
     * Replicates bus events across processes. The load callback runs as the
     * server: access was checked when the stream subscribed.
     */
    const pgBus = await attachPgBus({
      bus: ctx.bus,
      pool,
      // LISTEN is session state, so the dedicated connection takes the direct
      // URL when DATABASE_URL is a pooler's.
      connectionString: env.BENTO_DIRECT_DATABASE_URL ?? env.DATABASE_URL,
      loadRunEvent: async (runId, seq) => {
        const [row] = await db
          .select({ payload: runEvents.payload, ts: runEvents.ts })
          .from(runEvents)
          .where(and(eq(runEvents.runId, runId), eq(runEvents.seq, seq)))
          .limit(1);
        return row ? recordedRunEvent(row) : null;
      },
    });

    /** The optional deployment extension, which owns plans and billing. */
    let cloudRoutes: import("hono").Hono | undefined;
    // Multi mode only: a local or single user install must never grow plans,
    // limits, or billing routes, even with the variable set.
    if (env.BENTO_CLOUD_MODULE && env.BENTO_MODE !== "multi") {
      console.warn("BENTO_CLOUD_MODULE is set but this is not multi mode; ignoring it.");
    }
    if (env.BENTO_CLOUD_MODULE && env.BENTO_MODE === "multi") {
      const name = env.BENTO_CLOUD_MODULE;
      const specifier =
        name.startsWith(".") || name.startsWith("/") ? pathToFileURL(path.resolve(name)).href : name;
      const mod = (await import(specifier)) as {
        registerCloud?: (host: {
          db: typeof db;
          mailer: typeof mailer;
          notify(message: Omit<NoticeEmailInput, "appUrl">): Promise<void>;
          appUrl: string;
          rawEnv: Record<string, string | undefined>;
          identify(headers: Headers): Promise<{ userId: string; organizationId: string; role: string } | null>;
        }) => Promise<{
          routes?: import("hono").Hono;
          entitlements?: AppContext["entitlements"];
          onOrganizationDeleted?: (organizationId: string) => Promise<void>;
        }>;
      };
      if (typeof mod.registerCloud !== "function") {
        throw new Error(`BENTO_CLOUD_MODULE ${name} does not export registerCloud`);
      }
      /*
       * Not the app pool: a second checkout inside a tenant transaction
       * deadlocks it. See createCloudPool.
       */
      cloudPool = createCloudPool(env.DATABASE_URL);
      const registered = await mod.registerCloud({
        db: createDb(cloudPool),
        mailer,
        /** Wraps the module's copy in Bento's email layout. */
        notify: (message) =>
          mailer.send(noticeMessage({ ...message, appUrl: env.BETTER_AUTH_URL.replace(/\/$/, "") })),
        appUrl: env.BETTER_AUTH_URL,
        rawEnv,
        // The module gets an answer, not access to the auth internals.
        identify: async (headers) => {
          if (!auth) return null;
          const session = await auth.api.getSession({ headers });
          const organizationId = session?.session.activeOrganizationId ?? null;
          if (!session || !organizationId) return null;
          const [row] = await db
            .select({ role: member.role })
            .from(member)
            .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
            .limit(1);
          return row ? { userId: session.user.id, organizationId, role: row.role } : null;
        },
      });
      if (registered.entitlements) ctx.entitlements = registered.entitlements;
      if (registered.routes) cloudRoutes = registered.routes;
      if (registered.onOrganizationDeleted) authHooks.onOrganizationDeleted = registered.onOrganizationDeleted;
      console.log(`cloud module loaded from ${name}`);
    }

    const app = createApp(ctx, { ...(cloudRoutes ? { cloudRoutes } : {}) });
    /** Local mode binds loopback. BENTO_HOST overrides it for a container. */
    const hostname = env.BENTO_HOST ?? (env.BENTO_MODE === "local" ? "127.0.0.1" : "0.0.0.0");

    const server = options.listener && reservedAddress && typeof reservedAddress !== "string"
      ? { port: reservedAddress.port, handle: options.listener.on("request", getRequestListener(app.fetch, { hostname })) }
      : await new Promise<{ port: number; handle: ReturnType<typeof serve> }>((resolve, reject) => {
        const handle = serve(
          { fetch: app.fetch, port: env.PORT, hostname },
          (info) => resolve({ port: info.port, handle }),
        );
        handle.once("error", reject);
      });

    // An agent on this machine reaches the server (thread commands, the model
    // proxy) at this address, and the default names a port nobody chose.
    if (env.BENTO_MODE === "local" && !rawEnv.BETTER_AUTH_URL) {
      env.BETTER_AUTH_URL = `http://127.0.0.1:${server.port}`;
    }

    if (!options.quiet) {
      console.log(
        `bento server listening on http://${hostname}:${server.port} (${env.BENTO_MODE} mode, ${env.BENTO_ROLE} role, ${env.BENTO_SANDBOX_DRIVER} sandboxes, ${slots} run workers)`,
      );
      if (env.BENTO_MODE === "multi") console.log(`invitation mail: ${mailer.description}`);
      if (logExport) {
        const via = logExport.destination === "posthog" ? "PostHog" : "OTLP";
        console.log(`log export: ${via}, ${withoutUserinfo(logExport.url)}`);
      }
    }

    return {
      url: `http://127.0.0.1:${server.port}`,
      port: server.port,
      mode: env.BENTO_MODE,
      sandboxDriver: env.BENTO_SANDBOX_DRIVER,
      async stop() {
        /**
         * First: from here run loops write nothing, so the successor is the
         * only writer.
         */
        ctx.draining = true;
        /**
         * Release owned runs so a live server adopts them now. Must land
         * inside Fly's kill timeout, ahead of the closes below.
         */
        await releaseOwnedRuns(ctx).catch((err: unknown) => {
          console.warn("could not release this server's runs on shutdown:", err);
        });
        await new Promise<void>((resolve) => {
          /**
           * Stop accepting, then sever what is open: an SSE stream never
           * ends, so a drain would wait forever.
           */
          server.handle.close(() => resolve());
          (server.handle as { closeAllConnections?: () => void }).closeAllConnections?.();
        });
        await boss.stop({ close: true, timeout: 2000 }).catch(() => {});
        await pgBus.stop().catch(() => {});
        // Flush before the pool closes: capture is fire and forget.
        await analytics?.shutdown().catch(() => {});
        await logExport?.stop().catch(() => {});
        await bossPool.end().catch(() => {});
        await cloudPool?.end().catch(() => {});
        await pool.end().catch(() => {});
      },
    };
  } catch (err) {
    analytics?.captureException(err, null, null, { source: "boot" });
    await analytics?.shutdown().catch(() => {});
    await logExport?.stop().catch(() => {});
    await cloudPool?.end().catch(() => {});
    throw err;
  }
}

/** Strips basic auth from the endpoint URL before it is logged. */
function withoutUserinfo(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}
