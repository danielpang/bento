import { SANDBOX_CAPACITY_MESSAGE } from "@bento/core";
import { allAttemptsAtCapacity, isCapacityAttempt } from "./sandbox-capacity.js";
import { usingSandboxDriver } from "./sandbox-usage.js";
import { sandboxOperation } from "./sandbox-operations.js";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { repositories, sandboxes } from "@bento/db";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ModalProvisionLeak,
  canHibernate,
  ProvisionFailure,
  findProvisionFailure,
  persistedSandboxProvider,
  provisionBlame,
  sandboxErrorKind,
  spriteName,
  type PreparedRepository,
  type ProvisionBlame,
  type ProvisionPhase,
  type SandboxDriver,
  type SandboxHandle,
} from "@bento/sandbox";
import type { AppContext } from "../context.js";
import type { AgentBinary } from "@bento/sandbox";
import { githubConnectionFor } from "../github.js";
import { duplicateRepositoryLocation } from "../repository-identity.js";
import { createRepositorySeed } from "./publish.js";
import {
  errorClassName,
  reportSandboxProvisioned,
  reportSandboxProvisionFailed,
  reportSandboxCapacity,
  reportToolchainInstallFailed,
  sandboxOrigin,
  type SandboxOrigin,
  type SandboxRun,
  type SandboxSelection,
} from "./sandbox-metrics.js";
import { isolationRefusal, type WorkerIsolation } from "./swarm/sandbox.js";

/**
 * Getting a machine with the project's repositories on one branch, for cards
 * and swarms alike. Credentials must not enter the sandbox, so private
 * repositories travel as seed bundles. What to do when this throws stays with
 * the caller.
 */

export interface ProvisionWorkspaceInput {
  projectId: string;
  organizationId: string | null;
  /**
   * Names the worktrees' host directory and the machine: a card's feature id
   * or a swarm's key.
   */
  workspaceKey: string;
  branch: string;
  repoRows: (typeof repositories.$inferSelect)[];
  /** Read-only mounts of the user's own agent logins, in local mode. */
  authMounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  restrictNetwork: boolean;
  /** The agent CLI this run spawns. Omitted means the whole set. */
  agentBinaries?: readonly AgentBinary[];
  /** The agent CLIs to bake into a machine image. Only Modal reads it. */
  imageAgentBinaries?: readonly AgentBinary[];
  /** Where the caller promised its agents work. Only a swarm sets it. */
  workerIsolation?: WorkerIsolation;
  /** Which rows this machine belongs to. */
  owner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null };
  /**
   * Repository urls whose work has landed (the card's pull request merged).
   * They restart from the base branch. A repository with unlanded commits
   * starts its new branch where the old one stood.
   */
  restartedRepoUrls?: string[];
  /**
   * The branch a new branch starts from, instead of the repository's default.
   * A swarm's worker sets the swarm's branch. An existing worktree is left
   * where it is.
   */
  startFromBranch?: string;
  /**
   * The commits that make `startFromBranch`, for a clone driver: a swarm's
   * branch was never pushed, so it travels as a bundle.
   */
  startFromBundles?: Map<string, { branch: string; data: Buffer }>;
  /** Hosts a restricted Modal sandbox may open. Other drivers ignore it. */
  allowedHosts?: string[];
  say: (text: string, options?: { step?: boolean }) => Promise<void>;
  driver: SandboxDriver;
  /**
   * Drivers to try in turn when `driver` cannot provision (only on "auto").
   * Only those with the same workspace shape are tried.
   */
  fallbackDrivers?: SandboxDriver[];
  selection?: SandboxSelection;
  startedBy?: string | null;
  /**
   * The run this machine is for, or null. Required, so a new caller cannot
   * leave it out.
   */
  run: SandboxRun | null;
}

export interface ProvisionedWorkspace {
  handle: SandboxHandle;
  prepared: PreparedRepository[];
  sandboxRow: typeof sandboxes.$inferSelect | undefined;
  /**
   * The driver that made the machine, which may be a fallback. The caller
   * must use this one from here on.
   */
  driver: SandboxDriver;
  origin: SandboxOrigin;
  timings: ProvisionTimings;
}

