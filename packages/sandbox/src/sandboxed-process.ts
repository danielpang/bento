import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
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
  network: { allowedDomains?: string[]; deniedDomains?: string[]; allowMachLookup?: string[]; allowUnixSockets?: string[] };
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
  /** Whether the login Keychain has an item of this name. Never on Linux. */
  keychainHas?: (service: string) => Promise<boolean>;
}

/** Where the agent CLIs keep sessions and logins, and where package managers cache. */
const HOME_WRITE_PATHS = [
  ".claude",
  ".codex",
  ".pi",
  ".cursor",
  ".gemini",
  ".fx",
  ".config/poolside",
  "Library/Application Support/poolside",
  ".local/share/opencode",
  ".local/state/opencode",
  ".cache",
  ".bun/install/cache",
  ".local/share/pnpm/store",
  "Library/pnpm/store",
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

/**
 * Where container engines keep their control sockets. One connection there
 * starts a container with the whole disk mounted, which is the way out of
 * any sandbox on the same machine.
 */
const CONTAINER_HOMES = [".docker", ".orbstack", ".colima", ".lima", ".rd", "Library/Containers/com.docker.docker"];
const CONTAINER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock", "/run/containerd", "/run/podman"];

/** Credential stores no agent needs: Bento pushes and opens pull requests itself. */
const HOME_DENY_READ = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".azure",
  ".config/gcloud",
  ".netrc",
  // Bento's own folders, wherever this server's data folder is.
  ".bento",
  ".bento-native",
  ...CONTAINER_HOMES,
];

/**
 * What each CLI runs or obeys the next time the person starts it outside a
 * sandbox: settings, hooks, plugins, extensions, commands, standing prompts.
 * Where `state` is given, anything already in the folder that it does not
 * match is read only too, so a settings file this list has not heard of is
 * not left open.
 */
interface ToolHome {
  folder: string;
  /** The variable that moves the folder. */
  variable?: string;
  settings: readonly string[];
  state?: RegExp;
}

const TOOL_HOMES: readonly ToolHome[] = [
  {
    folder: ".claude",
    variable: "CLAUDE_CONFIG_DIR",
    settings: [
      "settings.json", "settings.local.json", ".claude.json", "CLAUDE.md", "keybindings.json", "remote-settings.json",
      "hooks", "commands", "agents", "skills", "plugins", "rules", "output-styles", "workflows",
      // Files here are read into the shell of every session, sandboxed or not.
      "shell-snapshots", "session-env",
    ],
    state: /^(projects|sessions|todos|tasks|teams|file-history|paste-cache|plans|debug|cache|statsig|telemetry|uploads|backups|state|ide|logs|history\.jsonl.*|stats-cache\.json.*|\.credentials\.json.*|mcp-needs-auth-cache\.json|security_warnings_state.*|\.last-.*)$/,
  },
  {
    folder: ".codex",
    variable: "CODEX_HOME",
    settings: ["config.toml", "hooks.json", "hooks", "prompts", "skills", "rules", "plugins", "agents", "packages", "automations", "AGENTS.md", "AGENTS.override.md", "shell_snapshots"],
    state: /^(.*\.sqlite.*|.*\.lock|.*-locks|sessions|archived_sessions|session_index\.jsonl|history\.jsonl|auth\.json|models_cache\.json|version\.json|installation_id|logs?|cache|sqlite|\.?tmp|attachments|generated_images|turn-diff-snapshots|memories)$/,
  },
  {
    folder: ".pi/agent",
    variable: "PI_CODING_AGENT_DIR",
    settings: ["settings.json", "models.json", "mcp.json", "keybindings.json", "extensions", "skills", "prompts", "themes", "tools", "bin", "npm", "git", "AGENTS.md", "CLAUDE.md", "SYSTEM.md", "APPEND_SYSTEM.md"],
    state: /^(sessions|auth\.json.*|mcp-auth\.json|models-store\.json.*|.*\.lock|.*\.log)$/,
  },
  { folder: ".cursor", settings: ["mcp.json", "hooks.json", "cli-config.json", "argv.json", "hooks", "rules", "commands", "extensions", "agents", "skills", "skills-cursor", "plugins", "sandbox-policies"] },
  { folder: ".gemini", settings: ["settings.json", "trustedFolders.json", ".env", "GEMINI.md", "AGENTS.md", "config", "extensions", "commands", "hooks", "skills", "agents", "policies"] },
  { folder: ".fx", settings: ["settings.json", "mcp.json", "AGENTS.md", "skills", "hooks", "plugins", "commands", "agents"] },
  { folder: ".config/poolside", settings: ["settings.yaml", "settings.yaml.backup", "skills", "hooks", "plugins"] },
  // Programs a tool downloads once and then runs from its cache.
  { folder: ".local/share/opencode", settings: ["bin", "plugin", "plugins"] },
  { folder: ".cache", settings: ["codex-runtimes", "node", "puppeteer", "ms-playwright", "opencode/bin", "opencode/node_modules", "opencode/packages"] },
  { folder: "Library/Caches", settings: ["ms-playwright"] },
];

