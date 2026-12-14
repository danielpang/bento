import type { agentRuns } from "@bento/db";
import type { Analytics } from "../analytics.js";

/**
 * One event per machine made. `fell_back_from` is set when Fly could not
 * provide one, and `selection` is why the provider was chosen.
 */
export const SANDBOX_PROVISIONED_EVENT = "sandbox provisioned";

export type SandboxSelection = "auto" | "project" | "default" | "existing";

/** The run a provision was for: `type` is the board, `role` the run's job on it. */
export interface SandboxRun {
  id: string;
  role: (typeof agentRuns.$inferSelect)["role"];
  type: (typeof agentRuns.$inferSelect)["type"];
}

function runProperties(run: SandboxRun | null | undefined): Record<string, string> {
  return run ? { run_id: run.id, role: run.role, run_type: run.type } : {};
}

export interface SandboxProvisioned {
  provider: string;
  selection: SandboxSelection;
  /** The provider that failed first, when "auto" moved on. */
  fellBackFrom: string | null;
  /** How many drivers were asked before one answered. */
  attempts: number;
  projectId: string;
  organizationId: string | null;
  userId: string | null;
  owner: SandboxOwner;
  run?: SandboxRun | null;
}

export type SandboxOwner = { featureId: string } | { swarmId: string; swarmTaskId?: string | null };

/** The one rule for naming a run's board in a sandbox event or exception. */
export function runOwnerProperties(owner: SandboxOwner, stageId?: string): Record<string, string> {
  if ("featureId" in owner) {
    return { feature_id: owner.featureId, ...(stageId ? { stage_id: stageId } : {}) };
  }
  return { swarm_id: owner.swarmId, ...(owner.swarmTaskId ? { swarm_task_id: owner.swarmTaskId } : {}) };
}

export function reportSandboxProvisioned(analytics: Analytics | null | undefined, info: SandboxProvisioned): void {
  try {
    analytics?.capture({
      event: SANDBOX_PROVISIONED_EVENT,
      userId: info.userId,
      organizationId: info.organizationId,
      properties: {
        provider: info.provider,
        selection: info.selection,
        fell_back_from: info.fellBackFrom,
        fell_back: info.fellBackFrom !== null,
        attempts: info.attempts,
        project_id: info.projectId,
        ...runProperties(info.run),
        ...runOwnerProperties(info.owner),
      },
    });
  } catch (err) {
    console.warn(`could not record a sandbox provision on ${info.provider}:`, err);
  }
}

/**
 * A provider could not provision a run's sandbox. `kind` "attempt" is one
 * driver failing. "final" is the provision ending without a machine, once.
 * Carries the error's class and kind, never its text, which can hold a URL or
 * a token.
 */
export const SANDBOX_PROVISION_FAILED_EVENT = "sandbox provision failed";

export interface SandboxProvisionFailed {
  kind: "attempt" | "final";
  /** The provider that failed. On a `final`, the last one asked. */
  provider: string;
  selection: SandboxSelection;
  /** The phase and blame, when the driver tagged its failure. */
  phase?: string | undefined;
  blame?: string | undefined;
  /** From sandboxErrorKind. */
  errorKind: string;
  /** The error's constructor name, when it is a plain identifier. */
  errorName: string;
  /** Which attempt this was, or on a `final`, how many were made. */
  attempts: number;
  /** The provider asked next, when "auto" moved on. */
  nextProvider?: string | undefined;
  projectId: string;
  organizationId: string | null;
  userId: string | null;
  owner: SandboxOwner;
  run?: SandboxRun | null;
}

/** An error's name as an event may carry it: only a plain identifier. */
export function errorClassName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error";
}

export function reportSandboxProvisionFailed(
  analytics: Analytics | null | undefined,
  info: SandboxProvisionFailed,
): void {
  try {
    analytics?.capture({
      event: SANDBOX_PROVISION_FAILED_EVENT,
      userId: info.userId,
      organizationId: info.organizationId,
      properties: {
        kind: info.kind,
        provider: info.provider,
        selection: info.selection,
        ...(info.phase ? { phase: info.phase } : {}),
        ...(info.blame ? { blame: info.blame } : {}),
        error_kind: info.errorKind,
        error_name: info.errorName,
        attempts: info.attempts,
        ...(info.kind === "attempt" ? { fell_back: info.nextProvider !== undefined } : {}),
        ...(info.nextProvider ? { next_provider: info.nextProvider } : {}),
        project_id: info.projectId,
        ...runProperties(info.run),
        ...runOwnerProperties(info.owner),
      },
    });
  } catch (err) {
    console.warn(`could not record a failed sandbox provision on ${info.provider}:`, err);
  }
}

/**
 * An agent CLI could not be installed. The message names only the CLI and
 * provider, for grouping.
 */
export class ToolchainInstallError extends Error {
  constructor(
    readonly cli: string,
    readonly provider: string,
  ) {
    super(`Could not install ${cli} in a ${provider} sandbox`);
    this.name = "ToolchainInstallError";
  }
}

export interface ToolchainInstallFailed {
  provider: string;
  missing: readonly string[];
  output: string;
  projectId: string;
  organizationId: string | null;
  userId: string | null;
  owner: SandboxOwner;
  run?: SandboxRun | null;
}

