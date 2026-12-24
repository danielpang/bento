import { mkdir, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecChunk, ExecOptions, SandboxHandle } from "./driver.js";
import { LocalProcessDriver } from "./local-process.js";
import { shellQuote } from "./shell.js";

/** What the driver needs of `@anthropic-ai/sandbox-runtime`, so a test can stand in for it. */
export interface SandboxRuntime {
  initialize(config: SandboxPolicy): Promise<void>;
  wrapWithSandbox(command: string, binShell?: string, customConfig?: Partial<SandboxPolicy>): Promise<string>;
  checkDependencies(): { errors: string[]; warnings: string[] };
  isSupportedPlatform(): boolean;
}

/** The slice of sandbox-runtime's config this driver writes. */
export interface SandboxPolicy {
  /** No `allowedDomains` leaves the network open; the runtime reads this object unconditionally. */
  network: { allowedDomains?: string[]; deniedDomains?: string[]; allowMachLookup?: string[] };
  filesystem: { denyRead: string[]; allowRead?: string[]; allowWrite: string[]; denyWrite: string[] };
  allowPty?: boolean;
}

export interface SandboxedProcessOptions {
  /** Bento's own data (database, keys). Unreadable to agents except the worktrees under it. */
  dataDir: string;
  /** Absent leaves the network open. A list confines agents to those hosts. */
  allowedDomains?: readonly string[];
  /** Folders agents may write besides their checkout, for toolchains this list does not know. */
  extraWritePaths?: readonly string[];
  runtime?: SandboxRuntime;
  home?: string;
}

/** Where the agent CLIs keep sessions and logins, and where package managers cache. */
const HOME_WRITE_PATHS = [
  ".claude",
  ".claude.json",
  ".claude.json.lock",
  ".codex",
  ".pi",
  ".cursor",
  ".gemini",
  ".fx",
  ".config/poolside",
  "Library/Application Support/poolside",
  ".config/opencode",
  ".local/share/opencode",
  ".local/state/opencode",
  ".cache",
  ".npm",
  ".bun/install/cache",
  ".local/share/pnpm",
  "Library/pnpm",
  "Library/Caches",
  ".cargo/registry",
  ".cargo/git",
  "go/pkg",
];

/**
 * macOS checks TLS certificates through this service. Codex, gh and other
 * tools that use the system's trust store reach no host without it. It can
 * itself make requests, so a run confined to named hosts does not get it.
 */
const CERTIFICATE_SERVICE = "com.apple.trustd.agent";

/** Credential stores no agent needs: Bento pushes and opens pull requests itself. */
const HOME_DENY_READ = [".ssh", ".aws", ".gnupg", ".kube", ".azure", ".config/gcloud", ".docker", ".netrc"];

/** Variables that move an agent's home, so the folder they name must be writable too. */
const HOME_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "BENTO_PI_HOME", "OPENCODE_CONFIG_DIR"];

/**
 * The local process driver inside the operating system's own sandbox
 * (Seatbelt on macOS, bubblewrap on Linux). Still `local-process` to the
 * server: the agent is the person's own CLI with their own logins, so
 * everything decided by that provider name holds. Only what the process can
 * touch changes.
 */
export class SandboxedProcessDriver extends LocalProcessDriver {
  readonly isolation = "sandbox-runtime" as const;
  private ready: Promise<SandboxRuntime> | null = null;
  private readonly home: string;

  constructor(private readonly options: SandboxedProcessOptions) {
    super();
    this.home = options.home ?? os.homedir();
  }

  /** Fails with the reason the sandbox cannot start here, so boot says it rather than the first run. */
  async prepare(): Promise<void> {
    await this.runtime();
  }

  override async *exec(handle: SandboxHandle, argv: string[], opts?: ExecOptions): AsyncIterable<ExecChunk> {
    if (argv.length === 0) throw new Error("empty argv");
    const runtime = await this.runtime();
    const cwd = opts?.cwd ?? handle.workdir;
    const policy = await this.policyFor(handle.workdir, cwd, opts?.env);
    // `exec` so a cancel's signal reaches the sandbox, not a shell in front of it.
    const wrapped = await runtime.wrapWithSandbox(`exec ${argv.map(shellQuote).join(" ")}`, undefined, policy);
    yield* super.exec(handle, ["/bin/sh", "-c", `exec ${wrapped}`], { ...opts, env: withoutCommitSigning({ ...process.env, ...opts?.env }) });
  }