const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

/** Reads no secret. Only `security`'s own "not found" counts as absent. */
async function keychainHas(service: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  return new Promise((resolve) => {
    execFile("security", ["find-generic-password", "-s", service], (error) => resolve(error?.code !== 44));
  });
}

export const SIGN_URL_ENV = "BENTO_COMMIT_SIGN_URL";
export const SIGN_AUTH_ENV = "BENTO_COMMIT_SIGN_AUTH";
const SIGNER = ".cache/bento-sandbox/sign-commit";
/** Called as ssh-keygen is: -Y sign -n git -f <key> [-U] <file>, the signature left in <file>.sig. */
const SIGNER_SCRIPT = `#!/bin/sh
[ "$1" = "-Y" ] && [ "$2" = "sign" ] || exit 1
for file; do :; done
exec curl -sS --fail --max-time 20 -H "Authorization: $${SIGN_AUTH_ENV}" -H "Content-Type: application/octet-stream" --data-binary "@$file" -o "$file.sig" "$${SIGN_URL_ENV}"
`;

/** npx runs what it finds in npm's cache, so agents keep one apart from the person's. */
const NPM_CACHE = ".cache/bento-sandbox/npm";

/**
 * Variables that move an agent's home, so the folder they name must be
 * writable too. Not OPENCODE_CONFIG_DIR: that folder holds only settings.
 */