/** The end of a script's output, short enough for an exception. */
export function toolchainOutputTail(output: string): string {
  const tail = output.trim().split("\n").slice(-60).join("\n");
  return tail.length > 6_000 ? tail.slice(-6_000) : tail;
}

export function reportToolchainInstallFailed(
  analytics: Analytics | null | undefined,
  info: ToolchainInstallFailed,
): void {
  const output = toolchainOutputTail(info.output);
  for (const cli of info.missing) {
    try {
      analytics?.captureException(new ToolchainInstallError(cli, info.provider), info.userId, info.organizationId, {
        source: "agent_toolchain_install",
        provider: info.provider,
        cli,
        missing: info.missing.join(" "),
        ...(output ? { output } : {}),
        project_id: info.projectId,
        ...runProperties(info.run),
        ...runOwnerProperties(info.owner),
      });
    } catch (err) {
      console.warn(`could not record a failed ${cli} install on ${info.provider}:`, err);
    }
  }
}

/**
 * A run's agent has come up in its sandbox. `duration_ms` runs from the run
 * being queued. `queue_wait_ms` is the database's arithmetic on its own
 * stamps and the rest a monotonic interval, so the two clocks are never
 * subtracted. `install_ms` and `checkout_ms` overlap on a cold sprite.
 */
export const SANDBOX_READY_EVENT = "sandbox ready";

export type SandboxOrigin = "new" | "reused" | "restored";

/**
 * What a provision did. The driver's `createdSandbox` wins when given.
 * `hadMachine` is the owner's own sandbox row, not the driver selection,
 * which a swarm worker borrows from the planner.
 */
export function sandboxOrigin(input: { createdSandbox?: boolean | undefined; hadMachine?: boolean | undefined }): SandboxOrigin {
  const hadMachine = input.hadMachine === true;
  if (input.createdSandbox === undefined) return hadMachine ? "reused" : "new";
  if (!input.createdSandbox) return "reused";
  return hadMachine ? "restored" : "new";
}

export interface SandboxReady {
  run: SandboxRun;
  provider: string;
  selection?: SandboxSelection;
  origin: SandboxOrigin;
  /** Queued to claimed, by the database's clock. */
  queueWaitMs: number;
  /** Claim to agent up, measured monotonically by the claiming process. */
  sinceClaimMs: number;
  /** The sandbox driver alone, when known. */
  provisionMs?: number;
  phases?: SandboxReadyPhases;
  projectId: string;
  organizationId: string | null;
  userId: string | null;
  owner: SandboxOwner;
  stageId?: string;
}

export interface SandboxReadyPhases {
  prepareMs?: number;
  acquireMs?: number;
  installMs?: number;
  checkoutMs?: number;
  toolsInstalled?: boolean;
  snapshotMs?: number;
  setupMs?: number;
}

function phaseProperties(phases: SandboxReadyPhases | undefined): Record<string, number | boolean> {
  if (!phases) return {};
  const properties: Record<string, number | boolean> = {};
  const durations = {
    prepare_ms: phases.prepareMs,
    acquire_ms: phases.acquireMs,
    install_ms: phases.installMs,
    checkout_ms: phases.checkoutMs,
    snapshot_ms: phases.snapshotMs,
    setup_ms: phases.setupMs,
  };
  for (const [name, value] of Object.entries(durations)) {
    if (value !== undefined) properties[name] = wholeMs(value);
  }
  if (phases.toolsInstalled !== undefined) properties.tools_installed = phases.toolsInstalled;
  return properties;
}

/** Whole milliseconds, never negative. */
function wholeMs(value: number): number {
  return Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
}

export function reportSandboxReady(analytics: Analytics | null | undefined, info: SandboxReady): void {
  try {
    const queueWait = wholeMs(info.queueWaitMs);
    const sinceClaim = wholeMs(info.sinceClaimMs);
    analytics?.capture({
      event: SANDBOX_READY_EVENT,
      userId: info.userId,
      organizationId: info.organizationId,
      properties: {
        duration_ms: queueWait + sinceClaim,
        queue_wait_ms: queueWait,
        ...(info.provisionMs !== undefined ? { provision_ms: wholeMs(info.provisionMs) } : {}),
        ...phaseProperties(info.phases),
        sandbox_origin: info.origin,
        provider: info.provider,
        ...(info.selection ? { selection: info.selection } : {}),
        ...runProperties(info.run),
        project_id: info.projectId,
        ...runOwnerProperties(info.owner, info.stageId),
      },
    });
  } catch (err) {
    console.warn(`could not record the sandbox wait for run ${info.run.id}:`, err);
  }
}

/** `provider` counts a full provider; `exhausted` counts a blocked provision after all eligible attempts. */
export const SANDBOX_CAPACITY_EVENT = "sandbox capacity reached";

export function reportSandboxCapacity(
  analytics: Analytics | null | undefined,
  info: Omit<SandboxProvisionFailed, "kind"> & { kind: "provider" | "exhausted"; providers: string[] },
): void {
  try {
    analytics?.capture({
      event: SANDBOX_CAPACITY_EVENT,
      userId: info.userId,
      organizationId: info.organizationId,
      properties: {
        kind: info.kind,
        provider: info.provider,
        providers: info.providers,
        selection: info.selection,
        attempts: info.attempts,
        project_id: info.projectId,
        ...runProperties(info.run),
        ...runOwnerProperties(info.owner),
      },
    });
  } catch (err) {
    console.warn("could not record sandbox capacity:", err);
  }
}