/**
 * The slices of one provision, as monotonic intervals. `prepareMs` is
 * everything before a provider was asked. Install and checkout can overlap on
 * a cold sprite.
 */
export interface ProvisionTimings {
  prepareMs: number;
  acquireMs?: number;
  installMs?: number;
  checkoutMs?: number;
  /** Whether an agent CLI installer ran. */
  toolsInstalled?: boolean;
}

function ownerWhere(owner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null }) {
  return "featureId" in owner
    ? eq(sandboxes.featureId, owner.featureId)
    : and(
        eq(sandboxes.swarmId, owner.swarmId),
        owner.swarmTaskId ? eq(sandboxes.swarmTaskId, owner.swarmTaskId) : isNull(sandboxes.swarmTaskId),
      );
}

export async function provisionWorkspace(
  ctx: AppContext,
  input: ProvisionWorkspaceInput,
): Promise<ProvisionedWorkspace> {
  const { repoRows, branch, workspaceKey, driver } = input;
  const preparing = performance.now();
  const timings: ProvisionTimings = { prepareMs: 0 };
  /**
   * Every driver that may make this machine. A fallback of another workspace
   * shape is left out.
   */
  const candidates = [
    driver,
    ...(input.fallbackDrivers ?? []).filter((d) => d.workspace === driver.workspace && d !== driver),
  ];

  const eventBase = {
    selection: input.selection ?? "default",
    projectId: input.projectId,
    organizationId: input.organizationId,
    userId: input.startedBy ?? null,
    owner: input.owner,
    run: input.run,
  };

  /*
   * A provision refused before any provider is asked is a `final` too, with
   * no attempts and the phase "preflight", named by the provider the run
   * would have asked first.
   */
  const firstAsked = (input.restrictNetwork ? candidates.find((d) => d.supportsRestrictedNetwork) : undefined) ?? driver;
  const refusedBeforeAsking = (err: unknown, blame?: "project" | "policy"): void =>
    reportSandboxProvisionFailed(ctx.analytics, {
      ...eventBase,
      kind: "final",
      provider: firstAsked.provider,
      phase: "preflight",
      blame,
      errorKind: sandboxErrorKind(err),
      errorName: errorClassName(err),
      attempts: 0,
    });
  /** Runs one preflight step, counting its refusal as a final and rethrowing it as a refusal. */
  const preflight = async <T>(step: () => T | Promise<T>, blame?: "project" | "policy"): Promise<T> => {
    try {
      return await step();
    } catch (err) {
      refusedBeforeAsking(err, blame);
      throw new ProvisionRefused(err);
    }
  };

  const publisher = await preflight(() => githubConnectionFor(ctx, input.organizationId));

  /** Two repositories on one checkout would fight over the same .git. */
  const duplicateRepos = duplicateRepositoryLocation(repoRows);
  if (duplicateRepos) {
    const refused = new Error(
      `Repositories ${duplicateRepos[0].name} and ${duplicateRepos[1].name} use the same checkout. ` +
        "Remove one under Settings, Repositories, then run again.",
    );
    refusedBeforeAsking(refused, "project");
    throw new ProvisionRefused(refused);
  }

  /** The promised shape, checked before anything is created. */
  const shape = isolationRefusal(input.workerIsolation ?? "sandbox", driver.workspace);
  if (shape) {
    const refused = new Error(shape);
    refusedBeforeAsking(refused, "policy");
    throw new ProvisionRefused(refused);
  }

  const restarted = new Set(input.restartedRepoUrls ?? []);
  const prepared: PreparedRepository[] =
    driver.workspace === "clone"
      ? repoRows.map((r) => ({ name: r.name, localPath: r.localPath, worktreePath: "" }))
      : await preflight(() => ctx.worktrees.ensureAll(
          repoRows.map((r) => ({
            name: r.name,
            localPath: r.localPath,
            defaultBranch: r.defaultBranch,
            ...(r.repoUrl && restarted.has(r.repoUrl)
              ? { startFromBranch: r.defaultBranch }
              : input.startFromBranch
                ? { startFromBranch: input.startFromBranch }
                : {}),
          })),
          workspaceKey,
          branch,
          { branchChanged: restarted.size > 0 },
        ));
  const stale = prepared.filter((r) => r.staleBase).map((r) => r.name);
  if (stale.length > 0) {
    await input.say(
      `Could not fetch the latest base branch for ${stale.join(", ")}, so this work starts from the copy on this computer, which may be behind.`,
    ).catch(() => {});
  }

  /**
   * A worktree's .git names the source repository's .git directory on the
   * host, where commits write. Mounted at that same path, writable.
   */
  const repoGitMounts = (candidate: SandboxDriver) =>
    candidate.provider === "docker"
      ? repoRows.map((r) => ({
          hostPath: `${r.localPath.replace(/\/$/, "")}/.git`,
          containerPath: `${r.localPath.replace(/\/$/, "")}/.git`,
          readOnly: false,
        }))
      : [];

  const seedBundles = new Map<string, Buffer>();
  // The base branch the seed actually carries, which differs from the stored
  // default when that name is gone from the remote. The sandbox must branch
  // off this name.
  const seedBaseBranches = new Map<string, string>();
  if (driver.workspace === "clone" && publisher) {
    for (const row of repoRows) {
      if (!row.repoUrl) continue;
      const repoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
      const repoUrl = row.repoUrl;
      const seed = await preflight(() =>
        createRepositorySeed(publisher, repoUrl, Number.isSafeInteger(repoId) ? repoId : undefined, row.defaultBranch),
      );
      seedBundles.set(row.id, seed.bundle);
      seedBaseBranches.set(row.id, seed.baseBranch);
    }
  }

  /**
   * The project is checked before any machine is made: an unreachable clone
   * URL fails on every provider.
   */
  if (driver.workspace === "clone") {
    await preflight(() => verifyCloneUrls(repoRows.filter((r) => r.repoUrl && !seedBundles.has(r.id))), "project");
  }

  /**
   * A locked organization gets a sandbox with no route out, or none: a driver
   * that cannot honor the lock is not asked. A card that already has a
   * machine keeps it and its network, and the transcript says so.
   */
  const lockable = candidates.filter((d) => d.supportsRestrictedNetwork);
  const keepsOpenNetwork = input.restrictNetwork && lockable.length === 0 && input.selection === "existing";
  const restrictNetwork = input.restrictNetwork && !keepsOpenNetwork;
  const usable = restrictNetwork ? lockable : candidates;
  if (usable.length === 0) {
    const refused = new Error(
      "This organization requires agents to run without network access, and this deployment has no restricted network configured. Set BENTO_SANDBOX_RESTRICTED_NETWORK, or turn the setting off under Team.",
    );
    refusedBeforeAsking(refused, "policy");
    throw new ProvisionRefused(refused);
  }
  if (keepsOpenNetwork) {
    await input.say(
      "This card's sandbox was made before the team locked its network, so it keeps the network it started with. New cards run locked down.",
    ).catch(() => {});
  }

  timings.prepareMs = performance.now() - preparing;

  const provisionWith = async (candidate: SandboxDriver): Promise<SandboxHandle> => {
    // Only the answering driver's phases count.
    delete timings.acquireMs;
    delete timings.installMs;
    delete timings.checkoutMs;
    delete timings.toolsInstalled;
    // Reading the hibernated row is this server's work before the provider is
    // asked, so it counts as prepare.
    const restoring = performance.now();
    const restore = canHibernate(candidate) ? await hibernatedRestore(ctx, input.owner) : undefined;
    timings.prepareMs += performance.now() - restoring;
    let completedHandle: SandboxHandle | undefined;
    try {
      return await sandboxOperation(ctx, { projectId: input.projectId, workspaceKey, provider: candidate.provider, action: "provision" }, async (recordHandle) => {
        completedHandle = await candidate.provision({
          onAcquired: recordHandle,
          projectId: input.projectId,
          workspaceKey,
          ...(input.organizationId ? { organizationId: input.organizationId } : {}),
          ...(restore?.imageRef ? { imageRef: restore.imageRef } : {}),
          ...(restore?.missingSnapshot ? { missingSnapshot: true } : {}),
          ...(restrictNetwork ? { network: "restricted" as const } : {}),
          ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}),
          hostWorkspacePath: ctx.worktrees.workspacePath(workspaceKey),
          repositories: repoRows.map((r) => ({
            name: r.name,
            cloneUrl: r.repoUrl ?? undefined,
            branch,
            baseBranch: seedBaseBranches.get(r.id) ?? r.defaultBranch,
            seedBundle: seedBundles.get(r.id),
            startBundle: input.startFromBundles?.get(r.name),
          })),
          ...(input.agentBinaries ? { agentBinaries: input.agentBinaries } : {}),
          ...(input.imageAgentBinaries ? { imageAgentBinaries: input.imageAgentBinaries } : {}),
          onPhase: ({ phase, ms, installed }) => {
            if (phase === "acquire") timings.acquireMs = ms;
            else if (phase === "install") timings.installMs = ms;
            else if (phase === "checkout") timings.checkoutMs = ms;
            if (installed !== undefined) timings.toolsInstalled = installed;
          },
          mounts: [...repoGitMounts(candidate), ...input.authMounts],
          image: ctx.env.BENTO_SANDBOX_IMAGE,
          onProgress: input.say,
          onToolchainMissing: (failure) =>
            reportToolchainInstallFailed(ctx.analytics, { ...eventBase, provider: candidate.provider, ...failure }),
        });
        await recordHandle(completedHandle);
        return completedHandle;
      });
    } catch (err) {
      // The driver already returned, so its own failure cleanup no longer
      // applies. A journal failure must not leak a newly created machine. A
      // reused machine may hold the owner's only work and must survive.
      if (completedHandle?.createdSandbox) {
        await candidate.destroy(completedHandle).catch((destroyErr) => {
          console.warn(`could not destroy sandbox ${completedHandle!.externalId} after a journal failure:`, destroyErr);
        });
      }
      throw err;
    }
  };

  /**
   * Whether this owner already had a machine, for the metric. The owner's own
   * row, not the driver selection.
   */
  const hadMachine = await ownerHasMachine(ctx, input.owner);

  /**
   * First driver that answers wins. One that throws is cleaned up after and
   * the next is asked. Every failure goes to the log and error tracking with
   * its provider. The transcript never names one.
   */
  let provisioned: { handle: SandboxHandle; driver: SandboxDriver } | undefined;
  let fellBackFrom: string | null = null;
  let attempts = 0;
  const earlierFailures: ProvisionAttemptFailure[] = [];
  for (const candidate of usable) {
    attempts += 1;
    const next = usable[attempts];
    try {
      provisioned = { handle: await provisionWith(candidate), driver: candidate };
      break;
    } catch (err) {
      /**
       * Another provider is asked only for the provider's own failure. One
       * blamed on the project would repeat there, so it ends the run and the
       * sprite stays for the retry.
       */
      const blame = provisionBlame(err);
      const movingOn = next !== undefined && blame !== "project";
      await cleanupFailedAttempt(ctx, candidate, err, input.owner, workspaceKey, movingOn);
      const reason = provisionFailureCause(err);
      const tagged = findProvisionFailure(err);
      const failure = {
        provider: candidate.provider,
        ...(tagged ? { phase: tagged.phase, blame: tagged.blame } : {}),
        reason,
      };
      /**
       * One analytics event per failed attempt, and one final. Only the
       * error's kind and class, never its text.
       */
      const failedEvent = {
        ...eventBase,
        provider: candidate.provider,
        phase: failure.phase,
        blame: failure.blame,
        errorKind: isCapacityAttempt(failure) ? "capacity" : sandboxErrorKind(reason),
        errorName: errorClassName(reason),
      };
      reportSandboxProvisionFailed(ctx.analytics, {
        ...failedEvent,
        kind: "attempt",
        attempts,
        ...(movingOn && next ? { nextProvider: next.provider } : {}),
      });
      if (isCapacityAttempt(failure)) {
        reportSandboxCapacity(ctx.analytics, { ...failedEvent, kind: "provider", attempts, providers: [candidate.provider] });
      }
      if (!movingOn) {
        const failures = [...earlierFailures, failure];
        if (allAttemptsAtCapacity(failures)) {
          reportSandboxCapacity(ctx.analytics, { ...failedEvent, kind: "exhausted", attempts, providers: failures.map((item) => item.provider) });
        }
        reportSandboxProvisionFailed(ctx.analytics, { ...failedEvent, kind: "final", attempts });
        throw new SandboxProvisionError(blame ?? "provider", [...earlierFailures, failure], err);
      }
      fellBackFrom ??= candidate.provider;
      earlierFailures.push(failure);
      console.warn(
        `${candidate.provider} could not provision a sandbox for ${workspaceKey}; trying ${next.provider}:`,
        reason,
      );
      ctx.analytics?.captureException(reason, input.startedBy ?? null, input.organizationId, {
        source: "sandbox_provision_fallback",
        provider: candidate.provider,
        next_provider: next.provider,
        error_kind: failedEvent.errorKind,
        ...(tagged ? { phase: tagged.phase, blame: tagged.blame } : {}),
        ...provisionFailureContext(err),
        project_id: input.projectId,
        ...("featureId" in input.owner
          ? { feature_id: input.owner.featureId }
          : { swarm_id: input.owner.swarmId, swarm_task_id: input.owner.swarmTaskId ?? null }),
      });
      await input.say("Failed to provision sandbox, retrying.").catch((sayErr) => {
        console.warn(`could not note the sandbox retry for ${workspaceKey} in the transcript:`, sayErr);
      });
    }
  }
  if (!provisioned) throw new Error("no sandbox driver provisioned a machine");
  const { handle, driver: driverUsed } = provisioned;

  try {
    /**
     * An upsert, not insert-or-ignore: a reopened card reuses the name of a
     * row marked "destroyed", which the reaper skips, and the recorded size
     * must reach an existing row.
     */
    const [sandboxRow] = await ctx.db
      .insert(sandboxes)
      .values({
        projectId: input.projectId,
        ...input.owner,
        provider: persistedSandboxProvider(handle.provider),
        externalId: handle.externalId,
        status: "busy",
        workdir: handle.workdir,
        // The machine's size, taken from the driver at creation so a later
        // default change cannot reprice hours already spent. Absent on the
        // local drivers.
        ...(driverUsed.sandboxSize ? { size: driverUsed.sandboxSize } : {}),
      })
      .onConflictDoUpdate({
        target: sandboxes.externalId,
        set: sandboxProvisionConflict({
          ...(handle.createdSandbox !== undefined ? { createdSandbox: handle.createdSandbox } : {}),
          ...input.owner,
          provider: persistedSandboxProvider(handle.provider),
          workdir: handle.workdir,
          ...(driverUsed.sandboxSize ? { size: driverUsed.sandboxSize } : {}),
          ...(handle.recordedImageRef !== undefined ? { recordedImageRef: handle.recordedImageRef } : {}),
        }),
      })
      .returning();

    reportSandboxProvisioned(ctx.analytics, {
      ...eventBase,
      provider: handle.provider,
      fellBackFrom,
      attempts,
    });

    return {
      handle,
      prepared,
      sandboxRow,
      driver: sandboxRow ? usingSandboxDriver(ctx, driverUsed, sandboxRow.id) : driverUsed,
      origin: sandboxOrigin({ createdSandbox: handle.createdSandbox, hadMachine }),
      timings,
    };
  } catch (err) {
    // Counts as a final: the run fails and a machine it made is destroyed
    // below.
    reportSandboxProvisionFailed(ctx.analytics, {
      ...eventBase,
      kind: "final",
      provider: handle.provider,
      errorKind: sandboxErrorKind(err),
      errorName: errorClassName(err),
      attempts,
    });
    // A machine created and then not recorded would bill with nobody looking.
    if (handle.createdSandbox) {
      const created = handle;
      await driverUsed
        .destroy({
          externalId: created.externalId,
          provider: created.provider,
          workdir: created.workdir,
        })
        .catch((destroyErr) => {
          console.warn(`could not destroy sandbox ${created.externalId} after a failed provision:`, destroyErr);
        });
    }
    throw err;
  }
}