const HOME_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "BENTO_PI_HOME"];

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
    const signer = await this.signer(opts?.env);
    const policy = await this.policyFor(handle.workdir, cwd, opts?.env);
    // `exec` so a cancel's signal reaches the sandbox, not a shell in front of it.
    const wrapped = await runtime.wrapWithSandbox(`exec ${argv.map(shellQuote).join(" ")}`, undefined, policy);
    yield* super.exec(handle, ["/bin/sh", "-c", `exec ${wrapped}`], {
      ...opts,
      env: gitSigning({ ...process.env, npm_config_cache: path.join(this.home, NPM_CACHE), ...opts?.env }, signer),
    });
  }

  /**
   * The program git signs with when the server offered to sign: it posts the
   * commit to the server, which holds the key. Not on a confined network,
   * which cannot reach the server.
   */
  private async signer(env: Record<string, string> | undefined): Promise<string | null> {
    if (this.options.allowedDomains || !env?.[SIGN_URL_ENV] || !env[SIGN_AUTH_ENV]) return null;
    const program = path.join(this.home, SIGNER);
    const folder = path.dirname(program);
    await mkdir(folder, { recursive: true });
    // An agent can write here, so a link it left must never be written through.
    const [real, home] = await Promise.all([realpath(folder), realpath(this.home)]);
    if (real !== path.join(home, path.dirname(SIGNER))) return null;
    const entry = await lstat(program).catch(() => null);
    if (!entry?.isFile() || (await readFile(program, "utf8")) !== SIGNER_SCRIPT) {
      const draft = `${program}.${randomUUID()}`;
      await writeFile(draft, SIGNER_SCRIPT, { mode: 0o755, flag: "wx" });
      await rename(draft, program);
    }
    return program;
  }

  /** What one run may read and write. Exposed for tests and for saying it in a transcript. */
  async policyFor(workdir: string, cwd: string, env: Record<string, string> | undefined): Promise<SandboxPolicy> {
    const tmp = path.join(os.tmpdir(), "claude");
    await mkdir(tmp, { recursive: true }).catch(() => {});
    const checkouts = await gitCheckouts([workdir, cwd]);
    const gitDirs = unique(checkouts.map((checkout) => checkout.common));
    const moved = HOME_VARIABLES.map((name) => env?.[name] ?? process.env[name])
      .filter((value): value is string => Boolean(value))
      .map((value) => this.expand(value));
    const runtimeDir = env?.XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR;
    const agentSocket = env?.SSH_AUTH_SOCK ?? process.env.SSH_AUTH_SOCK;
    const sockets = [
      ...CONTAINER_SOCKETS,
      ...(runtimeDir ? [path.join(runtimeDir, "docker.sock"), path.join(runtimeDir, "podman")] : []),
      // The key agent signs for whoever connects, which is the keys by another door.
      ...(agentSocket ? [agentSocket] : []),
    ];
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
        denyRead: unique([...HOME_DENY_READ.map((entry) => path.join(this.home, entry)), ...sockets, this.options.dataDir]),
        // allowRead wins over denyRead, which is how the worktrees stay visible.
        allowRead: unique([workdir, cwd, ...moved.filter((entry) => inside(entry, this.options.dataDir))]),
        allowWrite,
        denyWrite: unique([
          ...(await gitDenyWrite(checkouts)),
          ...sockets,
          ...(await this.toolSettings(env)),
          ...(await this.claudeLoginFiles(env)),
          ...((await isFile(path.join(this.home, SIGNER))) ? [path.join(this.home, SIGNER)] : []),
        ]),
      },
      // /tmp/claude is the TMPDIR the runtime gives every command.
      network: { ...this.network(), allowUnixSockets: [workdir, "/tmp/claude", tmp] },
      allowPty: true,
    };
    return policy;
  }

  /** Every tool's settings, in its usual folder and in the one its variable names. */
  private async toolSettings(env: Record<string, string> | undefined): Promise<string[]> {
    const denied: string[] = [path.join(this.home, ".claude.json")];
    for (const tool of TOOL_HOMES) {
      const moved = tool.variable ? (env?.[tool.variable] ?? process.env[tool.variable]) : undefined;
      const folders = [path.join(this.home, tool.folder)];
      // Bento makes a home under /tmp for a connected account and writes its settings there itself.
      if (moved && !moved.startsWith("/tmp/bento-")) folders.push(this.expand(moved));
      for (const folder of folders) {
        denied.push(...tool.settings.map((name) => path.join(folder, name)));
        const state = tool.state;
        if (!state) continue;
        const names = await readdir(folder).catch(() => [] as string[]);
        denied.push(...names.filter((name) => !state.test(name)).map((name) => path.join(folder, name)));
      }
    }
    return denied;
  }

  /**
   * The Keychain is closed in here, so where it holds Claude Code's login a
   * save would fall back to a plain text file, and a renewal could replace a
   * refresh token and then lose it. Without the lock file it renews nothing;
   * the server renews outside.
   */
  private async claudeLoginFiles(env: Record<string, string> | undefined): Promise<string[]> {
    const moved = env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR;
    const homes = [{ folder: path.join(this.home, ".claude"), service: CLAUDE_KEYCHAIN_SERVICE }];
    if (moved && !moved.startsWith("/tmp/bento-")) {
      const suffix = createHash("sha256").update(moved.normalize("NFC")).digest("hex").slice(0, 8);
      homes.push({ folder: this.expand(moved), service: `${CLAUDE_KEYCHAIN_SERVICE}-${suffix}` });
    }
    const has = this.options.keychainHas ?? keychainHas;
    const held = await Promise.all(homes.map(({ service }) => has(service)));
    return homes
      .filter((_, index) => held[index])
      .flatMap(({ folder }) => [".credentials.json", ".credentials.json*", ".oauth_refresh.lock"].map((name) => path.join(folder, name)));
  }

  private expand(folder: string): string {
    return folder === "~" || folder.startsWith("~/") ? path.join(this.home, folder.slice(1)) : folder;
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

/** The signing keys and the key agent are out of an agent's reach, so a commit that must be signed fails. */
function gitSigning(env: NodeJS.ProcessEnv, signer: string | null): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const defined = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const settings = Object.entries(signer ? { "gpg.format": "ssh", "gpg.ssh.program": signer } : { "commit.gpgsign": "false" });
  return {
    ...Object.fromEntries(defined.filter(([name]) => name !== "SSH_AUTH_SOCK")),
    GIT_CONFIG_COUNT: String(count + settings.length),
    ...Object.fromEntries(
      settings.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${count + index}`, key],
        [`GIT_CONFIG_VALUE_${count + index}`, value],
      ]),
    ),
  };
}

/**
 * An open network on macOS includes every Unix socket: Docker's, the key
 * agent's, tmux's, each a way to have something outside run a command. A
 * denied read does not stop a connect, and the runtime has no setting for
 * this, so its profile gets the rule. Name lookup is a socket as well.
 */
export function withoutOutsideSockets(wrapped: string, folders: readonly string[]): string {
  const open = "\n(allow network*)\n";
  const quote = wrapped.match(/sandbox-exec -p (['"])/)?.[1];
  const at = wrapped.indexOf(open);
  if (!quote || at < 0) throw new Error("The agent sandbox changed its macOS profile, so Bento cannot close outside sockets.");
  const own = unique(folders.flatMap((folder) => [folder, folder.replace(/^\/(tmp|var)\//, "/private/$1/")]));
  // One filter each: a socket filter reads only the first path it is given.
  const allowed = own.map((folder) => `(remote unix-socket (subpath ${JSON.stringify(folder)}))`).join(" ");
  const rules =
    "(deny network-outbound (remote unix-socket))\n" +
    `(allow network-outbound ${allowed} (literal "/private/var/run/mDNSResponder"))\n`;
  const quoted = quote === "'" ? rules.replaceAll("'", "'\\''") : rules.replace(/["\\$`]/g, "\\$&");
  const end = at + open.length;
  return wrapped.slice(0, end) + quoted + wrapped.slice(end);
}

