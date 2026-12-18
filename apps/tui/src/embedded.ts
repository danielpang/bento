import { ensureLocalPostgres, startServer, type RunningServer } from "@bento/server";
import type { CliOptions } from "./cli-options.js";
import { cliVersion } from "./version.js";

export interface EmbeddedHandle {
  url: string;
  port: number;
  sandbox: string;
  stop(): Promise<void>;
}

/** Runs the whole stack inside the TUI process, bound to a loopback port. */
export async function startEmbedded(
  options: CliOptions,
  onProgress: (message: string) => void,
): Promise<EmbeddedHandle> {
  let databaseUrl = options.db;
  if (!databaseUrl) {
    onProgress("Starting the local database...");
    const postgres = await ensureLocalPostgres();
    databaseUrl = postgres.databaseUrl;
    onProgress(postgres.started ? "Database started." : "Database already running.");
  }

  onProgress("Applying migrations...");
  let server: RunningServer;
  try {
    server = await startServer({
      migrate: true,
      quiet: true,
      version: cliVersion(),
      ...(options.shareAgentAuth !== undefined ? { initialShareAgentAuth: options.shareAgentAuth } : {}),
      env: {
        BENTO_MODE: "local",
        DATABASE_URL: databaseUrl,
        BENTO_SANDBOX_DRIVER: options.sandbox,
        BENTO_DATA_DIR: options.dataDir,
        PORT: String(options.port),
        ...(options.remote ? { BENTO_REMOTE_ACCESS: "true" } : {}),
        ...(options.host ? { BENTO_HOST: options.host } : {}),
      },
    });
  } catch (err) {
    throw new Error(`could not start the local server: ${(err as Error).message}`);
  }

  onProgress("Ready.");
  return {
    url: server.url,
    port: server.port,
    sandbox: server.sandboxDriver,
    stop: () => server.stop(),
  };
}