/** The failure a provision actually hit, unwrapped from a driver's leak error. */
export function provisionFailureCause(err: unknown): unknown {
  if (err instanceof SandboxProvisionError || err instanceof ProvisionRefused) return provisionFailureCause(err.cause);
  if (err instanceof ModalProvisionLeak || err instanceof ProvisionFailure) {
    return err.cause === undefined ? err : provisionFailureCause(err.cause);
  }
  return err;
}

/**
 * What error tracking can store about a provision failure: the attempts as
 * one string, and stderr, which captureException does not read off the error.
 */
export function provisionFailureContext(err: unknown): Record<string, string> {
  const cause = provisionFailureCause(err);
  const clip = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const text = value.trim();
    if (text === "") return undefined;
    const tail = text.split("\n").slice(-20).join("\n");
    return tail.length > 2_000 ? tail.slice(-2_000) : tail;
  };
  const fields: Record<string, string> = {};
  const stderr = clip((cause as { stderr?: unknown } | null)?.stderr);
  const stdout = clip((cause as { stdout?: unknown } | null)?.stdout);
  if (stderr) fields.stderr = stderr;
  else if (stdout) fields.stdout = stdout;
  if (err instanceof SandboxProvisionError) {
    const lines = err.describeFailures();
    if (lines.length > 0) fields.failure = lines.join("; ");
  } else if (err instanceof ProvisionFailure) {
    const text = (err.message.split("\n")[0] ?? "unknown error").trim();
    fields.failure = `${err.provider} ${err.phase} (${err.blame}): ${text}`;
  }
  return fields;
}