async function loadRuntime(): Promise<SandboxRuntime> {
  const module = await import("@anthropic-ai/sandbox-runtime");
  const runtime = module.SandboxManager as unknown as SandboxRuntime;
  return {
    initialize: (config) => runtime.initialize(config),
    checkDependencies: () => runtime.checkDependencies(),
    isSupportedPlatform: () => runtime.isSupportedPlatform(),
    wrapWithSandbox: async (command, shell, policy) => {
      const wrapped = await runtime.wrapWithSandbox(command, shell, policy);
      // With a host list the runtime closes every socket itself.
      const open = process.platform === "darwin" && !policy?.network?.allowedDomains;
      return open ? withoutOutsideSockets(wrapped, policy?.network?.allowUnixSockets ?? []) : wrapped;
    },
  };
}

interface GitCheckout {
  /** The worktree's `.git` file. */
  marker: string;
  /** The worktree's own folder inside the repository's `.git`. */
  gitdir: string;
  /** The repository's `.git`, where a worktree's commits are written. */
  common: string;
}

/**
 * The worktrees under these folders. The `.git` file is the agent's to
 * rewrite, so one counts only when the folder it names is a real worktree
 * entry of a real repository that names this checkout back; otherwise an
 * agent could point it at any folder and be given that folder to write.
 */
