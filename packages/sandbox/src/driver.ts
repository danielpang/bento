import type { AgentBinary } from "./agent-toolchain.js";

export interface SandboxHandle {
  /** Driver-specific identifier: container id, sprite name, or process tag. */
  externalId: string;
  provider: "docker" | "local-process";
  workdir: string;
  /** Hibernation image id. Only Modal's destroy deletes it. */
  imageRef?: string;
  /**
   * Network for a machine restore has to boot. Restricted with no usable host
   * refuses rather than opening the network.
   */
  network?: "open" | "restricted";
  allowedHosts?: string[];
  /**
   * Set by a Modal provision. Null drops an unused hibernation image, a
   * string is the image actually restored, absent leaves the stored id alone.
   */
  recordedImageRef?: string | null;
  /**
   * True when this provision made the machine, which a later failure must
   * then destroy. Absent for local-process.
   */
  createdSandbox?: boolean;
}

/** Where a provision died: getting the machine, installing the agent CLIs, making the checkouts, or sweeping old ones. */
export type ProvisionPhase = "acquire" | "install" | "checkout" | "cleanup";

/**
 * Only "provider" is a reason to try another provider. A "project" failure
 * (clone URL, branch, credential) would fail there too.
 */
export type ProvisionBlame = "provider" | "project";

/**
 * Not running, with no exit snapshot or stored image to boot from, so the row
 * is wrong for good. A failed lookup is never this.
 */
export class SandboxImageLost extends Error {
  readonly externalId: string;

  constructor(externalId: string) {
    super(`sandbox ${externalId} is not running and no snapshot of its workspace survives`);
    this.name = "SandboxImageLost";
    this.externalId = externalId;
  }
}

/**
 * Says which phase a provision died in and whose fault it is. Message, stdout
 * and stderr are the cause's.
 */
export class ProvisionFailure extends Error {
  readonly provider: SandboxHandle["provider"];
  readonly phase: ProvisionPhase;
  readonly blame: ProvisionBlame;
  readonly stdout?: string;
  readonly stderr?: string;

  constructor(provider: SandboxHandle["provider"], phase: ProvisionPhase, blame: ProvisionBlame, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ProvisionFailure";
    this.provider = provider;
    this.phase = phase;
    this.blame = blame;
    const output = cause as { stdout?: unknown; stderr?: unknown } | null;
    if (typeof output?.stdout === "string") this.stdout = output.stdout;
    if (typeof output?.stderr === "string") this.stderr = output.stderr;
  }
}

/** Looks through the wrappers a driver puts around a ProvisionFailure. */
export function findProvisionFailure(err: unknown): ProvisionFailure | null {
  for (let at: unknown = err, depth = 0; at instanceof Error && depth < 8; at = at.cause, depth += 1) {
    if (at instanceof ProvisionFailure) return at;
  }
  return null;
}

/** Whose fault a provision failure was, or null for an error no driver tagged. */
export function provisionBlame(err: unknown): ProvisionBlame | null {
  return findProvisionFailure(err)?.blame ?? null;
}

/** git's words for an unreachable remote: the machine's network, so the provider's. */
export const GIT_UNREACHABLE = /Could not resolve host|Connection timed out|Failed to connect to|Network is unreachable/i;

/**
 * The project's only when git itself refused and the remote was reachable. No
 * exit code, or a death git did not explain, is the machine's.
 */
export function checkoutScriptBlame(exitCode: number | null | undefined, stderr: string): ProvisionBlame {
  if (exitCode === null || exitCode === undefined || exitCode < 0) return "provider";
  if (GIT_UNREACHABLE.test(stderr)) return "provider";
  return /^(?:fatal|error|remote):/im.test(stderr) ? "project" : "provider";
}

