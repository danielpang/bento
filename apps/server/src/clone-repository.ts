import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { remoteParts, repositoryKey } from "./repository-identity.js";

const run = promisify(execFile);

/**
 * Clones a repository into the server's own data folder, for a client that
 * wants a project on a machine where no checkout exists yet. Local mode only:
 * the clone uses this machine's git credentials, and the result is a path the
 * project routes then take as if it had been typed.
 */

export type CloneStatus = "cloning" | "done" | "failed";

export interface CloneJob {
  id: string;
  url: string;
  /** The directory name under `repos/`, and the repository's name by default. */
  name: string;
  status: CloneStatus;
  /** Git's own words for the step it is on, such as "Receiving objects". */
  phase: string | null;
  percent: number | null;
  /** Set once done. */
  path: string | null;
  /** Git's last words when it failed. */
  error: string | null;
  /** An earlier clone of the same remote was already there. */
  reused: boolean;
}

const MAX_URL = 1000;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const USER = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const REPO_PATH = /^[A-Za-z0-9._~/+@-]+$/;
const NAME = /^[a-zA-Z0-9._-]+$/;

/**
 * An https or ssh remote, or the reason it is refused. Anything git could
 * read as an option, a local path, `file://`, or a transport helper
 * (`ext::`, `fd::`) is refused, since the URL comes from a client.
 */
export function validateCloneUrl(input: string): { url: string } | { error: string } {
  const url = input.trim();
  const refuse = { error: "Use the repository's https or ssh address, such as https://github.com/acme/app.git or git@github.com:acme/app.git." };
  if (!url || url.length > MAX_URL) return refuse;
  if (/[\s\x00-\x1f\x7f]/.test(url) || url.startsWith("-") || url.includes("::")) return refuse;
  const parts = url.includes("://") ? remoteParts(url) : scpParts(url);
  if (!parts) return refuse;
  if (parts.scheme !== "https" && parts.scheme !== "ssh") return refuse;
  // A one letter host is a drive to git on Windows.
  if (!HOST.test(parts.host) || parts.host.length < 2) return refuse;
  if (parts.port !== null && !(Number(parts.port) >= 1 && Number(parts.port) <= 65535)) return refuse;
  if (parts.user !== null) {
    if (parts.scheme === "https") {
      return { error: "Leave the user name and token out of the address. The machine clones with its own git credentials." };
    }
    if (!USER.test(parts.user)) return refuse;
  }
  const repoPath = parts.path.replace(/^\/+/, "");
  if (!repoPath || repoPath.startsWith("-") || !REPO_PATH.test(repoPath)) return refuse;
  if (repoPath.split("/").some((segment) => segment === "..")) return refuse;
  return { url };
}

function scpParts(url: string): ReturnType<typeof remoteParts> {
  const match = url.match(/^(?:([^@/:]+)@)?([^@/:]+):([^:].*)$/);
  if (!match) return null;
  return { scheme: "ssh", user: match[1] ?? null, host: match[2]!.toLowerCase(), port: null, path: match[3]! };
}

/** The folder a remote clones into: the name asked for, or the last part of its path. */
export function cloneDirName(url: string, requested?: string | null): string {
  if (requested && NAME.test(requested) && !/^\.+$/.test(requested)) return requested;
  const last = url.replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop() ?? "";
  const cleaned = last.replace(/[^a-zA-Z0-9._-]/g, "-");
  return !cleaned || /^\.+$/.test(cleaned) ? "repo" : cleaned;
}

export interface CloneOptions {
  /**
   * Extra `-c` settings for git. A test points an https address at a local
   * bare repository with `url.<file>.insteadOf` here; nothing outside a
   * test sets it, and the address is validated before it applies.
   */
  gitConfig?: string[];
  /** The longest a clone may run. */
  timeoutMs?: number;
  /** The longest git may say nothing before the clone is stopped. */
  quietMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_QUIET_MS = 2 * 60_000;
const KEEP_FINISHED_MS = 60 * 60_000;

export class CloneJobs {
  private jobs = new Map<string, { job: CloneJob; key: string | null; finishedAt: number | null }>();

  constructor(
    private readonly dataDir: string,
    private readonly options: CloneOptions = {},
  ) {}

  get(id: string): CloneJob | undefined {
    return this.jobs.get(id)?.job;
  }