/**
 * A provision refused before any provider was asked. Its own class, so a
 * refusal can be told from a failure of Bento's own code.
 */
export class ProvisionRefused extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ProvisionRefused";
  }
}

export interface ProvisionAttemptFailure {
  provider: string;
  phase?: ProvisionPhase;
  blame?: ProvisionBlame;
  reason: unknown;
}

/** What a run is told when no provider could make its machine. Names no provider. */
export const SANDBOX_UNAVAILABLE_MESSAGE =
  "Sandbox failed to provision, we're investigating the issue. Please try again later.";

/**
 * The provisioning loop's answer when every driver asked failed. The
 * provider's failure gets the generic sentence, the project's the cause's own
 * words. Every attempt is kept on `failures`.
 */
export class SandboxProvisionError extends Error {
  readonly blame: ProvisionBlame;
  readonly failures: ProvisionAttemptFailure[];

  constructor(blame: ProvisionBlame, failures: ProvisionAttemptFailure[], cause: unknown) {
    const last = failures.at(-1)?.reason ?? cause;
    super(
      blame === "project" ? (last instanceof Error ? last.message : String(last)) : allAttemptsAtCapacity(failures) ? SANDBOX_CAPACITY_MESSAGE : SANDBOX_UNAVAILABLE_MESSAGE,
      { cause },
    );
    this.name = "SandboxProvisionError";
    this.blame = blame;
    this.failures = failures;
  }