export interface ProvisionSpec {
  /** Persist machine identity before installing tools or cloning repositories. */
  onAcquired?: (handle: SandboxHandle) => Promise<void>;
  projectId: string;
  /**
   * Stem of the container or sprite name and of the worktree directory: a
   * card's feature id, or a swarm's own key.
   */
  workspaceKey: string;
  /** Host path of the git worktree to expose at workdir (docker/local). */
  hostWorkspacePath: string;
  /**
   * Drivers with no host filesystem (Sprites) clone these instead of using
   * hostWorkspacePath.
   */
  repositories?: {
    name: string;
    cloneUrl?: string | undefined;
    branch?: string | undefined;
    baseBranch?: string | undefined;
    /** Trusted server-created bundle used when credentials cannot enter the sandbox. */
    seedBundle?: Buffer | undefined;
    /**
     * A swarm's unpushed branch as an incremental bundle. Its prerequisite is
     * on the base branch, so the seed is fetched first, and `branch` is cut
     * from it.
     */
    startBundle?: { branch: string; data: Buffer } | undefined;
  }[];
  /**
   * A driver that cannot honour "restricted" refuses to provision rather than
   * run with open egress. Absent means open.
   */
  network?: "open" | "restricted";
  /** Local mode shares the user's own agent logins this way. */
  mounts?: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  image?: string;
  /**
   * The CLI of the agent about to start; absent means all. Narrowing is safe
   * because every run provisions first and a clone driver installs a named
   * CLI that is missing.
   */
  agentBinaries?: readonly AgentBinary[];
  /**
   * The pipeline's whole set, read only by Modal: its image is built once per
   * set, and a locked machine cannot install later. Absent means
   * `agentBinaries`.
   */
  imageAgentBinaries?: readonly AgentBinary[];
  env?: Record<string, string>;
  /** Tagged onto a Modal sandbox so the nightly sweep can tell tenants apart. */
  organizationId?: string;
  /** Hibernation image to start from, when the sandbox row is hibernated. */
  imageRef?: string;
  /**
   * The row was hibernated and no image id survived, so the next start may be
   * a fresh clone.
   */
  missingSnapshot?: boolean;
  /**
   * Hosts a restricted sandbox may open. A restricted run with none, or one
   * that cannot be named, fails instead of opening the network.
   */
  allowedHosts?: string[];
  /**
   * Progress lines, awaited so they land in order. `step` marks a routine
   * line the next one replaces on screen.
   */
  onProgress?: (message: string, options?: { step?: boolean }) => void | Promise<void>;
  /**
   * CLIs the toolchain script left off the PATH, for error tracking. A throw
   * here does not fail the provision.
   */
  onToolchainMissing?: (failure: ToolchainInstallFailure) => void | Promise<void>;
  /**
   * Phase timings. Install and checkout can overlap, so they do not sum to
   * the provision. A throw here does not fail it.
   */
  onPhase?: (timing: ProvisionPhaseTiming) => void;
}

/** Never the reason a provision fails. */
export function reportProvisionPhase(
  spec: Pick<ProvisionSpec, "onPhase">,
  phase: ProvisionPhase,
  started: number,
  extra: { installed?: boolean } = {},
): void {
  try {
    spec.onPhase?.({ phase, ms: performance.now() - started, ...extra });
  } catch (err) {
    console.warn(`could not report the ${phase} phase of a provision:`, err);
  }
}

/**
 * Names the missing CLI in the transcript and reports it. The provision goes
 * on, and the next one retries the install.
 */
export async function reportToolchainMissing(
  spec: Pick<ProvisionSpec, "onToolchainMissing">,
  say: (message: string) => Promise<void>,
  failure: ToolchainInstallFailure,
  machine: string,
): Promise<void> {
  await say(
    `Could not install ${failure.missing.join(", ")} in this sandbox. Cards that use those agents will fail to start until an install succeeds, which the next run tries again.`,
  );
  try {
    await spec.onToolchainMissing?.(failure);
  } catch (err) {
    console.warn(`could not report the missing agent tools on ${machine}:`, err);
  }
}

export interface ProvisionPhaseTiming {
  phase: ProvisionPhase;
  ms: number;
  installed?: boolean;
}

export interface ToolchainInstallFailure {
  missing: string[];
  output: string;
}

/** "refused" is worth another try on the same machine; "gone" needs a new one. */
export type SandboxNeverStarted = "refused" | "gone";

export type ExecChunk =
  | { kind: "stdout"; data: string; cursor?: number }
  | { kind: "stderr"; data: string; cursor?: number }
  | {
      kind: "exit";
      exitCode: number;
      cursor?: number;
      /**
       * Set only by a driver that never started the command. Read this, not
       * stderr, which the process can write.
       */
      neverStarted?: SandboxNeverStarted;
    };

/**
 * The server recognizes a run limit by this stderr line (isExecTimeout), so
 * its wording lives here only.
 */
export function execTimeoutMessage(timeoutMs: number): string {
  return `exec timeout: the command reached its ${Math.round(timeoutMs / 1000)} second limit`;
}

export function isExecTimeout(text: string): boolean {
  return text.includes("exec timeout: ");
}

export interface SandboxExecutionIdentity {
  provider: SandboxHandle["provider"];
  id: string;
}