  /** Starts a clone, or answers with the one already cloning that remote. */
  async start(url: string, requestedName?: string | null): Promise<CloneJob> {
    this.prune();
    const key = repositoryKey(url);
    for (const entry of this.jobs.values()) {
      if (entry.job.status === "cloning" && key !== null && entry.key === key) return entry.job;
    }
    const root = path.join(this.dataDir, "repos");
    await mkdir(root, { recursive: true });
    const base = cloneDirName(url, requestedName);
    const busy = new Set([...this.jobs.values()].filter((e) => e.job.status === "cloning").map((e) => e.job.name));
    const id = randomUUID();
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (busy.has(name)) continue;
      const target = path.join(root, name);
      if (await exists(target)) {
        if (key !== null && (await originKey(target)) === key) {
          const job: CloneJob = { id, url, name, status: "done", phase: null, percent: 100, path: target, error: null, reused: true };
          this.jobs.set(id, { job, key, finishedAt: Date.now() });
          return job;
        }
        continue;
      }
      const job: CloneJob = { id, url, name, status: "cloning", phase: null, percent: null, path: null, error: null, reused: false };
      const entry = { job, key, finishedAt: null as number | null };
      this.jobs.set(id, entry);
      void this.clone(job, path.join(root, `.cloning-${id}`), target).finally(() => {
        entry.finishedAt = Date.now();
      });
      return job;
    }
  }

  private async clone(job: CloneJob, partial: string, target: string): Promise<void> {
    const config = [
      // Only https and ssh, whatever a gitconfig's insteadOf says.
      "protocol.allow=never",
      "protocol.https.allow=always",
      "protocol.ssh.allow=always",
      ...(this.options.gitConfig ?? []),
    ].flatMap((setting) => ["-c", setting]);
    const args = [...config, "clone", "--progress", "--no-recurse-submodules", "--", job.url, partial];
    const outcome = await runGit(args, this.options, (phase, percent) => {
      job.phase = phase;
      job.percent = percent;
    });
    let failure = outcome.ok ? null : outcome.error;
    if (outcome.ok) {
      try {
        await rename(partial, target);
        job.path = target;
        job.status = "done";
        job.percent = 100;
        return;
      } catch (error) {
        failure = `The clone finished but could not be moved into place: ${(error as Error).message}`;
      }
    }
    await rm(partial, { recursive: true, force: true }).catch(() => {});
    job.status = "failed";
    job.error = failure;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, entry] of this.jobs) {
      if (entry.finishedAt !== null && now - entry.finishedAt > KEEP_FINISHED_MS) this.jobs.delete(id);
    }
  }
}

const PROGRESS = /^(?:remote:\s*)?([A-Za-z][A-Za-z ]+):\s+(\d{1,3})%/;

/** Git with no way to ask anyone anything, so a missing credential fails at once in git's words. */
function runGit(
  args: string[],
  options: CloneOptions,
  onProgress: (phase: string, percent: number) => void,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
  };
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new";
  }
  return new Promise((resolve) => {
    const child = spawn("git", args, { env, stdio: ["ignore", "ignore", "pipe"] });
    const said: string[] = [];
    let stopped: string | null = null;
    let buffer = "";
    const stop = (why: string) => {
      stopped = why;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    const total = setTimeout(
      () => stop(`The clone took longer than ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 60_000)} minutes and was stopped.`),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    let quiet: NodeJS.Timeout;
    const hush = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => stop("Git said nothing for two minutes, so the clone was stopped."), options.quietMs ?? DEFAULT_QUIET_MS);
    };
    hush();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      hush();
      buffer += chunk;
      const lines = buffer.split(/[\r\n]/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        const progress = text.match(PROGRESS);
        if (progress) onProgress(progress[1]!.trim(), Math.min(100, Number(progress[2])));
        else if (!text.startsWith("Cloning into")) said.push(text);
      }
      if (said.length > 20) said.splice(0, said.length - 20);
    });
    child.on("error", (error) => {
      clearTimeout(total);
      clearTimeout(quiet);
      resolve({ ok: false, error: `Could not run git: ${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(total);
      clearTimeout(quiet);
      if (buffer.trim() && !PROGRESS.test(buffer.trim())) said.push(buffer.trim());
      if (code === 0 && !stopped) return resolve({ ok: true });
      if (stopped) return resolve({ ok: false, error: stopped });
      const words = said.slice(-6).join(" ");
      resolve({ ok: false, error: cloneFailureWords(words) || `git clone exited with code ${code}.` });
    });
  });
}

/** Git's refusal in words a person can act on, when it is one of the common ones. */
export function cloneFailureWords(said: string): string {
  if (/could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey|Host key verification failed/i.test(said)) {
    return "This machine has no git credentials that can read the repository. Check the address, then give the machine access: sign in with gh auth login, or add its SSH key to your git host.";
  }
  if (/Repository not found|repository '.*' not found|does not appear to be a git repository/i.test(said)) {
    return "The repository was not found from this machine. Check the address, and that the machine's git account can see it.";
  }
  if (/Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable/i.test(said)) {
    return "This machine could not reach the repository's host. Check its network, then try again.";
  }
  return said;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function originKey(checkout: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", checkout, "remote", "get-url", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 10_000,
    });
    return repositoryKey(stdout.trim());
  } catch {
    return null;
  }
}