  describeFailures(): string[] {
    return this.failures.map(({ provider, phase, blame, reason }) => {
      const text = reason instanceof Error ? reason.message : String(reason);
      const where = phase ? ` ${phase}` : "";
      const whose = blame ? ` (${blame})` : "";
      return `${provider}${where}${whose}: ${text.split("\n")[0]?.trim() ?? "unknown error"}`;
    });
  }
}

const execFileAsync = promisify(execFile);

/** How long one remote may take to answer a HEAD lookup. */
const CLONE_URL_CHECK_TIMEOUT_MS = 30_000;

/**
 * Asks each remote for its HEAD with no credential, as a clone driver's
 * machine would.
 */
export async function verifyCloneUrls(repoRows: { name: string; repoUrl: string | null }[]): Promise<void> {
  for (const row of repoRows) {
    if (!row.repoUrl) continue;
    try {
      await execFileAsync("git", ["ls-remote", "--exit-code", row.repoUrl, "HEAD"], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: CLONE_URL_CHECK_TIMEOUT_MS,
      });
    } catch (err) {
      const detail = (err as { stderr?: unknown }).stderr;
      const reason = typeof detail === "string" && detail.trim() ? detail.trim().split("\n").at(-1) : "no answer";
      throw new Error(
        `Repository ${row.name} cannot be reached at ${row.repoUrl} (${reason}). Check the URL and its access under Settings, Repositories, then run again.`,
      );
    }
  }
}