export interface ExecOptions {
  /** Exact process identity, when recorded. Never fall back to another command if it is gone. */
  execution?: SandboxExecutionIdentity;
  /** Await persistence before exposing output (or starting a durable runner). */
  onExecution?: (execution: SandboxExecutionIdentity) => Promise<void>;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Aborting kills the process, which is how a run is cancelled. */
  signal?: AbortSignal;
  /**
   * Lines for a live session's stdin. The iterable ending closes stdin. Needs
   * supportsStdin.
   */
  stdin?: AsyncIterable<string>;
  /** A stable run id enables Docker's durable output and reattachment. */
  sessionKey?: string;
  /**
   * A sprite lists a session by its running process, not its argv, so a shell
   * running `git bundle create ...` is listed as that line. Other drivers
   * ignore this.
   */
  sessionCommands?: string[];
  /** Last output record committed to the transcript. Only used by attach. */
  afterCursor?: number;
}

/**
 * Writes one stdin line and waits for the pipe to drain, so a large stream
 * is never buffered whole in this process. Resolves on close as well, when
 * the reader is gone and the exit chunk says why.
 */
export async function writeStdinLine(stream: NodeJS.WritableStream & { once(event: string, listener: () => void): unknown; off?(event: string, listener: () => void): unknown }, line: string): Promise<void> {
  if (stream.write(line.endsWith("\n") ? line : `${line}\n`)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      stream.off?.("drain", done);
      stream.off?.("close", done);
      stream.off?.("error", done);
      resolve();
    };
    stream.once("drain", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

/**
 * The executor writes lines and the driver consumes them as
 * ExecOptions.stdin. One writer, one reader.
 */
export class LineChannel implements AsyncIterable<string> {
  private queue: string[] = [];
  private notify: (() => void) | null = null;
  private closed = false;

  /** Queues a line for stdin. Returns false once the channel is closed. */
  write(line: string): boolean {
    if (this.closed) return false;
    this.queue.push(line);
    this.notify?.();
    return true;
  }

  end(): void {
    this.closed = true;
    this.notify?.();
  }

  /** Lines waiting that the process has not consumed yet. */
  get pending(): number {
    return this.queue.length;
  }

  /** Whether end() was called, after which every write is refused. */
  get ended(): boolean {
    return this.closed;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    while (true) {
      while (this.queue.length > 0) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.notify = resolve;
      });
      this.notify = null;
    }
  }
}

export interface RepositoryBundle {
  /** Commit the feature branch started from inside the sandbox. */
  baseSha: string;
  headSha: string;
  /** Git bundle containing objects reachable from head but not base. */
  data: Buffer;
}

export interface RepositoryExportOptions {
  /** Stop issuing work when the caller loses access to the machine. */
  signal?: AbortSignal;
  /**
   * Every object reachable from HEAD, for a merge queue checkout that cannot
   * read the sandbox's object store.
   */
  selfContained?: boolean;
}

export interface RepositoryImportOptions {
  signal?: AbortSignal;
  /** Branch that must be checked out and is allowed to move. */
  branch: string;
  /** Compare-and-swap precondition for moving branch. */
  expectedHeadSha: string;
}

export type RepositoryImportOutcome =
  | { ok: true; headSha: string }
  | { ok: false; reason: "moved" | "error"; detail: string };

/**
 * The sandbox is the security boundary: agents run with permission checks
 * disabled, so drivers must never expose the host Docker socket, SSH keys, or
 * git config to it.
 */
/** These describe recovery guarantees, not merely the presence of a method. */
export interface SandboxPersistence {
  filesystemAfterStop: "preserved" | "requires-snapshot" | "host-managed";
  hostFailure: "provider-managed" | "requires-backup";
  processesAfterWake: "restart" | "provider-dependent" | "host-managed";
  outputReplay: "durable-record" | "agent-log" | "none";
  networkAfterWake: "reapplied" | "preserved" | "unsupported" | "host-managed";
  /** Only filesystem snapshots currently have a shared hibernation implementation. */
  hibernation: "filesystem-snapshot" | "provider-managed" | "none";
  idleMs?: number;
}

export interface SandboxHibernateResult {
  /** A completed, provider-acknowledged filesystem snapshot. Null means nothing survives. */
  imageId: string | null;
  freshClone: boolean;
  committed: boolean;
}
export interface SandboxHibernateOptions {
  /** Called after preparing a snapshot, before stopping. The caller serializes and may refuse. */
  finish?: (apply: () => Promise<string | null>) => Promise<boolean>;
}