  /** What one run may read and write. Exposed for tests and for saying it in a transcript. */
  async policyFor(workdir: string, cwd: string, env: Record<string, string> | undefined): Promise<SandboxPolicy> {
    const tmp = path.join(os.tmpdir(), "claude");
    await mkdir(tmp, { recursive: true }).catch(() => {});
    const gitDirs = await commonGitDirs([workdir, cwd]);
    const moved = HOME_VARIABLES.map((name) => env?.[name] ?? process.env[name])
      .filter((value): value is string => Boolean(value))
      .map((value) => (value === "~" || value.startsWith("~/") ? path.join(this.home, value.slice(1)) : value));
    const allowWrite = unique([
      workdir,
      cwd,
      ...gitDirs,
      tmp,
      os.tmpdir(),
      "/tmp",
      // sandbox-runtime does not resolve a bare /tmp to where macOS keeps it.
      ...(process.platform === "darwin" ? ["/private/tmp"] : []),
      ...HOME_WRITE_PATHS.map((entry) => path.join(this.home, entry)),
      ...moved,
      ...(this.options.extraWritePaths ?? []),
    ]);
    const policy: SandboxPolicy = {
      filesystem: {
        denyRead: [...HOME_DENY_READ.map((entry) => path.join(this.home, entry)), this.options.dataDir],
        // allowRead wins over denyRead, which is how the worktrees stay visible.
        allowRead: unique([workdir, cwd, ...moved.filter((entry) => inside(entry, this.options.dataDir))]),
        allowWrite,
        // A worktree commits into the main repository, whose hooks and config
        // run as the person the next time they use git there.
        denyWrite: gitDirs.flatMap((dir) => [path.join(dir, "hooks"), path.join(dir, "config")]),
      },
      network: this.network(),
      allowPty: true,
    };
    return policy;
  }

  private network(): SandboxPolicy["network"] {
    return this.options.allowedDomains ? { allowedDomains: [...this.options.allowedDomains], deniedDomains: [] } : {};
  }

  private runtime(): Promise<SandboxRuntime> {
    this.ready ??= this.start().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  private async start(): Promise<SandboxRuntime> {
    const runtime = this.options.runtime ?? (await loadRuntime());
    if (!runtime.isSupportedPlatform()) {
      throw new Error("The agent sandbox is not available on this operating system. Choose another sandbox in Settings.");
    }
    const { errors } = runtime.checkDependencies();
    if (errors.length > 0) {
      throw new Error(`The agent sandbox cannot start: ${errors.join("; ")}. Install what is missing, or choose another sandbox in Settings.`);
    }
    // Every run passes its own policy; this one only has to deny by default.
    await runtime.initialize({
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
      // Read from this config only; a run's own policy cannot add services.
      network: { ...this.network(), allowMachLookup: this.options.allowedDomains ? [] : [CERTIFICATE_SERVICE] },
    });
    return runtime;
  }
}

/** The settings an operator gives this driver, read the same way by the server and the runner. */
export function sandboxedProcessSettings(env: {
  BENTO_SANDBOX_ALLOWED_DOMAINS?: string | undefined;
  BENTO_SANDBOX_WRITE_PATHS?: string | undefined;
}): Pick<SandboxedProcessOptions, "allowedDomains" | "extraWritePaths"> {
  return {
    ...(env.BENTO_SANDBOX_ALLOWED_DOMAINS === undefined ? {} : { allowedDomains: listOf(env.BENTO_SANDBOX_ALLOWED_DOMAINS, ",") }),
    extraWritePaths: listOf(env.BENTO_SANDBOX_WRITE_PATHS ?? "", path.delimiter),
  };
}

function listOf(value: string, separator: string): string[] {
  return value.split(separator).map((entry) => entry.trim()).filter(Boolean);
}

/** The signing keys are in folders an agent cannot read, so a commit that must be signed fails. */
function withoutCommitSigning(env: NodeJS.ProcessEnv): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const defined = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return {
    ...Object.fromEntries(defined),
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "commit.gpgsign",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
  };
}

async function loadRuntime(): Promise<SandboxRuntime> {
  const module = await import("@anthropic-ai/sandbox-runtime");
  return module.SandboxManager as unknown as SandboxRuntime;
}

/**
 * The `.git` directories the checkouts under these folders commit into. A
 * worktree's `.git` is a file naming a folder inside the main repository's.
 */
export async function commonGitDirs(folders: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const candidates = new Set<string>();
  for (const folder of folders) {
    candidates.add(folder);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) if (entry.isDirectory()) candidates.add(path.join(folder, entry.name));
  }
  for (const candidate of candidates) {
    const marker = await readFile(path.join(candidate, ".git"), "utf8").catch(() => null);
    const gitdir = marker?.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!gitdir) continue;
    const resolved = path.resolve(candidate, gitdir);
    const common = await readFile(path.join(resolved, "commondir"), "utf8").then(
      (text) => path.resolve(resolved, text.trim()),
      () => resolved,
    );
    found.push(common);
  }
  return unique(found);
}

function inside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
