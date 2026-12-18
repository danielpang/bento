import { existsSync } from "node:fs";
import path from "node:path";
import { createDockerClient } from "@bento/sandbox";
import { ensureEmbeddedPostgres, ensureLocalPostgres, startServer, type RunningServer } from "@bento/server";
import type { CliOptions } from "./cli-options.js";
import { cliVersion } from "./version.js";

export interface EmbeddedHandle {
  url: string;
  port: number;
  sandbox: string;
  stop(): Promise<void>;
}

export const NO_DOCKER_AGENTS_NOTE =
  "Docker is not running here, so agents run as ordinary processes on this machine, with no sandbox around them. " +
  "Pass --sandbox docker to require Docker.";

/** Where `serve` keeps its data and runs its agents, given whether Docker answers. */
export function servePlan(
  options: Pick<CliOptions, "db" | "sandbox" | "sandboxChosen" | "dataDir">,
  dockerUp: boolean,
  ownDatabaseExists: boolean,
): { database: "given" | "docker" | "own"; sandbox: CliOptions["sandbox"] } {
  return {
    // A database this command once made stays the database, or installing
    // Docker later would start an empty one beside it.
    database: options.db ? "given" : ownDatabaseExists || !dockerUp ? "own" : "docker",
    sandbox: options.sandboxChosen === false && !dockerUp ? "local-process" : options.sandbox,
  };
}

async function dockerAnswers(): Promise<boolean> {
  try {
    await createDockerClient().ping();
    return true;
  } catch {
    return false;
  }
}

/** Runs the whole stack inside the TUI process, bound to a loopback port. */
export async function startEmbedded(
  options: CliOptions,
  onProgress: (message: string) => void,
): Promise<EmbeddedHandle> {
  let databaseUrl = options.db;
  let sandbox = options.sandbox;
  let stopDatabase: (() => Promise<void>) | undefined;

  if (options.command === "serve") {
    const ownDatabaseExists = existsSync(path.join(options.dataDir, "postgres", "PG_VERSION"));
    const needsDocker = !options.db && !ownDatabaseExists;
    const dockerUp = needsDocker || options.sandboxChosen === false ? await dockerAnswers() : true;
    const plan = servePlan(options, dockerUp, ownDatabaseExists);
    if (plan.sandbox !== options.sandbox) onProgress(NO_DOCKER_AGENTS_NOTE);
    sandbox = plan.sandbox;
    if (plan.database === "own") {
      onProgress("Starting the local database...");
      const postgres = await ensureEmbeddedPostgres(options.dataDir);
      databaseUrl = postgres.databaseUrl;
      stopDatabase = postgres.stop;
      onProgress("Database started.");
    }
  }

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
        BENTO_SANDBOX_DRIVER: sandbox,
        BENTO_DATA_DIR: options.dataDir,
        PORT: String(options.port),
        ...(options.remote ? { BENTO_REMOTE_ACCESS: "true" } : {}),
        ...(options.host ? { BENTO_HOST: options.host } : {}),
      },
    });
  } catch (err) {
    await stopDatabase?.().catch(() => {});
    throw new Error(`could not start the local server: ${(err as Error).message}`);
  }

  onProgress("Ready.");
  return {
    url: server.url,
    port: server.port,
    sandbox: server.sandboxDriver,
    // The server first: it writes to the database while it closes.
    stop: async () => {
      await server.stop();
      await stopDatabase?.();
    },
  };
}