export function canHibernate(driver: SandboxDriver): driver is SandboxDriver & { hibernate: NonNullable<SandboxDriver["hibernate"]> } {
  return driver.persistence?.hibernation === "filesystem-snapshot" && typeof driver.hibernate === "function";
}

export interface SandboxDriver {
  /** Absent means unknown. Callers must not infer guarantees from a provider name. */
  readonly persistence?: SandboxPersistence;
  hibernate?(handle: SandboxHandle, options?: SandboxHibernateOptions): Promise<SandboxHibernateResult>;
  provider: SandboxHandle["provider"];
  /** What confines a `local-process` agent. Absent when nothing does. */
  readonly isolation?: "sandbox-runtime";
  /**
   * Host drivers mount a prepared worktree. Clone drivers clone from cloneUrl
   * or seedBundle.
   */
  readonly workspace: "host" | "clone";
  /**
   * The machine class the compute meter prices. Absent means unmetered (local
   * drivers).
   */
  readonly sandboxSize?: string;
  /** Whether exec honors ExecOptions.stdin. Live agent sessions need it. */
  supportsStdin?: boolean;
  provision(spec: ProvisionSpec): Promise<SandboxHandle>;
  /**
   * Read before provisioning, so a locked down organization is never silently
   * given open egress.
   */
  readonly supportsRestrictedNetwork?: boolean;
  exec(handle: SandboxHandle, argv: string[], opts?: ExecOptions): AsyncIterable<ExecChunk>;
  /**
   * Picks up a command a previous process left running: by sessionKey on
   * Docker, else by argv's first word. Null means the sandbox answered and it
   * is gone; a rejection means unanswered and may be retried.
   */
  attach?(
    handle: SandboxHandle,
    argv: string[],
    opts?: ExecOptions,
  ): Promise<AsyncIterable<ExecChunk> | null>;
  /**
   * Asked before a run. Null means unanswerable (no image, no daemon), which
   * must not be shown as "not installed".
   */
  checkTools?(binaries: readonly string[], image?: string): Promise<Record<string, boolean> | null>;
  /**
   * Free bytes on the sandboxes' disk as seen from inside one, for a local VM
   * that can fill apart from the host. Null when none is running.
   */
  freeDiskBytes?(): Promise<number | null>;
  destroy(handle: SandboxHandle): Promise<void>;
  /**
   * `destroy` is best effort, so a reaper needs this to tell "gone" from an
   * unreachable API.
   */
  exists?(handle: SandboxHandle): Promise<boolean>;
  /**
   * False only when the provider answered stopped or gone. A failed lookup
   * throws, because a reaper reads false as a dead agent.
   */
  running?(handle: SandboxHandle): Promise<boolean>;
  /**
   * Taken before an agent runs so its changes can be undone. Docker relies on
   * git instead.
   */
  snapshot?(handle: SandboxHandle, label: string): Promise<string>;
  restore?(handle: SandboxHandle, snapshotId: string): Promise<void>;
  /**
   * Boots a hibernated machine so a caller that is not a run can exec in it.
   * `imageRef` is the image booted from when not the handle's. Throws when no
   * image of the workspace survives.
   */
  wake?(
    handle: SandboxHandle,
    options?: { organizationId?: string | null },
  ): Promise<{ booted: boolean; imageRef?: string }>;
  /** Exports committed work without putting a remote credential in the sandbox. */
  exportRepository?(
    handle: SandboxHandle,
    repositoryName: string,
    baseBranch: string,
    options?: RepositoryExportOptions,
  ): Promise<RepositoryBundle | null>;
  /**
   * Fast-forwards from a trusted server-created bundle. Must compare HEAD
   * with expectedHeadSha and never force the branch.
   */
  importRepository?(
    handle: SandboxHandle,
    repositoryName: string,
    bundle: RepositoryBundle,
    options: RepositoryImportOptions,
  ): Promise<RepositoryImportOutcome>;
}

/** Collects an exec stream into buffered output. Convenience for tests and gates. */
export async function collectExec(
  stream: AsyncIterable<ExecChunk>,
): Promise<{ stdout: string; stderr: string; exitCode: number; neverStarted?: SandboxNeverStarted }> {
  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  let neverStarted: SandboxNeverStarted | undefined;
  for await (const chunk of stream) {
    if (chunk.kind === "stdout") stdout += chunk.data;
    else if (chunk.kind === "stderr") stderr += chunk.data;
    else {
      exitCode = chunk.exitCode;
      neverStarted = chunk.neverStarted;
    }
  }
  return { stdout, stderr, exitCode, ...(neverStarted ? { neverStarted } : {}) };
}
