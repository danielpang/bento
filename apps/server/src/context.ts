import path from "node:path";
import type { Db } from "@bento/db";
import { user } from "@bento/db";
import { DockerDriver, LocalProcessDriver, SandboxedProcessDriver, WorktreeManager, type SandboxDriver } from "@bento/sandbox";
import type PgBoss from "pg-boss";
import type pg from "pg";
import type { Analytics } from "./analytics.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { GitHubClient, GitHubPublisher } from "@bento/github";
import type { SecretBox } from "./secrets.js";
import { EventBus } from "./events.js";
import type { Env } from "./env.js";
import type { DiskSpaceMonitor } from "./disk-space.js";

export const LOCAL_USER_ID = "local-user";

/**
 * "sent" stopped the turn (or will once it announces itself), "stopped" ended
 * the run because the turn could not be named, "waiting" found no turn,
 * "closed" found no session.
 */
export type InterruptOutcome = "sent" | "stopped" | "waiting" | "closed";

export interface LiveInput {
  /** How the tool treats a mid-task message; shown to the user. */
  delivery: "steer" | "queue";
  /** False when the session just closed; callers fall back to queueing. */
  deliver(text: string): Promise<boolean>;
  /**
   * Stops the turn and keeps the session open. Absent where a run cannot be
   * interrupted.
   */
  interrupt?(): InterruptOutcome;
  /**
   * Whether the process is held open between turns. The swarm coordinator
   * delivers a folded wake only then.
   */
  waiting?(): boolean;
  /** Ends the conversation once nothing is waiting to be read: stdin closes. */
  close?(): void;
  /**
   * Claims what is parked for this run in the database and writes it into the
   * session. Resolves true when something was written.
   */
  pump?(): Promise<boolean>;
}

/** This process's claim on the runs it drives. See orchestrator/run-ownership.ts. */
export interface RunOwnership {
  /** Minted at boot. Not a machine id: those come back; this never does. */
  instanceId: string;
  owned: Set<string>;
  /** Runs lost to another server. Their loops keep consuming and write nothing. */
  disowned: Set<string>;
  onDisown: Map<string, () => void>;
  heartbeat?: ReturnType<typeof setInterval>;
}

export interface AppContext {
  env: Env;
  db: Db;
  pool: pg.Pool;
  boss: PgBoss;
  bus: EventBus;
  /** Every sandbox driver this process built. */
  drivers: SandboxDrivers;
  /** Free space on the disk sandboxes write to. */
  diskSpace?: DiskSpaceMonitor;
  worktrees: WorktreeManager;
  /** Absent unless an embedding caller supplies one. */
  analytics?: Analytics;
  secretBox: SecretBox;
  /** A connection handed in instead of the saved token's. Tests set it. */
  github?: GitHubClient & GitHubPublisher;
  /** Binary artifact bytes. Access control lives on the run_artifacts rows, never here. */
  artifacts: ArtifactStore | null;
  /**
   * Live agent executions on this server, by run id, for cancel. Runner runs
   * are cancelled by marking the row.
   */
  running: Map<string, AbortController>;
  /** pg-boss ids of this process's `run.execute` workers. enqueueRun wakes them. */
  runWorkers?: string[];
  /** Live agent sessions by run id, only while the process is alive. */
  liveInputs: Map<string, LiveInput>;
  /** The one user. See middleware/actor.ts. */
  userId: string;
  /**
   * True once shutdown began: run loops must not write to transcripts the
   * successor owns.
   */
  draining: boolean;
  /** See RunOwnership. Absent until the first run is claimed or adopted. */
  ownership?: RunOwnership;
}

export interface SandboxDrivers {
  readonly default: SandboxDriver;
  get(provider: string): SandboxDriver | undefined;
}

function listOf(value: string, separator: string): string[] {
  return value.split(separator).map((entry) => entry.trim()).filter(Boolean);
}

export function createDrivers(env: Env): SandboxDrivers {
  const driver: SandboxDriver =
    env.BENTO_SANDBOX_DRIVER === "local-process"
      ? new LocalProcessDriver()
      : env.BENTO_SANDBOX_DRIVER === "sandbox-runtime"
        ? new SandboxedProcessDriver({
            dataDir: env.BENTO_DATA_DIR,
            ...(env.BENTO_SANDBOX_ALLOWED_DOMAINS === undefined ? {} : { allowedDomains: listOf(env.BENTO_SANDBOX_ALLOWED_DOMAINS, ",") }),
            extraWritePaths: listOf(env.BENTO_SANDBOX_WRITE_PATHS ?? "", path.delimiter),
          })
        : new DockerDriver(undefined, env.BENTO_SANDBOX_RESTRICTED_NETWORK);
  return {
    default: driver,
    get: (provider) => (provider === driver.provider ? driver : undefined),
  };
}

/** There is no sign in; every resource belongs to this user. */
export async function ensureLocalUser(db: Db): Promise<string> {
  await db
    .insert(user)
    .values({
      id: LOCAL_USER_ID,
      name: "Local User",
      email: "local@bento.dev",
      emailVerified: true,
    })
    .onConflictDoNothing();
  return LOCAL_USER_ID;
}