/**
 * Cleans up after a driver that threw out of provision. A Modal machine
 * reported through ModalProvisionLeak is destroyed. A sprite is destroyed by
 * its workspace name only when the loop moves on to another driver, without
 * awaiting. One that was the last driver is kept for the next run.
 */
async function cleanupFailedAttempt(
  ctx: AppContext,
  driver: SandboxDriver,
  err: unknown,
  owner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null },
  workspaceKey: string,
  movingOn: boolean,
): Promise<void> {
  if (driver.provider === "sprite") {
    if (!movingOn) return;
    const name = spriteName(workspaceKey);
    void driver.destroy({ externalId: name, provider: "sprite", workdir: "/workspace" }).catch((destroyErr) => {
      console.warn(`could not destroy sprite ${name} after a failed provision:`, destroyErr);
    });
    return;
  }
  if (!(err instanceof ModalProvisionLeak)) return;
  await ctx.db
    .update(sandboxes)
    .set({ status: "destroyed" })
    .where(and(ownerWhere(owner), eq(sandboxes.status, "hibernated")))
    .catch(() => {});
  await driver
    .destroy({
      externalId: err.externalId,
      provider: "modal",
      workdir: "/workspace",
    })
    .catch(() => {});
}

/**
 * Conflict update for a sandbox row whose machine was just provisioned. A
 * destroyed row takes the new provider. `recordedImageRef` null drops a
 * hibernation image this start did not use.
 */
