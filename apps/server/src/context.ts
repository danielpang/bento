import type { CloneJobs } from "./clone-repository.js";
import type { RemoteAccessVerifier } from "./remote-access.js";
import type { Db } from "@bento/db";
import { user } from "@bento/db";
import { GitHubApp } from "@bento/github";
import {
  DockerDriver,
  LocalProcessDriver,
  ModalDriver,
  SpriteDriver,
  WorktreeManager,
  type SandboxDriver,
  type SpriteLookupRetry,
} from "@bento/sandbox";
import type PgBoss from "pg-boss";
import type pg from "pg";
import type { Analytics } from "./analytics.js";
import type { ArtifactStore } from "./artifact-store.js";
import type { Auth } from "./auth.js";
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

/** The reason is a full sentence shown to the person as is. */
export interface EntitlementRefusal {
  reason: string;
}

/**
 * Plan limits from BENTO_CLOUD_MODULE. Absent, every check passes. Null means
 * allowed.
 */
export interface Entitlements {
  canAddMember(organizationId: string): Promise<EntitlementRefusal | null>;
  /** Asked before a card goes live (leaves the backlog or reopens). */
  canActivateFeature(organizationId: string): Promise<EntitlementRefusal | null>;
  /** Asked inside startRunIfIdle, before any run is inserted. */
  canStartRun?(organizationId: string, featureId?: string): Promise<EntitlementRefusal | null>;
  /** Asked before a swarm is created or started. Absent means allowed. */
  canUseSwarms?(organizationId: string): Promise<EntitlementRefusal | null>;
  /**
   * Called exactly once for a billable run that ended. Never awaited on the
   * caller's path and never allowed to fail it.
   */
  onRunFinished?(runId: string): Promise<void>;
  /**
   * Told after a member joined or left, or an invitation was created,
   * cancelled or rejected. Never awaited on the caller's path.
   */
  onMembershipChanged?(organizationId: string): Promise<void>;
}

export interface AppContext {
  env: Env;
  db: Db;
  pool: pg.Pool;
  boss: PgBoss;
  bus: EventBus;
  /** Every sandbox driver this process built. */
  drivers: SandboxDrivers;
  /** Free space on the disk local sandboxes write to. Local mode only. */
  diskSpace?: DiskSpaceMonitor;
  worktrees: WorktreeManager;
  /** Server-owned GitHub App; an installation is selected per organization. */
  githubApp?: GitHubApp;
  /** Absent in local mode, which runs without sign in. */
  auth?: Auth;
  /** Plan limits; absent on open source installs, where nothing is limited. */
  entitlements?: Entitlements;
  /** PostHog, when a key is configured; absent means nothing is sent. */
  analytics?: Analytics;
  secretBox: SecretBox;
  /**
   * Binary artifact bytes. Null in multi mode with no bucket. Access control
   * lives on the run_artifacts rows, never here.
   */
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
  /** Fallback user for local mode. See middleware/actor.ts. */
  userId: string;
  /**
   * True once shutdown began: run loops must not write to transcripts the
   * successor owns.
   */
  draining: boolean;
  /** See RunOwnership. Absent until the first run is claimed or adopted. */
  ownership?: RunOwnership;
  /** Set when remote access is on: every API request must carry its token. */
  remoteAccess?: RemoteAccessVerifier;
  /** The release or revision this server was started as, when its caller knows it. */
  version?: string;
  /** Clones in flight or recently finished. Local mode only; made on first use. */
  clones?: CloneJobs;
}

/**
 * One event per command that looked a sprite up more than once. `retries` is
 * how many lookups failed.
 */
export const SPRITE_LOOKUP_RETRIED_EVENT = "sprite lookup retried";

export function reportSpriteLookupRetry(analytics: Analytics | null | undefined, info: SpriteLookupRetry): void {
  try {
    analytics?.capture({
      event: SPRITE_LOOKUP_RETRIED_EVENT,
      properties: {
        sprite: info.name,
        retries: info.retries,
        outcome: info.outcome,
        reason: info.reason,
      },
    });
  } catch (err) {
    console.warn(`could not record a sprite lookup retry for ${info.name}:`, err);
  }
}

/**
 * `get` returns a driver only when this server built one. `selectable` is the
 * remote providers beside the default, reported on /api/health only.
 */
export interface SandboxDrivers {
  readonly default: SandboxDriver;
  get(provider: string): SandboxDriver | undefined;
  selectable(): readonly string[];
}

export function createDrivers(
  env: Env,
  hooks?: { onSpriteLookupRetry?: (info: SpriteLookupRetry) => void },
): SandboxDrivers {
  // Built whenever the credentials are set, so existing rows can be reaped.
  const sprite = env.SPRITES_TOKEN
    ? new SpriteDriver({
        token: env.SPRITES_TOKEN,
        ...(env.SPRITES_REGION ? { region: env.SPRITES_REGION } : {}),
        ...(hooks?.onSpriteLookupRetry ? { onLookupRetry: hooks.onSpriteLookupRetry } : {}),
      })
    : undefined;
  const modal =
    env.MODAL_TOKEN_ID && env.MODAL_TOKEN_SECRET
      ? new ModalDriver({
          tokenId: env.MODAL_TOKEN_ID,
          tokenSecret: env.MODAL_TOKEN_SECRET,
          ...(env.MODAL_ENVIRONMENT ? { environment: env.MODAL_ENVIRONMENT } : {}),
          cpu: env.MODAL_SANDBOX_CPU,
          memoryMiB: env.MODAL_SANDBOX_MEMORY_MIB,
        })
      : undefined;

  let fallback: SandboxDriver;
  switch (env.BENTO_SANDBOX_DRIVER) {
    case "sprite": {
      if (!sprite) throw new Error("BENTO_SANDBOX_DRIVER=sprite needs SPRITES_TOKEN");
      fallback = sprite;
      break;
    }
    case "local-process":
      fallback = new LocalProcessDriver();
      break;
    default:
      fallback = new DockerDriver(undefined, env.BENTO_SANDBOX_RESTRICTED_NETWORK);
  }

  const registered = new Map<string, SandboxDriver>();
  registered.set(fallback.provider, fallback);
  if (sprite) registered.set(sprite.provider, sprite);
  if (modal) registered.set(modal.provider, modal);

  const selectable: string[] = [];
  if (sprite) selectable.push("sprite");
  if (modal) selectable.push("modal");

  return {
    default: fallback,
    get: (provider) => registered.get(provider),
    selectable: () => selectable,
  };
}

/** One client serves both roles. */
export function createGitHubApp(env: Env): GitHubApp | undefined {
  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) return undefined;
  return new GitHubApp({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_PRIVATE_KEY,
  });
}

/** Local mode runs without sign-in; every resource belongs to this user. */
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