export async function gitCheckouts(folders: readonly string[]): Promise<GitCheckout[]> {
  const found: GitCheckout[] = [];
  const candidates = new Set<string>();
  for (const folder of folders) {
    candidates.add(folder);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) if (entry.isDirectory()) candidates.add(path.join(folder, entry.name));
  }
  for (const candidate of candidates) {
    const marker = path.join(candidate, ".git");
    if (!(await lstat(marker).then((stats) => stats.isFile(), () => false))) continue;
    const named = (await readFile(marker, "utf8").catch(() => "")).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!named) continue;
    const gitdir = path.resolve(candidate, named);
    if (path.basename(path.dirname(gitdir)) !== "worktrees") continue;
    const common = path.dirname(path.dirname(gitdir));
    const back = await readFile(path.join(gitdir, "gitdir"), "utf8").then((text) => text.trim(), () => null);
    if (back === null || !(await sameFile(back, marker))) continue;
    const repository =
      (await stat(path.join(common, "HEAD")).then((stats) => stats.isFile(), () => false)) &&
      (await stat(path.join(common, "objects")).then((stats) => stats.isDirectory(), () => false));
    if (repository) found.push({ marker, gitdir, common });
  }
  return found;
}

/** The `.git` directories the checkouts under these folders commit into. */
export async function commonGitDirs(folders: readonly string[]): Promise<string[]> {
  return unique((await gitCheckouts(folders)).map((checkout) => checkout.common));
}

/**
 * What in a repository runs as the person the next time git is used there, or
 * says where a worktree is: hooks and config (a submodule's too), and the
 * files that tie each worktree to its checkout.
 */
async function gitDenyWrite(checkouts: readonly GitCheckout[]): Promise<string[]> {
  const denied: string[] = [];
  for (const common of unique(checkouts.map((checkout) => checkout.common))) {
    // A worktree has its own HEAD, index and submodules; these are the person's checkout's.
    denied.push(...gitSettings(common), path.join(common, "HEAD"), path.join(common, "index"), path.join(common, "modules"));
    const own = new Set(checkouts.map((checkout) => checkout.gitdir));
    for (const name of await folderNames(path.join(common, "worktrees"))) {
      const gitdir = path.join(common, "worktrees", name);
      if (!own.has(gitdir)) {
        denied.push(gitdir);
        continue;
      }
      denied.push(path.join(gitdir, "gitdir"), path.join(gitdir, "commondir"), path.join(gitdir, "config.worktree"));
      for (const module of await moduleDirs(path.join(gitdir, "modules"))) denied.push(...gitSettings(module));
    }
  }
  for (const checkout of checkouts) denied.push(checkout.marker);
  return denied;
}

function gitSettings(dir: string): string[] {
  return [path.join(dir, "hooks"), path.join(dir, "config"), path.join(dir, "config.worktree")];
}

/** Submodule git directories, which nest under `modules` of their parent's. */
async function moduleDirs(root: string, depth = 0): Promise<string[]> {
  const found: string[] = [];
  if (depth > 4) return found;
  for (const name of await folderNames(root)) {
    const dir = path.join(root, name);
    if (await stat(path.join(dir, "HEAD")).then(() => true, () => false)) {
      found.push(dir, ...(await moduleDirs(path.join(dir, "modules"), depth + 1)));
    } else {
      found.push(...(await moduleDirs(dir, depth + 1)));
    }
  }
  return found.filter((dir) => path.basename(dir) !== "modules");
}

async function folderNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return left !== null && left === right;
}

function inside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function isFile(target: string): Promise<boolean> {
  return stat(target).then((entry) => entry.isFile(), () => false);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