export function sandboxProvisionConflict(input: {
  createdSandbox?: boolean;
  featureId?: string;
  swarmId?: string;
  swarmTaskId?: string | null;
  provider: "docker" | "sprite" | "modal";
  workdir: string;
  size?: string;
  recordedImageRef?: string | null;
}) {
  return {
    ...(input.featureId !== undefined ? { featureId: input.featureId } : {}),
    ...(input.swarmId !== undefined
      ? { swarmId: input.swarmId, swarmTaskId: input.swarmTaskId ?? null }
      : {}),
    ...(input.createdSandbox ? { generation: sql`${sandboxes.generation} + 1` } : {}),
    status: "busy" as const,
    workdir: input.workdir,
    ...(input.size ? { size: input.size } : {}),
    lastUsedAt: new Date(),
    provider: sql`CASE WHEN ${sandboxes.status} = 'destroyed' THEN ${input.provider} ELSE ${sandboxes.provider} END`,
    imageRef:
      input.recordedImageRef !== undefined
        ? input.recordedImageRef
        : sql`CASE WHEN ${sandboxes.status} = 'destroyed' THEN NULL ELSE ${sandboxes.imageRef} END`,
  };
}

async function ownerHasMachine(
  ctx: AppContext,
  owner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null },
): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(and(ownerWhere(owner), ne(sandboxes.status, "destroyed")))
    .limit(1);
  return row !== undefined;
}

/**
 * What a hibernated machine of this workspace can be restored from. A busy
 * row is live and not restored.
 */
async function hibernatedRestore(
  ctx: AppContext,
  owner: { featureId: string } | { swarmId: string; swarmTaskId?: string | null },
): Promise<{ imageRef?: string; missingSnapshot: boolean }> {
  const where = and(ownerWhere(owner), eq(sandboxes.status, "hibernated"));
  const [row] = await ctx.db.select({ imageRef: sandboxes.imageRef }).from(sandboxes).where(where).limit(1);
  if (!row) return { missingSnapshot: false };
  if (row.imageRef) return { imageRef: row.imageRef, missingSnapshot: false };
  // Hibernated with no image id left. The next start must say it is a fresh
  // clone, not restore an older image.
  return { missingSnapshot: true };
}

export async function projectRepositories(ctx: AppContext, projectId: string) {
  return ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, projectId))
    .orderBy(repositories.position);
}
