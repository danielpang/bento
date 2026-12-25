import { getRequestListener, serve } from "@hono/node-server";
import type { Server } from "node:http";
import { createDb, createPool, pgBossDatabase, poolMaxForRuns, runMigrations, runEvents } from "@bento/db";
import { startLogExport } from "./log-export.js";
import { attachPgBus } from "./pg-bus.js";
import { WorktreeManager } from "@bento/sandbox";
import PgBoss from "pg-boss";
import { createApp } from "./app.js";
import { createArtifactStore } from "./artifact-store.js";
import { SecretBox } from "./secrets.js";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDrivers,
  ensureLocalUser,
  type AppContext,
} from "./context.js";
import { EventBus, recordedRunEvent } from "./events.js";
import { loadEnv, runSlots, type Env } from "./env.js";
import { prepareLocalTools } from "./free-models.js";
import { registerJobs } from "./orchestrator/run-executor.js";
import { releaseOwnedRuns } from "./orchestrator/run-ownership.js";
import { refreshModelCatalog } from "./orchestrator/model-catalog.js";
import { QUEUE_POLL_SECONDS } from "./orchestrator/queue.js";
import { applyInitialAgentAuthSharing } from "./settings.js";
import { createDiskSpaceMonitor } from "./disk-space.js";

export interface StartOptions {
  env?: Partial<Record<keyof NodeJS.ProcessEnv, string>>;
  /** Apply pending migrations before serving. Embedded callers want this. */
  migrate?: boolean;
  /** Suppress the startup banner (an embedding caller prints its own). */
  quiet?: boolean;
  /** Save an initial local login-sharing choice. Settings can change it after startup. */
  initialShareAgentAuth?: boolean;
  /** An embedded caller can reserve its HTTP port before booting the stack. */
  listener?: Server;
}

export interface RunningServer {
  url: string;
  port: number;
  mode: Env["BENTO_MODE"];
  sandboxDriver: Env["BENTO_SANDBOX_DRIVER"];
  stop(): Promise<void>;
}

/** Boots the full stack. Exported so the CLI and the desktop sidecar can run it in one process. */
export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  const reservedAddress = options.listener?.address();
  if (options.listener && (!reservedAddress || typeof reservedAddress === "string")) {
    throw new Error("The embedded HTTP listener must already be listening on a TCP port.");
  }
  const env = loadEnv({ ...process.env, ...options.env } as NodeJS.ProcessEnv);
  prepareLocalTools({ env });
  await applyInitialAgentAuthSharing({ env }, options.initialShareAgentAuth);

  // Migrations hold a session advisory lock, which a transaction mode pooler
  // cannot carry, so the direct URL is used when set.
  if (options.migrate) await runMigrations(env.BENTO_DIRECT_DATABASE_URL ?? env.DATABASE_URL);

  // Before anything logs: the export wraps console.
  const logExport = startLogExport(env);

  /**
   * A throw below must undo the process-global installs above (wrapped
   * console, exception listeners): an embedding process survives a failed boot.
   */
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
    });
    await boss.start();

    const userId = await ensureLocalUser(db);
    // One trusted user, so a key derived from the install is
    // enough. Hashed rather than concatenated: a short data directory would
    // produce a key below the minimum length.
    const secretBox = new SecretBox(
      env.BENTO_SECRET_KEY ?? createHash("sha256").update(`bento-local:${env.BENTO_DATA_DIR}`).digest("hex"),
    );

    const artifacts = createArtifactStore(env);
    const ctx: AppContext = {
      env,
      db,
      pool,
      boss,
      bus: new EventBus(),
      drivers: createDrivers(env),
      worktrees: new WorktreeManager(env.BENTO_DATA_DIR),
      secretBox,
      artifacts,
      running: new Map(),
      liveInputs: new Map(),
      userId,
      draining: false,
    };
    // A sandbox that cannot start here fails the boot, not every run after it.
    await (ctx.drivers.default as { prepare?: () => Promise<void> }).prepare?.();
    ctx.diskSpace = createDiskSpaceMonitor({
      hostPath: env.BENTO_DATA_DIR,
      thresholdBytes: env.BENTO_LOW_DISK_WARNING_GB * 1024 ** 3,
      driver: ctx.drivers.default,
    });

    await registerJobs(ctx);
    // Covers a deploy that would otherwise wait for the daily job.
    void refreshModelCatalog(ctx).then((result) => {
      if (!result.ok) console.warn(`model catalog refresh skipped: ${result.reason}`);
    }).catch((err: unknown) => {
      console.warn("model catalog refresh failed:", err);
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

    const app = createApp(ctx);
    /** Loopback unless BENTO_HOST says otherwise (a container, a remote machine). */
    const hostname = env.BENTO_HOST ?? "127.0.0.1";

    const server = options.listener && reservedAddress && typeof reservedAddress !== "string"
      ? { port: reservedAddress.port, handle: options.listener.on("request", getRequestListener(app.fetch, { hostname })) }
      : await new Promise<{ port: number; handle: ReturnType<typeof serve> }>((resolve, reject) => {
        const handle = serve(
          { fetch: app.fetch, port: env.PORT, hostname },
          (info) => resolve({ port: info.port, handle }),
        );
        handle.once("error", reject);
      });

    if (!options.quiet) {
      console.log(
        `bento server listening on http://${hostname}:${server.port} (${env.BENTO_SANDBOX_DRIVER} sandboxes, ${slots} run workers)`,
      );
      if (logExport) {
        console.log(`log export: OTLP, ${withoutUserinfo(logExport.url)}`);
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
         * Release owned runs so a live server adopts them now, ahead of the
         * closes below.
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
        await logExport?.stop().catch(() => {});
        await bossPool.end().catch(() => {});
        await pool.end().catch(() => {});
      },
    };
  } catch (err) {
    await logExport?.stop().catch(() => {});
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
