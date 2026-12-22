import { WORKSPACE_ARTIFACT_DIR } from "@bento/core";
import { APIError, ExecError, FilesystemError, SpritesClient, type Sprite, type SpriteCommand } from "@fly/sprites";
import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_BINARIES,
  agentToolchainScript,
  toolchainCheck,
  toolchainCheckScript,
  toolchainMissing,
} from "./agent-toolchain.js";
import {
  collectExec,
  execTimeoutMessage,
  isExecTimeout,
  type ExecChunk,
  type ExecOptions,
  type ProvisionSpec,
  type RepositoryBundle,
  type RepositoryExportOptions,
  type RepositoryImportOptions,
  type RepositoryImportOutcome,
  type SandboxDriver,
  type SandboxHandle,
  ProvisionFailure,
  checkoutScriptBlame,
  reportProvisionPhase,
  reportToolchainMissing,
  type SandboxNeverStarted,
  type ProvisionBlame,
  type ProvisionPhase,
} from "./driver.js";
import { holdSpriteAwake } from "./keep-awake.js";
import { shellQuote } from "./shell.js";
import { checkoutStepFailure, checkoutSteps, type CheckoutStep } from "./checkout-steps.js";

/**
 * Exported so the real-sprite test can delete the machine by name even when
 * provisioning threw halfway.
 */
export function spriteName(workspaceKey: string): string {
  return `bento-${workspaceKey}`;
}

/**
 * Only "no such sprite" means gone. Any other lookup failure throws, because
 * a wrong "gone" is a machine billed with nobody looking for it.
 */
export async function spriteExists(client: SpritesClient, name: string): Promise<boolean> {
  try {
    await client.getSprite(name);
    return true;
  } catch (err) {
    if (err instanceof APIError && err.statusCode === 404) return false;
    // Not every path through the SDK builds an APIError, and a 404 is
    // still a 404 when it arrives as an ordinary Error.
    if (err instanceof APIError && err.statusCode !== undefined) throw err;
    if (/\b404\b|not found/i.test(String(err))) return false;
    throw err;
  }
}

/**
 * Waits between lookups the Sprites API aborted: three tries, then the error
 * propagates. For the short control-plane client only, since retrying the
 * driver's fifteen minute client would park a reaper for most of an hour.
 */
export const SPRITE_LOOKUP_RETRY_DELAYS_MS = [2_000, 8_000];

/** A timeout is still not "gone": after the delays, the error reaches the caller. */
export async function spriteExistsWithRetry(
  client: SpritesClient,
  name: string,
  onRetry?: (err: unknown) => void,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await spriteExists(client, name);
    } catch (err) {
      const delay = SPRITE_LOOKUP_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !spriteLookupIsRetriable(err)) throw err;
      try {
        onRetry?.(err);
      } catch {
        // A progress line must not replace the lookup error.
      }
      await sleep(delay, true);
    }
  }
}

/**
 * Waits after a transient control-plane failure while acquiring a machine:
 * four tries. A lookup confirming a failed create made nothing spends one
 * too.
 */
export const SPRITE_ACQUIRE_RETRY_DELAYS_MS = [2_000, 8_000, 20_000];

/**
 * Rate limit waits, separate from the budget above: the limit is ten creates
 * a minute per account and the API says when the next is accepted, so short
 * waits spent on a 500 must not cancel it.
 */
export const SPRITE_ACQUIRE_RATE_LIMIT_WAITS = 2;

/** A hinted retry-after longer than this is a reason to stop, not to wait. */
const SPRITE_ACQUIRE_RATE_LIMIT_CAP_MS = 90_000;

/**
 * Shorter than the acquire ladder, because a delete has someone waiting. A
 * 404 is "already gone"; a 4xx other than 408 or 429 is answered once.
 */
export const SPRITE_DESTROY_RETRY_DELAYS_MS = [2_000, 8_000];

/**
 * A 404 and a 4xx other than 408 or 429 are answers. A 500 is not:
 * createSprite has returned one (sometimes an HTML page) for a machine it did
 * create. Nor is the SDK's `Network error:` wrapper.
 */
function spriteControlIsRetriable(err: unknown): boolean {
  if (err instanceof APIError) {
    const status = err.statusCode;
    if (status === 408 || status === 429 || err.errorCode === "name_being_deleted" ||
      (status !== undefined && status >= 500 && status <= 599)) return true;
    return /temporarily unavailable|please retry|internal server error/i.test(err.message);
  }
  if (!(err instanceof Error)) return false;
  if (/^Network error: /.test(err.message)) {
    return /aborted due to timeout|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(err.message);
  }
  return /Failed to (?:create|get) sprite \(status (?:408|429|5\d\d)\)/.test(err.message);
}

function isSpriteRateLimit(err: unknown): boolean {
  return err instanceof APIError && err.isRateLimitError();
}

/**
 * For alerts. `capacity` is the account's concurrent sprite limit, a 429 told
 * from `rate_limited` (ten creates a minute, clears by itself) by its error
 * code. `control_plane` is Fly not answering (5xx, 408, a dropped
 * connection).
 */
export type SandboxErrorKind = "capacity" | "rate_limited" | "control_plane" | "other";

export function sandboxErrorKind(err: unknown): SandboxErrorKind {
  if (err instanceof APIError) {
    if (err.isConcurrentLimitExceeded() || err.errorCode === "org_limit_exceeded") return "capacity";
    if (err.isRateLimitError()) return "rate_limited";
  }
  if (err instanceof Error && /\(status 429\)/.test(err.message)) {
    return /concurrent_sprite_limit_exceeded/.test(err.message) ? "capacity" : "rate_limited";
  }
  return spriteControlIsRetriable(err) ? "control_plane" : "other";
}

/**
 * Undefined when no try is left. A rate limit draws on its own budget and
 * waits as long as the API asked.
 */
function spriteAcquireDelay(err: unknown, failureIndex: number, rateLimitIndex: number): number | undefined {
  if (!spriteControlIsRetriable(err)) return undefined;
  if (isSpriteRateLimit(err)) {
    if (rateLimitIndex >= SPRITE_ACQUIRE_RATE_LIMIT_WAITS) return undefined;
    const hinted = ((err as APIError).getRetryAfterSeconds() ?? 60) * 1000;
    return Math.min(Math.max(hinted, 1_000), SPRITE_ACQUIRE_RATE_LIMIT_CAP_MS);
  }
  return SPRITE_ACQUIRE_RETRY_DELAYS_MS[failureIndex];
}

/** A create that lost a race with a sprite that is already there. */
function isSpriteConflict(err: unknown): boolean {
  if (err instanceof APIError) return err.statusCode === 409 && err.errorCode !== "name_being_deleted";
  return err instanceof Error && /\(status 409\)|already exists/i.test(err.message);
}

/**
 * The SDK wraps a failed fetch or abort as an Error `Network error:
 * <message>`. An APIError carries a status and is answered once.
 */
function spriteLookupIsRetriable(err: unknown): boolean {
  return (
    err instanceof Error &&
    /^Network error: /.test(err.message) &&
    /aborted due to timeout|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(err.message)
  );
}

/**
 * `retries` counts failed lookups. `recovered`: a later lookup saw the
 * sprite. `addressed_by_name`: every lookup said missing, so the command went
 * on by name. `failed`: the lookup gave up.
 */
export interface SpriteLookupRetry {
  name: string;
  retries: number;
  outcome: "recovered" | "addressed_by_name" | "failed";
  reason: "not_found" | "transient" | "mixed";
}

/**
 * Whether an exec failed in the WebSocket upgrade, before the command ran.
 * undici reports every failed upgrade (a 503, a dropped connection) as
 * "Received network error or non-101 status code". "The sandbox is missing"
 * is final and not one of these.
 */
export function execHandshakeIsRetriable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const message = err.message;
  if (/sprite not found/i.test(message)) return false;
  if (/Received network error or non-101 status code/i.test(message)) return true;
  if (/WebSocket closed before open/i.test(message)) return true;
  return (
    /^WebSocket error: /.test(message) &&
    /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|connect refused|network error|aborted due to timeout/i.test(
      message,
    )
  );
}

export const SPRITES_2_API_VERSION = "2026-12-01";

export interface SpriteDriverOptions {
  apiVersion?: typeof SPRITES_2_API_VERSION;
  token: string;
  /** Sprite size. Agents are IO heavy rather than CPU heavy. */
  ramMB?: number;
  cpus?: number;
  region?: string;
  workdir?: string;
  /** Request timeout. Long by default, because provisioning installs. */
  timeoutMs?: number;
  /** For watching the info endpoint lag. A throw here is swallowed. */
  onLookupRetry?: (info: SpriteLookupRetry) => void;
}

/**
 * WSCommand emits its -1 sentinel when the socket closes before an exit
 * frame. A real exit is an unsigned byte, so a negative or missing code is a
 * dropped connection, never the script.
 */
function provisionConnectionClosed(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { connectionClosed?: unknown }).connectionClosed === true;
}

/**
 * Acquire, install and cleanup only talk to Fly and installers, so they are
 * the provider's. A checkout git refused is the project's; one that died on
 * the sandbox or its network is still Fly's.
 */
export function spriteBlame(phase: ProvisionPhase, err: unknown): ProvisionBlame {
  if (phase !== "checkout") return "provider";
  if (err instanceof APIError || err instanceof FilesystemError) return "provider";
  if (!(err instanceof Error)) return "provider";
  if (execHandshakeIsRetriable(err) || provisionConnectionClosed(err)) return "provider";
  if (
    /Network error|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted due to timeout|exec connection failed|did not finish within|temporarily unavailable|closed before the provisioning script reported an exit/i.test(
      err.message,
    )
  ) {
    return "provider";
  }
  // The rule every clone driver shares: the project's only when the
  // script exited and git itself said why.
  const { exitCode, stderr } = err as Error & { exitCode?: unknown; stderr?: unknown };
  return checkoutScriptBlame(typeof exitCode === "number" ? exitCode : undefined, typeof stderr === "string" ? stderr : "");
}

/**
 * Fly Sprites: persistent machines that hibernate when idle. One per feature,
 * so checkouts, dependencies and caches survive between stages. No host
 * filesystem, so repositories are cloned inside from
 * ProvisionSpec.repositories.
 */
export class SpriteDriver implements SandboxDriver {
  provider = "sprite" as const;
  readonly persistence = {
    filesystemAfterStop: "preserved",
    hostFailure: "provider-managed",
    processesAfterWake: "provider-dependent",
    outputReplay: "agent-log",
    networkAfterWake: "unsupported",
    hibernation: "provider-managed",
  } as const;
  readonly workspace = "clone" as const;
  /** The price list row, derived from the configured size. */
  get sandboxSize(): string {
    return spriteSize(this.options.cpus ?? 2, this.options.ramMB ?? 4096);
  }
  /** The SDK carries stdin over the exec socket; see feedStdin. */
  supportsStdin = true;
  private client: SpritesClient;
  private workdir: string;

  constructor(private options: SpriteDriverOptions) {
    // Thirty seconds by default, too short for installing CLIs into a fresh
    // sprite.
    this.client = new SpritesClient(options.token, {
      ...(options.apiVersion ? { apiVersion: options.apiVersion } : {}),
      timeout: options.timeoutMs ?? 15 * 60_000,
    });
    this.workdir = options.workdir ?? "/workspace";
  }

  private spriteName(workspaceKey: string): string {
    return spriteName(workspaceKey);
  }

  async provision(spec: ProvisionSpec): Promise<SandboxHandle> {
    const name = this.spriteName(spec.workspaceKey);
    const say = async (message: string, step = false) => {
      await spec.onProgress?.(message, step ? { step: true } : undefined);
    };

    /**
     * Tags every failure with its phase and blame, so the caller asks another
     * provider only for Fly's.
     */
    const tagged = async <T>(phaseName: ProvisionPhase, work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (err) {
        if (err instanceof ProvisionFailure) throw err;
        throw new ProvisionFailure("sprite", phaseName, spriteBlame(phaseName, err), err);
      }
    };
    const phase = async <T>(phaseName: ProvisionPhase, work: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      const result = await tagged(phaseName, work);
      reportProvisionPhase(spec, phaseName, started);
      return result;
    };

    const { sprite, created } = await phase("acquire", () => this.acquireSprite(name, say));
    await spec.onAcquired?.({ externalId: name, provider: "sprite", workdir: this.workdir, createdSandbox: created });
    // One short line per step that does something: no machine name, tool list
    // or timings.
    await say("Starting sandbox.", true);

    const binaries = spec.agentBinaries ?? AGENT_BINARIES;

    /**
     * On a machine that has this run's CLI, the check is the only toolchain
     * round trip. Otherwise it names what is missing.
     */
    const installStarted = performance.now();
    const check = await tagged("install", async () =>
      toolchainCheck(
        (
          await runScript(
            sprite,
            ["# bento-workspace-check", `mkdir -p ${shellQuote(this.workdir)}`, toolchainCheckScript(binaries)].join("\n"),
          )
        ).stdout,
      ),
    );

    /**
     * A sprite is a bare machine, so a missing CLI is installed on the way
     * in: only the one this run spawns.
     */
    const install = async () => {
      await say("Installing tools.", true);
      const toolchain = await runScript(sprite, agentToolchainScript(binaries));

      // A CLI whose installer was unreachable is named in the transcript.
      const missing = toolchainMissing(toolchain.stdout);
      if (missing.length > 0) await reportToolchainMissing(spec, say, { missing, output: toolchain.stderr }, name);
    };
    const installing = (check.ready ? Promise.resolve() : tagged("install", install)).then(() =>
      reportProvisionPhase(spec, "install", installStarted, { installed: !check.ready }),
    );
    /**
     * Side by side only when git and the other base packages are present.
     * Otherwise the script runs a package manager, certificates included,
     * under the clone.
     */
    const alongside = !check.ready && check.git;
    // Awaited below. This only stops an early failure being reported as
    // unhandled.
    installing.catch(() => {});
    if (!alongside) await installing;

    // Repositories live inside the sprite, so clone what is missing and
    // fetch what is already there.
    let mentionedFilesystemRetry = false;
    const sayFilesystemRetry = async () => {
      if (mentionedFilesystemRetry) return;
      mentionedFilesystemRetry = true;
      await say("The sandbox filesystem is temporarily unavailable. Retrying.");
    };
    const checkingOut = phase("checkout", async () => {
    if ((spec.repositories ?? []).some((repo) => repo.cloneUrl || repo.seedBundle)) await say("Preparing repositories.", true);
    for (const repo of spec.repositories ?? []) {
      /*
       * A repository with only a seed (a worker seeded from bundles) must not
       * be skipped.
       */
      if (!repo.cloneUrl && !repo.seedBundle) continue;
      const dir = `${this.workdir}/${repo.name}`;
      const branch = repo.branch ?? "main";
      const baseBranch = repo.baseBranch ?? "main";
      // Each step is judged by itself; see checkoutSteps.
      const runSteps = async (steps: CheckoutStep[]) => {
        for (const step of steps) {
          try {
            await runScript(sprite, step.script);
          } catch (err) {
            throw checkoutStepFailure("sprite", step, err);
          }
        }
      };
      if (repo.seedBundle) {
        const bundlePath = `/tmp/bento-seed-${repo.name}.bundle`;
        const seedBundle = repo.seedBundle;
        const startPath = `/tmp/bento-start-${repo.name}.bundle`;
        // Filesystem calls carry no SDK timeout at all; see callFilesystem.
        await callFilesystem(
          () => sprite.filesystem("/").writeFile(bundlePath, seedBundle),
          `writing the ${repo.name} seed bundle`,
          sayFilesystemRetry,
        );
        if (repo.startBundle) {
          const startData = repo.startBundle.data;
          await callFilesystem(
            () => sprite.filesystem("/").writeFile(startPath, startData),
            `writing the ${repo.name} starting branch`,
            sayFilesystemRetry,
          );
        }
        try {
          /**
           * A swarm worker starts from the swarm's unpushed branch: a second,
           * incremental bundle fetched after the seed that holds its
           * prerequisite.
           */
          await runSteps(
            checkoutSteps({
              dir,
              cloneUrl: repo.cloneUrl,
              branch,
              baseBranch,
              seed: {
                bundlePath,
                start: repo.startBundle ? { bundlePath: startPath, branch: repo.startBundle.branch } : undefined,
              },
            }),
          );
        } finally {
          await callFilesystem(
            () => removeSpriteFile(sprite, bundlePath),
            "removing the seed bundle",
            sayFilesystemRetry,
          ).catch(() => {});
          if (repo.startBundle) {
            await callFilesystem(
              () => removeSpriteFile(sprite, startPath),
              "removing the starting branch bundle",
              sayFilesystemRetry,
            ).catch(() => {});
          }
        }
        // No seed, so the remote is the only source there is. The
        // guard above is what makes this exhaustive.
      } else if (repo.cloneUrl) {
        await runSteps(checkoutSteps({ dir, cloneUrl: repo.cloneUrl, branch, baseBranch }));
      }
    }
    });
    if (alongside) {
      /**
       * Both are awaited, so nothing is still writing when this returns or
       * throws. The install's failure wins: it is always the provider's.
       */
      const [installed, checkedOut] = await Promise.allSettled([installing, checkingOut]);
      if (installed.status === "rejected") throw installed.reason;
      if (checkedOut.status === "rejected") throw checkedOut.reason;
    } else {
      await checkingOut;
    }

    await phase("cleanup", async () => {
    // A repository removed from the project loses its checkout, or later
    // agents could still read it. The artifacts directory is Bento's own and
    // is kept.
    const keep = new Set([WORKSPACE_ARTIFACT_DIR, ...(spec.repositories ?? []).map((repo) => repo.name)]);
    if (sprite.backend === "sprites_2") {
      await runScript(sprite, [
        "# bento-clean-checkouts",
        "set -eu",
        `for candidate in ${shellQuote(this.workdir)}/* ${shellQuote(this.workdir)}/.[!.]* ${shellQuote(this.workdir)}/..?*; do`,
        '  [ -d "$candidate" ] && [ -e "$candidate/.git" ] || continue',
        `  case "\${candidate##*/}" in ${[...keep].map(shellQuote).join("|")}) continue ;; esac`,
        '  rm -rf -- "$candidate"',
        "done",
      ].join("\n"));
      return;
    }
    const filesystem = sprite.filesystem("/");
    /**
     * The API answers an empty directory with entries null and the SDK's
     * readdir throws on it. That is an empty workspace, not an error. Narrow
     * on purpose: an unreachable API still throws.
     */
    const entries = await callFilesystem(
      () =>
        filesystem.readdir(this.workdir, { withFileTypes: true }).catch((err: unknown) => {
          // Only the SDK's own null dereference. undici's TypeError carries a
          // cause, and an outage is not an empty workspace.
          if (err instanceof TypeError && err.cause === undefined) return [];
          throw err;
        }),
      "listing the workspace",
      sayFilesystemRetry,
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name)) continue;
      const candidate = `${this.workdir}/${entry.name}`;
      /**
       * exists() cannot be trusted with a missing path: the live API answers
       * with the OS's words and no code, which the SDK rethrows. See
       * pathWasMissing. The catch sits inside the bounded call so its timeout
       * still travels.
       */
      const isCheckout = await callFilesystem(
        () =>
          filesystem.exists(`${candidate}/.git`).catch((err: unknown) => {
            if (pathWasMissing(err)) return false;
            throw err;
          }),
        "checking a checkout",
        sayFilesystemRetry,
      );
      if (!isCheckout) continue;
      await callFilesystem(
        () => filesystem.rm(candidate, { recursive: true, force: true }),
        `removing the old ${entry.name} checkout`,
        sayFilesystemRetry,
      );
    }
    });

    return { externalId: name, provider: "sprite", workdir: this.workdir, createdSandbox: created };
  }

  /**
   * Creates the sprite only when the API says it is not there. A create that
   * 500s may still have made it, so the next try looks the name up first. A
   * lookup that fails is retried, never read as "missing".
   */
  private async acquireSprite(
    name: string,
    say: (message: string) => Promise<void>,
  ): Promise<{ sprite: Sprite; created: boolean }> {
    const cpus = this.options.cpus ?? 2;
    const ramMB = this.options.ramMB ?? 4096;
    const config = this.options.apiVersion === SPRITES_2_API_VERSION
      ? { maxCpus: cpus, maxRamGb: ramMB / 1024 }
      : { ramMB, cpus, ...(this.options.region ? { region: this.options.region } : {}) };

    let failures = 0;
    let rateLimits = 0;
    let created = false;
    /**
     * After a failed create, one 404 is not yet a reason to create another:
     * the machine can exist before the lookup sees it.
     */
    let confirmAbsence = false;
    let lastErr: unknown;

    const pause = async (err: unknown, message: string): Promise<void> => {
      const delay = spriteAcquireDelay(err, failures, rateLimits);
      if (isSpriteRateLimit(err)) rateLimits += 1;
      else failures += 1;
      if (delay === undefined) throw err;
      await say(message);
      await sleep(delay, true);
    };

    // Enough turns for every wait in both budgets, the lookups between
    // them, and the try that finally gives up.
    for (let turn = 0; turn < 10; turn++) {
      try {
        const sprite = await this.client.getSprite(name);
        return { sprite, created };
      } catch (err) {
        if (!isSpriteNotFound(err)) {
          lastErr = err;
          await pause(err, "The sandbox control plane did not answer. Retrying.");
          continue;
        }
      }

      if (confirmAbsence) {
        confirmAbsence = false;
        const delay = SPRITE_ACQUIRE_RETRY_DELAYS_MS[failures];
        failures += 1;
        if (delay === undefined) {
          throw lastErr instanceof Error ? lastErr : new Error(`sprite ${name} was not created`);
        }
        await say("Checking whether the sandbox was created.");
        await sleep(delay, true);
        continue;
      }

      try {
        const sprite = await this.client.createSprite(name, config);
        return { sprite, created: true };
      } catch (err) {
        lastErr = err;
        created = true;
        // A rate limit refused the request before anything was made. Every
        // other failure might have created a machine.
        confirmAbsence = !isSpriteRateLimit(err);
        if (isSpriteConflict(err)) continue;
        await pause(
          err,
          isSpriteRateLimit(err)
            ? "Sprite creation is rate limited. Waiting before trying again."
            : "Creating the sandbox failed on the control plane. Retrying.",
        );
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(`could not acquire sprite ${name}`);
  }

  /** Always yes: provisioning installs whatever the card's agents turn out to be. */
  async checkTools(binaries: readonly string[]): Promise<Record<string, boolean> | null> {
    const installed = new Set<string>(AGENT_BINARIES);
    return Object.fromEntries(binaries.map((binary) => [binary, installed.has(binary)]));
  }

  /**
   * The socket is not the process: every exec asks for a disconnect grace,
   * and a socket that closes without a real exit is answered by reattaching
   * to the running session. attach uses the same machinery after a server
   * restart.
   */
  /**
   * getSprite can answer "sprite not found" while the record lags a create,
   * or while exec on the same name still works. Not-found and a brief outage
   * are retried, then a local handle by name is used. Never create here
   * (acquireSprite does). Any other failure throws.
   */
  private async openSprite(name: string): Promise<Sprite> {
    const attempts = SPRITE_LOOKUP_DELAYS_MS.length + 1;
    let notFound = 0;
    let transient = 0;
    const report = (outcome: SpriteLookupRetry["outcome"]) => {
      this.noteLookupRetries(name, notFound, transient, outcome);
    };
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(SPRITE_LOOKUP_DELAYS_MS[attempt - 1]!);
      try {
        // The client timeout does not cover a socket that never answers.
        const sprite = await bounded(this.client.getSprite(name), SPRITE_LOOKUP_TIMEOUT_MS, "looking up the sprite");
        report("recovered");
        return sprite;
      } catch (err) {
        if (isSpriteNotFound(err)) {
          notFound += 1;
          continue;
        }
        if (isTransientSpriteError(err) && attempt < attempts - 1) {
          transient += 1;
          continue;
        }
        if (isTransientSpriteError(err)) transient += 1;
        report("failed");
        throw err;
      }
    }
    // A name-only handle cannot select the right exec protocol for a mixed organization.
    if (this.options.apiVersion) {
      report("failed");
      throw new APIError(`Sprite ${name} was not found`, { statusCode: 404 });
    }
    report("addressed_by_name");
    console.warn(`sprite ${name} was not found after ${attempts} lookups; addressing it by name`);
    return this.client.sprite(name);
  }

  /** A listener that throws is logged and dropped. */
  private noteLookupRetries(
    name: string,
    notFound: number,
    transient: number,
    outcome: SpriteLookupRetry["outcome"],
  ): void {
    const retries = notFound + transient;
    if (retries === 0) return;
    const reason: SpriteLookupRetry["reason"] =
      notFound > 0 && transient > 0 ? "mixed" : notFound > 0 ? "not_found" : "transient";
    try {
      this.options.onLookupRetry?.({ name, retries, outcome, reason });
    } catch (err) {
      console.warn(`could not record a sprite lookup retry for ${name}:`, err);
    }
  }

  async *exec(handle: SandboxHandle, argv: string[], opts?: ExecOptions): AsyncIterable<ExecChunk> {
    const sprite = await this.openSprite(handle.externalId);
    // Measured with the directory the spawn will use, so the budget
    // and the URL cannot drift apart for a caller that leaves cwd out.
    const launch = planExecLaunch(argv, { ...opts, cwd: opts?.cwd ?? handle.workdir }, sprite.backend === "sprites_2");
    if (launch.launcher) {
      const { path, script } = launch.launcher;
      try {
        await callFilesystem(() => sprite.filesystem("/").writeFile(path, script, { mode: 0o600 }), "staging the command");
      } catch (err) {
        /**
         * Ends in the stream with exit code -1 like every "never started", so
         * the executor bills neither a staging failure nor a refused upgrade.
         */
        const detail = scrubExecUrl(err instanceof Error ? err.message : String(err));
        const gone = /sprite not found/i.test(detail);
        yield {
          kind: "stderr",
          data: gone
            ? `the cloud sandbox ${handle.externalId} ${EXEC_SANDBOX_GONE}. Start the run again to provision a new sandbox.`
            : `${EXEC_NOT_STAGED}: ${detail}`,
        };
        yield { kind: "exit", exitCode: -1, neverStarted: gone ? "gone" : "refused" };
        return;
      }
    }
    const before = opts?.onExecution
      ? await sessionsOf(sprite).then((rows) => new Set(rows.map((row) => row.id))).catch(() => undefined)
      : undefined;
    // The identity lookup can outlast a Stop or an expired usage lease.
    // Do not install a future-only abort listener and then start an agent.
    if (opts?.signal?.aborted) {
      if (launch.launcher) {
        // No stream was opened to run its usual staged-secret cleanup.
        void bounded(removeSpriteFile(sprite, launch.launcher.path), FILESYSTEM_TIMEOUT_MS, "removing the launcher").catch(() => {});
      }
      opts.signal.throwIfAborted();
    }
    const session = this.openSession(handle, launch, opts, sprite, before);
    session.adoptInitial(sprite);
    yield* session.stream();
  }

  /**
   * Finds the session by argv's first word; cwd and env are ignored. Null
   * means the sandbox answered and the process is gone; a rejection means
   * unanswered.
   */
  async attach(
    handle: SandboxHandle,
    argv: string[],
    opts?: ExecOptions,
  ): Promise<AsyncIterable<ExecChunk> | null> {
    const launch = planAttachLaunch(argv, opts);
    const { command } = launch.spawn;
    const sprite = await this.openSprite(handle.externalId);
    if (opts?.execution && opts.execution.provider !== "sprite") throw new Error("Execution belongs to another provider");
    // A known id may be finished: attaching to it still answers with its exit.
    const sessions = await (opts?.execution ? sessionsOf(sprite) : runningSessionsOf(sprite));
    const mine = selectSpriteSession(sessions, launch.commandLines, opts?.execution?.id);
    if (!mine) return null;

    await opts?.onExecution?.({ provider: "sprite", id: mine.id });
    const child = sprite.spawn(command, [], { sessionId: mine.id });
    try {
      await openedWithin(child, ATTACH_TIMEOUT_MS);
    } catch (err) {
      // The session exists; a connection that would not open is a
      // transport failure, not "no session", so the caller may retry.
      closeQuietly(child);
      throw err;
    }
    /**
     * No await between the open and adoptAttached: openSession arms its
     * listeners synchronously, so an exit frame right after the open still
     * lands.
     */
    const session = this.openSession(handle, launch, { ...opts, execution: { provider: "sprite", id: mine.id } }, sprite);
    session.adoptAttached(child);
    return session.stream();
  }

  /**
   * One live command stream across connections (drops, reattaches). exec
   * enters with a fresh spawn, attach with an existing session. Everything
   * arms at call time.
   */
  private openSession(handle: SandboxHandle, launch: ExecLaunch, opts: ExecOptions | undefined, sprite: Sprite, before?: Set<string>): OpenSession {
    let executionId = opts?.execution?.id;
    let identityPending: Promise<void> = Promise.resolve();
    let identityRequested = false;
    const identify = () => {
      if (identityRequested || executionId || !before || !opts?.onExecution) return;
      identityRequested = true;
      identityPending = (async () => {
        const sessions = await sessionsOf(sprite).catch(() => []);
        const mine = sessions.filter((s) => !before.has(s.id) && !s.tty && launch.commandLines.some((line) => sessionCommandMatches(s.command, line)));
        // Ambiguity is not an identity. Legacy command matching remains available only when no ID was recorded.
        if (mine.length !== 1) return;
        executionId = mine[0]!.id;
        await opts.onExecution!({ provider: "sprite", id: executionId });
      })();
      // The stream awaits this before yielding; attach an immediate rejection handler too.
      void identityPending.catch(() => {});
    };
    const { command } = launch.spawn;

    /**
     * Held here rather than by wrapping argv in a shell, because a reattach
     * finds the session by its command line (see planExecLaunch). Released in
     * stream()'s finally.
     */
    const awake = sprite.backend === "sprites_2" ? undefined : holdSpriteAwake(sprite, launch.label);
    /**
     * To tell a sandbox that paused mid command from one that never did. See
     * reattach.
     */
    const startedAt = Date.now();

    const queue: ExecChunk[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    const push = (chunk: ExecChunk) => {
      queue.push(chunk);
      notify?.();
    };

    /**
     * `latest` is the last connection made and is where kills go. `active` is
     * set only while its socket is open, so stdin never goes to a closed one.
     */
    let latest: SpriteCommand | null = null;
    let active: SpriteCommand | null = null;
    let killed = false;
    /**
     * Set once any connection reaches "spawn". Before it, a failed handshake
     * is retried; after, a dead socket is the reattach path.
     */
    let connectionOpened = false;
    let handshakeRetries = 0;
    let handshakeRecovery: Promise<void> | null = null;

    /**
     * The pump writes each line to whichever connection is open. `stdinDone`
     * makes later connections pass end-of-input on: the SDK holds stdin open
     * until this side ends it, and an agent CLI reads a piped stdin to EOF
     * first. Writes wait for "spawn".
     */
    let stdinDone = !opts?.stdin;
    const stdinWaiters: (() => void)[] = [];
    const wakeStdin = () => {
      for (const wake of stdinWaiters.splice(0)) wake();
    };
    const waitForOpen = (): Promise<SpriteCommand | null> => {
      if (active) return Promise.resolve(active);
      if (done) return Promise.resolve(null);
      return new Promise((resolve) => {
        stdinWaiters.push(() => resolve(active));
      });
    };
    const pump = async (lines: AsyncIterable<string>) => {
      try {
        for await (const line of lines) {
          const target = active ?? (await waitForOpen());
          if (!target) return; // the run ended before the line could go
          target.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
        }
      } catch {
      } finally {
        stdinDone = true;
        active?.stdin.end();
      }
    };
    if (opts?.stdin) void pump(opts.stdin);

    /** Exactly one exit chunk ends the stream, whichever path is first. */
    const conclude = (exitCode: number, reason?: string, neverStarted?: SandboxNeverStarted) => {
      if (done) return;
      if (reason) push({ kind: "stderr", data: reason });
      push({ kind: "exit", exitCode, ...(neverStarted ? { neverStarted } : {}) });
      done = true;
      wakeStdin();
    };

    /**
     * The socket went away without a process exit. If the stop was ours the
     * run ends here. Otherwise the process is presumed alive inside the grace
     * window and the run follows it through a reattach.
     */
    const lost = (code: number | null) => {
      if (done) return;
      if (killed) {
        conclude(code ?? -1, "the connection to the sandbox closed before the command reported an exit");
        return;
      }
      push({ kind: "stderr", data: "the connection to the sandbox dropped, reattaching to the running command" });
      void reattach();
    };

    /**
     * The upgrade failed before the command was known to be running. A
     * non-101 does not start the process, so the upgrade is tried again. If a
     * listing shows a session created with this stream, attach to it instead
     * of starting a second copy. An older session is a previous run.
     */
    const recoverInitialHandshake = () => {
      if (handshakeRecovery || done || killed || connectionOpened) return;
      const delay = EXEC_HANDSHAKE_RETRY_DELAYS_MS[handshakeRetries];
      if (delay === undefined) {
        conclude(-1, EXEC_REFUSED_AFTER_RETRIES, "refused");
        return;
      }
      handshakeRetries += 1;
      handshakeRecovery = (async () => {
        push({ kind: "stderr", data: "the sandbox did not accept the exec connection, retrying" });
        await sleep(delay);
        handshakeRecovery = null;
        if (done || killed || connectionOpened) return;
        try {
          const fresh = await this.openSprite(handle.externalId);
          const sessions = await sessionsOf(fresh);
          if (done || killed || connectionOpened) return;
          const mine = newestSessionFor(
            sessions.filter((session) => session.created.getTime() >= startedAt - 15_000),
            launch.commandLines,
          );
          if (!mine) {
            adoptInitial(fresh);
            return;
          }
          const attach = fresh.spawn(command, [], { sessionId: mine.id });
          try {
            await openedWithin(attach, ATTACH_TIMEOUT_MS);
          } catch (err) {
            closeQuietly(attach);
            if (execHandshakeIsRetriable(err)) {
              recoverInitialHandshake();
              return;
            }
            /**
             * The listing proves the command started, so this is a running
             * process whose connection will not open: the reattach ladder's
             * case, not "never started", which would leave a working agent
             * unbilled.
             */
            push({
              kind: "stderr",
              data: `the command is running but its connection could not be opened (${scrubExecUrl(err instanceof Error ? err.message : String(err))}), reattaching to the running command`,
            });
            void reattach();
            return;
          }
          if (done || killed) {
            closeQuietly(attach);
            return;
          }
          latest = attach;
          wire(attach, true);
          push({ kind: "stderr", data: "reattached to the running command" });
        } catch (err) {
          if (done || killed || connectionOpened) return;
          if (execHandshakeIsRetriable(err) || spriteControlIsRetriable(err) || spriteLookupIsRetriable(err)) {
            recoverInitialHandshake();
            return;
          }
          conclude(-1, `${EXEC_REFUSED}${scrubExecUrl(err instanceof Error ? err.message : String(err))}`, "refused");
        }
      })();
    };

    /**
     * Finds the surviving session and picks the stream back up. A
     * listSessions answer without the session is conclusive: the process
     * ended and its exit code and output are gone. Only transport failures
     * retry.
     */
    const reattach = async () => {
      for (let attempt = 0; ; attempt++) {
        if (done || killed) return;
        try {
          const fresh = await this.openSprite(handle.externalId);
          const sessions = await sessionsOf(fresh);
          if (done || killed) return;
          const mine = selectSpriteSession(sessions, launch.commandLines, executionId);
          if (!mine) {
            /**
             * A warming transition after this stream began means the sandbox
             * slept mid command, so the keep-awake hold never took. The plain
             * wording stays when the API carries no timestamps, rather than a
             * guess.
             */
            const pausedMidRun = (fresh.lastWarmingAt?.getTime() ?? 0) > startedAt;
            conclude(
              -1,
              pausedMidRun
                ? "the connection to the sandbox closed before the command reported an exit: the sandbox went to sleep while the command was quiet, which ends a command started this way, so the process was gone when the driver tried to reattach"
                : "the connection to the sandbox closed before the command reported an exit, and the process was gone when the driver tried to reattach",
            );
            return;
          }
          const attach = fresh.spawn(command, [], { sessionId: mine.id });
          try {
            await openedWithin(attach, ATTACH_TIMEOUT_MS);
          } catch (err) {
            closeQuietly(attach);
            throw err;
          }
          if (done || killed) {
            closeQuietly(attach);
            return;
          }
          latest = attach;
          wire(attach, true);
          push({ kind: "stderr", data: "reattached to the running command" });
          return;
        } catch {
        }
        const delay = REATTACH_DELAYS_MS[attempt];
        if (delay === undefined) break;
        await sleep(delay);
      }
      conclude(
        -1,
        "the connection to the sandbox closed before the command reported an exit, and the sandbox stayed unreachable while the driver tried to reattach",
      );
    };

    const wire = (child: SpriteCommand, alreadyOpen: boolean) => {
      let retired = false;
      let open = alreadyOpen;
      let connectDeadline: NodeJS.Timeout | null = null;
      const retire = () => {
        retired = true;
        if (connectDeadline) clearTimeout(connectDeadline);
        if (active === child) active = null;
      };
      /**
       * The SDK's connect has no bound: a blackholed connection emits neither
       * open nor error. Generous, because a hibernated sprite wakes on this
       * connect. Ends through lost(), since the server may have started the
       * command anyway and the session listing settles it.
       */
      if (!alreadyOpen) {
        connectDeadline = setTimeout(() => {
          if (retired || open || done) return;
          retire();
          closeQuietly(child);
          push({ kind: "stderr", data: "the sandbox did not accept the connection in time" });
          lost(null);
        }, EXEC_CONNECT_TIMEOUT_MS);
        connectDeadline.unref?.();
      }
      const activate = () => {
        identify();
        active = child;
        if (stdinDone) child.stdin.end();
        wakeStdin();
      };
      if (alreadyOpen) {
        connectionOpened = true;
        activate();
      }
      child.on("spawn", () => {
        if (retired) return;
        open = true;
        connectionOpened = true;
        activate();
      });
      child.stdout.on("data", (d: Buffer | string) => {
        if (!retired) push({ kind: "stdout", data: d.toString() });
      });
      child.stderr.on("data", (d: Buffer | string) => {
        if (!retired) push({ kind: "stderr", data: d.toString() });
      });
      child.on("error", (err: Error) => {
        if (retired) return;
        push({ kind: "stderr", data: scrubExecUrl(String(err)) });
        // A connection that never opened has no exit event coming, so the
        // error is its ending.
        if (!open) {
          retire();
          // The info lookup can 404 for a live sprite, so openSprite falls
          // through to a handle. A command that then fails the same way means
          // the machine is gone, and reattaching cannot bring it back.
          if (/sprite not found/i.test(err.message)) {
            conclude(
              -1,
              `the cloud sandbox ${handle.externalId} ${EXEC_SANDBOX_GONE}. Start the run again to provision a new sandbox.`,
              "gone",
            );
            return;
          }
          // A refused upgrade is not a dropped run: the command was not
          // running, and the control plane asks for a retry.
          if (!connectionOpened && execHandshakeIsRetriable(err)) {
            recoverInitialHandshake();
            return;
          }
          lost(null);
        }
      });
      child.on("exit", (code: number | null) => {
        if (retired) return;
        retire();
        // A real exit is an unsigned byte, so a negative or missing code
        // means the socket closed without one. Said in words, because "exit
        // code -1" reads as the agent failing.
        if (code === null || code < 0) {
          lost(code);
          return;
        }
        conclude(code);
      });
    };

    /**
     * The WebSocket kill only works while the socket does, so a stop also
     * goes over HTTP. Best effort: the disconnect grace reaps the process
     * otherwise. TERM first, then KILL for a CLI that ignores it.
     */
    const killOverHttp = async () => {
      try {
        const fresh = await this.openSprite(handle.externalId);
        const mine = selectSpriteSession(await sessionsOf(fresh), launch.commandLines, executionId);
        if (!mine) return;
        const stream = await fresh.killSession(mine.id, "SIGTERM", "10s");
        await stream.processAll(() => {});
      } catch {
      }
    };

    /**
     * A kill sent on a dead socket brings no exit event back, so the stream
     * is bounded: the reaper fails the run instead of holding its worker
     * slot. The HTTP kill and the disconnect grace bound the process.
     */
    let reap: NodeJS.Timeout | null = null;
    const kill = () => {
      killed = true;
      void latest?.kill();
      void killOverHttp();
      if (!reap) {
        reap = setTimeout(() => {
          conclude(-1, "the sandbox did not confirm the process ended after it was told to stop");
        }, 15_000);
        reap.unref?.();
      }
    };
    const onAbort = () => kill();
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    // Named in the stream because a SIGTERM'd CLI exits without saying why.
    const timeout = opts?.timeoutMs
      ? setTimeout(() => {
          push({ kind: "stderr", data: execTimeoutMessage(opts.timeoutMs!) });
          kill();
        }, opts.timeoutMs)
      : null;

    const adoptInitial = (sprite: Sprite) => {
      const child = sprite.spawn(launch.spawn.command, launch.spawn.args, {
        cwd: opts?.cwd ?? handle.workdir,
        // The environment, IS_SANDBOX included, is planExecLaunch's;
        // a staged command carries it in the launcher instead.
        ...(launch.spawn.env ? { env: launch.spawn.env } : {}),
        maxRunAfterDisconnect: EXEC_DISCONNECT_GRACE,
      });
      latest = child;
      wire(child, false);
    };

    const adoptAttached = (child: SpriteCommand) => {
      latest = child;
      wire(child, true);
    };

    async function* stream(): AsyncGenerator<ExecChunk, void> {
      try {
        while (true) {
          while (queue.length > 0) {
            const chunk = queue.shift()!;
            await identityPending;
            yield chunk;
            if (chunk.kind === "exit") return;
          }
          if (done) return;
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          notify = null;
        }
      } finally {
        done = true;
        wakeStdin();
        // Released as soon as the command is over: holding the machine awake
        // longer is billed time.
        awake?.release();
        /**
         * A launcher that ran removed itself (see launcherScript). This
         * removes one the sandbox never started, whose credentials would
         * otherwise stay on a disk that goes into every checkpoint. Best
         * effort.
         */
        if (launch.launcher) {
          const stale = launch.launcher.path;
          void bounded(removeSpriteFile(sprite, stale), FILESYSTEM_TIMEOUT_MS, "removing the launcher").catch(
            () => {},
          );
        }
        if (timeout) clearTimeout(timeout);
        if (reap) clearTimeout(reap);
        opts?.signal?.removeEventListener("abort", onAbort);
      }
    }

    return { adoptInitial, adoptAttached, stream };
  }

  /**
   * Snapshot before a run, for rollback. createCheckpoint returns a progress
   * stream that reports failure as an error message, not a rejection, so it
   * is watched, then the newest checkpoint read back. Bounded: the checkpoint
   * fetch has no timeout at any layer.
   */
  async snapshot(handle: SandboxHandle, label: string): Promise<string> {
    const sprite = await this.openSprite(handle.externalId);
    const stream = await bounded(sprite.createCheckpoint(label), CHECKPOINT_TIMEOUT_MS, "the checkpoint");
    const failures: string[] = [];
    try {
      await bounded(
        stream.processAll((message) => {
          if (message.type === "error") failures.push(message.error ?? message.data ?? "unnamed error");
        }),
        CHECKPOINT_TIMEOUT_MS,
        "the checkpoint",
      );
    } finally {
      stream.close();
    }
    if (failures.length > 0) throw new Error(`checkpoint failed: ${failures.join("; ")}`);

    // A separate call, which the SDK also leaves without a timeout.
    const checkpoints = await bounded(sprite.listCheckpoints(), CHECKPOINT_TIMEOUT_MS, "listing checkpoints");
    let newest: { id: string; createTime: Date } | undefined;
    for (const checkpoint of checkpoints) {
      if (!newest || checkpoint.createTime > newest.createTime) newest = checkpoint;
    }
    if (!newest) throw new Error("checkpoint was created but none is listed");
    return newest.id;
  }

  /**
   * Restores the filesystem to a checkpoint. Watched and bounded the way
   * snapshot is, so a failed or stalled restore is not read as done.
   */
  async restore(handle: SandboxHandle, snapshotId: string): Promise<void> {
    const sprite = await this.openSprite(handle.externalId);
    const stream = await bounded(sprite.restoreCheckpoint(snapshotId), RESTORE_TIMEOUT_MS, "the restore");
    const failures: string[] = [];
    try {
      await bounded(
        stream.processAll((message) => {
          if (message.type === "error") failures.push(message.error ?? message.data ?? "unnamed error");
        }),
        RESTORE_TIMEOUT_MS,
        "the restore",
      );
    } finally {
      stream.close();
    }
    if (failures.length > 0) throw new Error(`restore failed: ${failures.join("; ")}`);
  }

  async exportRepository(
    handle: SandboxHandle,
    repositoryName: string,
    baseBranch: string,
    options: RepositoryExportOptions = {},
  ): Promise<RepositoryBundle | null> {
    options.signal?.throwIfAborted();
    const sprite = await this.openSprite(handle.externalId);
    options.signal?.throwIfAborted();
    const dir = `${handle.workdir}/${repositoryName}`;
    const id = randomUUID();
    const bundlePath = `/tmp/bento-export-${id}.bundle`;
    const metaPath = `/tmp/bento-export-${id}.meta`;
    /**
     * The sprite lists a session by its foreground process: `git bundle
     * create <path>` during the export, not `sh`. A drop while git runs
     * reattaches to that line, one after git finished reads the files on
     * disk, and one that killed the process reruns the script.
     */
    const gitLine = `git bundle create ${bundlePath}`;
    const script = [
      "set -eu",
      `cd ${shellQuote(dir)}`,
      `base=${shellQuote(baseBranch)}`,
      'if ! git rev-parse --verify "$base^{commit}" >/dev/null 2>&1; then base="origin/$base"; fi',
      'base_sha=$(git merge-base "$base" HEAD 2>/dev/null || git rev-parse "$base^{commit}")',
      'head_sha=$(git rev-parse "HEAD^{commit}")',
      ...(options.selfContained ? [] : ['if [ "$base_sha" = "$head_sha" ]; then exit 3; fi']),
      `bundle=${shellQuote(bundlePath)}`,
      `meta=${shellQuote(metaPath)}`,
      'rm -f "$bundle" "$meta"',
      // HEAD, not the branch name: the checkout fetches whichever ref the
      // bundle lists, and asking this bundle for the branch ref is exit 128.
      options.selfContained
        ? 'git bundle create "$bundle" HEAD >/dev/null'
        : 'git bundle create "$bundle" HEAD "^$base_sha" >/dev/null',
      // After git returns, so the meta file means the bundle beside it is
      // complete.
      'printf "%s\\n%s\\n" "$base_sha" "$head_sha" > "$meta"',
      'printf "%s\\n%s\\n" "$base_sha" "$head_sha"',
    ].join("\n");

    try {
      let lastReason = "the export did not finish";
      for (let attempt = 0; attempt < EXPORT_ATTEMPTS; attempt++) {
        options.signal?.throwIfAborted();
        const result = await collectExec(
          this.exec(handle, ["sh", "-lc", script], { timeoutMs: 60_000, sessionCommands: [gitLine], ...(options.signal ? { signal: options.signal } : {}) }),
        );
        options.signal?.throwIfAborted();
        if (result.exitCode === 3) return null;
        if (result.exitCode === 0) {
          return await readCompletedExport(sprite, repositoryName, bundlePath, metaPath, result.stdout, options.signal);
        }
        const reason = result.stderr.trim() || `exit ${result.exitCode}`;
        lastReason = reason;
        // A negative code is the socket, not the script. A script's
        // own failure (git's 128, a missing checkout) is not retried.
        if (result.exitCode < 0 && !isExecTimeout(result.stderr)) {
          const recovered = await readExportIfReady(sprite, bundlePath, metaPath, options.signal);
          options.signal?.throwIfAborted();
          if (recovered) return recovered;
          // The listing can miss git for a moment. Another copy would delete
          // the file git is writing, so the queue retries the whole push
          // later.
          if (await exportSessionListed(sprite, gitLine, bundlePath)) break;
          // Unreachable already walked the reattach ladder once.
          if (!result.stderr.includes("stayed unreachable") && attempt < EXPORT_ATTEMPTS - 1) continue;
        }
        break;
      }
      throw new Error(`could not export ${repositoryName}: ${lastReason}`);
    } finally {
      if (!options.signal?.aborted) await removeExportFiles(sprite, bundlePath, metaPath);
    }
  }

  /**
   * Moves a branch held only inside a sprite. The bundle is uploaded through
   * the filesystem API, never argv. The shell verifies the branch, a clean
   * working tree and the exact old head before a fast-forward merge, the
   * compare-and-swap of `git merge --ff-only` on the host path.
   */
  async importRepository(
    handle: SandboxHandle,
    repositoryName: string,
    bundle: RepositoryBundle,
    options: RepositoryImportOptions,
  ): Promise<RepositoryImportOutcome> {
    if (!/^[0-9a-f]{40,64}$/i.test(options.expectedHeadSha) || !/^[0-9a-f]{40,64}$/i.test(bundle.headSha)) {
      return { ok: false, reason: "error", detail: "the landing bundle contains an invalid commit id." };
    }

    options.signal?.throwIfAborted();
    const sprite = await this.openSprite(handle.externalId);
    options.signal?.throwIfAborted();
    const token = randomUUID();
    const bundlePath = `/tmp/bento-landing-${token}.bundle`;
    const ref = `refs/bento/landing/${token}`;
    const dir = `${handle.workdir}/${repositoryName}`;
    await callFilesystem(
      () => { options.signal?.throwIfAborted(); return sprite.filesystem("/").writeFile(bundlePath, bundle.data); },
      `uploading the landing bundle for ${repositoryName}`,
    );

    try {
      options.signal?.throwIfAborted();
      const script = [
        "set -eu",
        `cd ${shellQuote(dir)}`,
        `wanted_branch=${shellQuote(options.branch)}`,
        `expected=${shellQuote(options.expectedHeadSha)}`,
        `wanted_head=${shellQuote(bundle.headSha)}`,
        `bundle=${shellQuote(bundlePath)}`,
        `landing_ref=${shellQuote(ref)}`,
        'trap \'git update-ref -d "$landing_ref" >/dev/null 2>&1 || true\' EXIT',
        'actual_branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
        'if [ "$actual_branch" != "$wanted_branch" ]; then printf "wrong branch: %s\\n" "${actual_branch:-detached HEAD}" >&2; exit 10; fi',
        'if ! git diff --quiet || ! git diff --cached --quiet; then printf "the swarm checkout has uncommitted tracked changes\\n" >&2; exit 11; fi',
        'actual=$(git rev-parse "HEAD^{commit}")',
        'if [ "$actual" != "$expected" ]; then printf "the swarm branch moved from %s to %s\\n" "$expected" "$actual" >&2; exit 12; fi',
        'git fetch --no-tags --quiet "$bundle" "+HEAD:$landing_ref"',
        'fetched=$(git rev-parse "$landing_ref^{commit}")',
        'if [ "$fetched" != "$wanted_head" ]; then printf "the bundle head is %s rather than %s\\n" "$fetched" "$wanted_head" >&2; exit 13; fi',
        'if ! git merge-base --is-ancestor "$expected" "$fetched"; then printf "the imported head is not a descendant of the swarm branch\\n" >&2; exit 13; fi',
        'git merge --ff-only "$fetched" >/dev/null',
        'git rev-parse "HEAD^{commit}"',
      ].join("\n");
      const result = await collectExec(this.exec(handle, ["sh", "-lc", script], { timeoutMs: 60_000, ...(options.signal ? { signal: options.signal } : {}) }));
      options.signal?.throwIfAborted();
      if (result.exitCode === 0) return { ok: true, headSha: result.stdout.trim() };
      const detail = result.stderr.trim() || `git exited ${result.exitCode}`;
      return result.exitCode === 12
        ? { ok: false, reason: "moved", detail }
        : { ok: false, reason: "error", detail };
    } finally {
      if (!options.signal?.aborted) await callFilesystem(
        () => { options.signal?.throwIfAborted(); return removeSpriteFile(sprite, bundlePath); },
        `removing the landing bundle for ${repositoryName}`,
      ).catch(() => {});
    }
  }


  /**
   * A sprite is a billed machine, so a failed delete must reach the caller.
   * Only "already gone" is tolerated, as in the Docker driver.
   */
  async destroy(handle: SandboxHandle): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.deleteSprite(handle.externalId);
        return;
      } catch (err) {
        if (isSpriteNotFound(err)) return;
        const delay = SPRITE_DESTROY_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !spriteControlIsRetriable(err)) throw err;
        await sleep(delay, true);
      }
    }
  }

  /** See spriteExists: a failed lookup is not a clean bill of health. */
  async exists(handle: SandboxHandle): Promise<boolean> {
    return spriteExists(this.client, handle.externalId);
  }

  /** A sprite with an exec in it stays awake, so one that exists is up. */
  async running(handle: SandboxHandle): Promise<boolean> {
    return spriteExists(this.client, handle.externalId);
  }
}

/**
 * Whether a delete failed because the sprite was not there. Covers the SDK's
 * APIError with a status and its plain Error with the status only in the
 * message. Anything unrecognised is a real failure, so a billing machine is
 * never reported destroyed.
 */
export function isSpriteNotFound(err: unknown): boolean {
  if (err instanceof APIError) return err.statusCode === 404;
  return err instanceof Error && /\(status 404\)/.test(err.message);
}

/**
 * A lookup that failed because the API did not answer. A 404 has its own path
 * (retry, then address by name), and an expired token or rejected body is not
 * retried.
 */
function isTransientSpriteError(err: unknown): boolean {
  if (isSpriteNotFound(err)) return false;
  if (err instanceof APIError) {
    return err.statusCode !== undefined && TRANSIENT_SPRITE_STATUSES.has(err.statusCode);
  }
  return err instanceof Error && /temporarily unavailable|Network error|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|timed out|did not finish within/i.test(err.message);
}

const TRANSIENT_SPRITE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Waits between sprite info lookups. Short, because this is on the path that
 * writes MCP config before the agent starts. Past the last wait the caller
 * addresses the sprite by name.
 */
const SPRITE_LOOKUP_DELAYS_MS = [200, 500, 1_000, 2_000];

/**
 * How long one sprite info lookup may sit before it counts as a miss. The SDK
 * client's timeout does not fire when the socket never answers. Five attempts
 * (openSprite's count for a transient miss) still finish inside the stall
 * reaper's half hour.
 */
export const SPRITE_LOOKUP_TIMEOUT_MS = 2 * 60_000;

/**
 * Bound for provisioning, including a command whose socket stops answering.
 */
const PROVISION_SCRIPT_TIMEOUT_MS = 20 * 60_000;

/**
 * How long the sprite keeps an exec'd process after its socket disconnects,
 * so a reattach has something to find. Well past the reattach deadline, and
 * what finally stops a process whose kill went into a dead socket.
 */
const EXEC_DISCONNECT_GRACE = "10m";

/**
 * Waits between reattach attempts, about two minutes in all and well inside
 * the disconnect grace. Only transport failures walk this ladder: a sandbox
 * that answers without the session is conclusive.
 */
const REATTACH_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000];

/** How long one attach attempt may sit connecting before the next tries. */
const ATTACH_TIMEOUT_MS = 30_000;

/**
 * Pauses after an exec upgrade failed before the command ran: four tries.
 * undici cannot say whether it was a 503, a 404 or a dropped connection. A
 * command too long for the URL is staged first (planExecLaunch). Also covers
 * a socket closed without an exit frame (exit code -1).
 */
export const EXEC_HANDSHAKE_RETRY_DELAYS_MS = [2_000, 8_000, 20_000];

/**
 * The most an exec upgrade URL may carry before the command is staged on the
 * sprite. The SDK puts argv and the environment on the URL, and Fly's edge
 * answers 414 somewhere past 64KB, which undici reports like a 503. Half the
 * observed line, since the limit is unpublished.
 */
export const EXEC_URL_MAX_BYTES = 32 * 1024;

/**
 * What one exec asks the sprite to run. `spawn` is the caller's argv and
 * environment, or `sh <launcher>` when those do not fit the upgrade URL.
 * `commandLines` are what listSessions may report for either shape, for a
 * reattach, a handshake retry and the HTTP kill.
 */
interface ExecLaunch {
  label: string;
  spawn: { command: string; args: string[]; env: Record<string, string> | undefined };
  commandLines: string[];
  launcher?: { path: string; script: string };
}

/**
 * Restarts of an export whose socket dropped and whose process was gone. The
 * script deletes its own files first. A git failure is not retried.
 */
const EXPORT_ATTEMPTS = 3;

function parseExportShas(text: string): { baseSha: string; headSha: string } | null {
  const [baseSha, headSha] = text.trim().split("\n");
  if (!baseSha || !headSha) return null;
  if (baseSha.includes(" ") || headSha.includes(" ")) return null;
  return { baseSha, headSha };
}

function exportFileMissing(err: unknown): boolean {
  if (!(err instanceof FilesystemError)) return false;
  if (err.code === "ENOENT") return true;
  return err.code === "UNKNOWN" && /no such file or directory/i.test(err.message);
}

function asExportBytes(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  throw new Error("the export file was not bytes");
}

async function readSpriteText(sprite: Sprite, path: string): Promise<string | null> {
  if (sprite.backend === "sprites_2") return (await readSpriteBytes(sprite, path, "null"))?.toString("utf8") ?? null;
  try {
    const data = await callFilesystem(() => sprite.filesystem("/").readFile(path, "utf8"), "reading an export file");
    return data;
  } catch (err) {
    if (exportFileMissing(err)) return null;
    throw err;
  }
}

async function readSpriteBytes(sprite: Sprite, path: string, missing: "null" | "throw"): Promise<Buffer | null> {
  try {
    const data = await callFilesystem(async () => {
      if (sprite.backend !== "sprites_2") return sprite.filesystem("/").readFile(path);
      // Use a distinct exit code for a missing file, not a parsed stderr string.
      try {
        const result = await sprite.execFile("sh", ["-c", '[ -e "$1" ] || exit 44; exec cat -- "$1"', "sh", path], {
          encoding: "buffer", maxBuffer: Infinity, input: "", signal: AbortSignal.timeout(FILESYSTEM_TIMEOUT_MS),
        });
        return result.stdout;
      } catch (err) {
        if (err instanceof ExecError && err.exitCode === 44) throw new FilesystemError("Export file not found", "ENOENT", path);
        throw err;
      }
    }, "reading an export file");
    return asExportBytes(data);
  } catch (err) {
    if (missing === "null" && exportFileMissing(err)) return null;
    throw err;
  }
}

async function readCompletedExport(
  sprite: Sprite,
  repositoryName: string,
  bundlePath: string,
  metaPath: string,
  stdout: string,
  signal?: AbortSignal,
): Promise<RepositoryBundle> {
  let shas = parseExportShas(stdout);
  if (!shas) {
    const text = await readSpriteText(sprite, metaPath);
    shas = text ? parseExportShas(text) : null;
  }
  if (!shas) throw new Error(`could not export ${repositoryName}: malformed bundle response`);
  signal?.throwIfAborted();
  const data = await readSpriteBytes(sprite, bundlePath, "throw");
  if (!data || data.length === 0) throw new Error(`could not export ${repositoryName}: the bundle file was missing`);
  signal?.throwIfAborted();
  return { baseSha: shas.baseSha, headSha: shas.headSha, data };
}

/** The files git left behind when the exit frame did not. Null when it had not finished. */
async function readExportIfReady(
  sprite: Sprite,
  bundlePath: string,
  metaPath: string,
  signal?: AbortSignal,
): Promise<RepositoryBundle | null> {
  const text = await readSpriteText(sprite, metaPath);
  if (!text) return null;
  const shas = parseExportShas(text);
  if (!shas) return null;
  signal?.throwIfAborted();
  const data = await readSpriteBytes(sprite, bundlePath, "null");
  if (!data || data.length === 0) return null;
  signal?.throwIfAborted();
  return { baseSha: shas.baseSha, headSha: shas.headSha, data };
}

/**
 * Whether the export's git is still the foreground process. A listing that
 * fails counts as yes: another copy would race the one it could not see.
 */
async function exportSessionListed(sprite: Sprite, gitLine: string, bundlePath: string): Promise<boolean> {
  try {
    const sessions = await runningSessionsOf(sprite);
    if (newestSessionFor(sessions, [gitLine])) return true;
    return sessions.some((session) => !session.tty && session.command.includes(bundlePath));
  } catch {
    return true;
  }
}

async function removeSpriteFile(sprite: Sprite, path: string): Promise<void> {
  if (sprite.backend === "sprites_2") {
    await sprite.execFile("rm", ["-f", "--", path], { input: "", signal: AbortSignal.timeout(FILESYSTEM_TIMEOUT_MS) });
  } else {
    await sprite.filesystem("/").rm(path, { force: true });
  }
}

async function removeExportFiles(sprite: Sprite, bundlePath: string, metaPath: string): Promise<void> {
  for (const path of [bundlePath, metaPath]) {
    await callFilesystem(() => removeSpriteFile(sprite, path), "removing an export file").catch(() => {});
  }
}

/**
 * IS_SANDBOX says the sandbox is the security boundary. Claude Code requires
 * it before accepting --dangerously-skip-permissions as root, and sprites run
 * commands as root.
 */
function execEnvironment(opts: ExecOptions | undefined): Record<string, string> {
  return { IS_SANDBOX: "1", ...opts?.env };
}

/**
 * Command lines a reattach may find this process under: argv's first word,
 * then `sessionCommands`, the foreground processes a shell may be listed as
 * (see ExecOptions).
 */
function sessionCommandLines(command: string, opts: ExecOptions | undefined): string[] {
  const lines = [command];
  for (const extra of opts?.sessionCommands ?? []) {
    if (extra && !lines.includes(extra)) lines.push(extra);
  }
  return lines;
}

function fitsSprite2Args(argv: string[]): boolean {
  return argv.length <= 128 && argv.every((arg) => Buffer.byteLength(arg) <= 8192);
}

export function planExecLaunch(argv: string[], opts: ExecOptions | undefined, sprites2 = false): ExecLaunch {
  const [command, ...args] = argv;
  if (!command) throw new Error("empty argv");
  const env = execEnvironment(opts);
  const lines = sessionCommandLines(command, opts);
  if ((!sprites2 || fitsSprite2Args(argv)) && execUrlBytes(command, args, env, opts?.cwd) <= EXEC_URL_MAX_BYTES) {
    return { label: command, spawn: { command, args, env }, commandLines: lines };
  }
  const path = launcherPath(opts?.sessionKey ?? randomUUID());
  return {
    label: command,
    spawn: { command: "sh", args: [path], env: undefined },
    /**
     * The sprite lists a session by the running process, not the argv given.
     * The launcher's line covers the moment before its exec, the command's
     * line the time after.
     */
    commandLines: [launcherCommandLine(path), ...lines],
    launcher: { path, script: launcherScript(command, args, env) },
  };
}

/**
 * An attach cannot recompute the size (its environment is not the run's), so
 * both command lines are candidates when a session key names the launcher.
 */
function planAttachLaunch(argv: string[], opts: ExecOptions | undefined): ExecLaunch {
  const [command, ...args] = argv;
  if (!command) throw new Error("empty argv");
  const commandLines = sessionCommandLines(command, opts);
  if (opts?.sessionKey) {
    const launcher = launcherCommandLine(launcherPath(opts.sessionKey));
    if (!commandLines.includes(launcher)) commandLines.push(launcher);
  }
  return { label: command, spawn: { command, args, env: undefined }, commandLines };
}

/**
 * The upgrade URL's query, measured the way the SDK builds it
 * (buildWebSocketURL in @fly/sprites). URLSearchParams encodes to ASCII, so
 * length is bytes. Host and path fit inside the margin.
 */
export function execUrlBytes(command: string, args: string[], env: Record<string, string>, cwd?: string): number {
  const params = new URLSearchParams();
  for (const arg of [command, ...args]) params.append("cmd", arg);
  params.set("path", command);
  params.set("stdin", "true");
  for (const [key, value] of Object.entries(env)) params.append("env", `${key}=${value}`);
  if (cwd) params.set("dir", cwd);
  params.set("max_run_after_disconnect", EXEC_DISCONNECT_GRACE);
  return params.toString().length;
}

/**
 * Named by the run when the caller gave a key, so an attach after a server
 * restart names the same file. /tmp is nowhere near a checkout.
 */
function launcherPath(key: string): string {
  return `/tmp/bento-exec-${key.replace(/[^A-Za-z0-9._-]/g, "-")}.sh`;
}

function launcherCommandLine(path: string): string {
  return `sh ${path}`;
}

/**
 * Exports the environment, then execs the command, so the session's process
 * is the agent. Removes itself first: it carries the organization's keys, the
 * disk goes into every checkpoint, and no process on this side is sure to
 * outlast the command. A name no shell can export throws.
 */
export function launcherScript(command: string, args: string[], env: Record<string, string>): string {
  const lines = ["#!/bin/sh", "# Written by Bento for one command that did not fit the exec URL.", 'rm -f -- "$0"'];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${JSON.stringify(key)} is not a name a shell can export`);
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  lines.push(`exec ${[command, ...args].map(shellQuote).join(" ")}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The driver's wording for a command the sandbox never ran: refused through
 * the retries, launcher not written, or machine gone. A refused connection is
 * worth another try on the same machine. A missing machine needs a new one.
 */
export const EXEC_REFUSED_AFTER_RETRIES =
  "the sandbox did not accept the exec connection, and it stayed that way through the retries";
export const EXEC_REFUSED = "the sandbox did not accept the exec connection: ";
export const EXEC_NOT_STAGED = "the sandbox could not take the command, so it was not started";
export const EXEC_SANDBOX_GONE = "was not found, so the command was not started";


/** The command line a staged command's session reports, for a test against a real sprite. */
export function stagedCommandLine(sessionKey: string): string {
  return launcherCommandLine(launcherPath(sessionKey));
}

/** Longer than an attach attempt, because a hibernated sprite wakes on this connect. */
const EXEC_CONNECT_TIMEOUT_MS = 2 * 60_000;

/**
 * Bound for SDK calls with no timeout of their own: checkpoint, restore and
 * the filesystem calls.
 */
const FILESYSTEM_TIMEOUT_MS = 5 * 60_000;
const CHECKPOINT_TIMEOUT_MS = 5 * 60_000;

/**
 * How long a session listing may sit: the SDK sets no timeout, and attach,
 * the exec handshake and the provision's running check all wait on it.
 * Matches the connect budget of a hibernated sprite.
 */
export const SESSION_LIST_TIMEOUT_MS = 2 * 60_000;
const RESTORE_TIMEOUT_MS = 10 * 60_000;

/**
 * Waits between retries of a filesystem call the API asked to repeat, about
 * fourteen seconds in all. Exported so the provision tests advance the same
 * clock.
 */
export const FILESYSTEM_RETRY_DELAYS_MS = [500, 1_500, 4_000, 8_000];

/**
 * Whether a filesystem call failed because the path is not there. The SDK
 * wraps a 503 or an expired token in FilesystemError too, so only a
 * structured ENOENT, the live API's "no such file or directory", and the
 * SDK's null dereference on entries: null count.
 */
function pathWasMissing(err: unknown): boolean {
  if (err instanceof TypeError) return err.cause === undefined;
  if (!(err instanceof FilesystemError)) return false;
  if (err.code === "ENOENT") return true;
  return err.code === "UNKNOWN" && /no such file or directory/i.test(err.message);
}

/**
 * Whether the sprites API could not answer just now. Only the message tells:
 * "service temporarily unavailable, please retry", or the SDK's non-JSON
 * fallback naming a 408, 429 or 5xx. The class and code are the same for an
 * expired token or a missing path, which are not retried.
 */
function filesystemCallIsRetriable(err: unknown): boolean {
  if (!(err instanceof FilesystemError)) return false;
  if (/temporarily unavailable|please retry/i.test(err.message)) return true;
  const status = /failed with status (\d+)\b/.exec(err.message);
  if (!status) return false;
  const code = Number(status[1]);
  return code === 408 || code === 429 || (code >= 500 && code <= 599);
}

/**
 * One filesystem call, bounded per attempt and repeated when the API says to
 * retry. A timeout is not retried. The work runs again from scratch, so it
 * must be safe to repeat. onRetry runs once, before the first wait, and its
 * failure must not replace the filesystem error.
 */
async function callFilesystem<T>(
  work: () => Promise<T>,
  what: string,
  onRetry?: () => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await bounded(work(), FILESYSTEM_TIMEOUT_MS, what);
    } catch (err) {
      const delay = FILESYSTEM_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !filesystemCallIsRetriable(err)) throw err;
      if (attempt === 0) await onRetry?.().catch(() => {});
      await sleep(delay);
    }
  }
}

/**
 * Races unbounded SDK work against a deadline. The SDK exposes no abort
 * signal, so a bound that fires abandons the request.
 */
/** A session listing that fails the run closed, rather than parking it. */
function sessionsOf(sprite: Pick<Sprite, "listSessions">): Promise<SpriteSession[]> {
  return bounded(sprite.listSessions(), SESSION_LIST_TIMEOUT_MS, "listing sessions");
}

/**
 * Sprites 2 lists a finished session for thirty more seconds. Sprites 1 drops
 * it at once, and there isActive is false for a quiet command too.
 */
async function runningSessionsOf(sprite: Pick<Sprite, "listSessions" | "backend">): Promise<SpriteSession[]> {
  const sessions = await sessionsOf(sprite);
  return sprite.backend === "sprites_2" ? sessions.filter((session) => session.isActive) : sessions;
}

function bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(`${what} did not finish within ${Math.round(ms / 60_000)} minutes`)),
      ms,
    );
    deadline.unref?.();
    work.then(
      (value) => {
        clearTimeout(deadline);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(deadline);
        reject(err);
      },
    );
  });
}

/**
 * One live command stream, apart from any one connection. exec adopts a fresh
 * spawn, attach an existing session, and the caller iterates stream() either
 * way.
 */
interface OpenSession {
  adoptInitial(sprite: Sprite): void;
  adoptAttached(child: SpriteCommand): void;
  stream(): AsyncGenerator<ExecChunk, void>;
}

type SpriteSession = Awaited<ReturnType<Sprite["listSessions"]>>[number];

/**
 * Finds the session carrying a command, by its first word: the full line
 * carries the prompt, which could match anything. One sprite has one running
 * agent (startRunIfIdle), so the newest match is the run's own.
 */
/**
 * The newest non-tty session whose command line is one of the given lines,
 * alone or followed by arguments.
 */
/** A known native ID is authoritative, including when it is absent. */
export function selectSpriteSession(sessions: SpriteSession[], commandLines: string[], executionId?: string): SpriteSession | undefined {
  return executionId ? sessions.find((session) => session.id === executionId && !session.tty) : newestSessionFor(sessions, commandLines);
}

function newestSessionFor(sessions: SpriteSession[], commandLines: string[]): SpriteSession | undefined {
  return sessions
    .filter((s) => !s.tty && commandLines.some((line) => sessionCommandMatches(s.command, line)))
    .sort((a, b) => b.created.getTime() - a.created.getTime())[0];
}

/**
 * Whether a listed session is the command a line describes. A command spawned
 * from the exec URL is listed by its executable's resolved path (`sleep 12`
 * as `/usr/bin/sleep 12`), so the first word is compared by basename. The
 * line is the whole command or its head, never a prefix of another word.
 */
export function sessionCommandMatches(listed: string, line: string): boolean {
  if (listed === line || listed.startsWith(`${line} `)) return true;
  const [listedHead, listedRest] = splitCommandLine(listed);
  const [lineHead, lineRest] = splitCommandLine(line);
  if (basenameOf(listedHead) !== basenameOf(lineHead)) return false;
  return lineRest === "" || listedRest === lineRest || listedRest.startsWith(`${lineRest} `);
}

function splitCommandLine(command: string): [string, string] {
  const space = command.indexOf(" ");
  return space === -1 ? [command, ""] : [command.slice(0, space), command.slice(space + 1)];
}

function basenameOf(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

/** Resolves on the connection opening, rejects on its error or the deadline. */
function openedWithin(child: SpriteCommand, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("attach timed out")), ms);
    deadline.unref?.();
    child.once("spawn", () => {
      clearTimeout(deadline);
      resolve();
    });
    child.once("error", (err: Error) => {
      clearTimeout(deadline);
      reject(err);
    });
  });
}

/**
 * Closes a connection without signaling the process: kill() would SIGTERM the
 * process a reattach is keeping. Reached by duck type, and the pin test
 * covers the name.
 */
function closeQuietly(child: unknown): void {
  const ws = (child as { wsCmd?: { close?: () => void } }).wsCmd;
  ws?.close?.();
}

/**
 * `keepAlive` holds the timer on the event loop. A reattach backoff is
 * unref'd so it cannot pin an exiting server. A lookup or create retry is
 * not, or a short script exits with the promise pending and its sprite stays
 * billed.
 */
function sleep(ms: number, keepAlive = false): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!keepAlive) timer.unref?.();
  });
}

/**
 * A live copy of this provisioning script, matched by a prefix of its body. A
 * finished session does not count. A live one is joined whoever started it,
 * since a second copy would race it on the same `.git`. "unknown" means the
 * listing failed, which is not "no such session".
 */
async function findProvisionSession(sprite: Sprite, script: string, path?: string): Promise<{ id: string } | null | "unknown"> {
  try {
    const sessions = await sessionsOf(sprite);
    const needle = script.slice(0, 80);
    return (
      sessions
        .filter(
          (session) =>
            !session.tty &&
            session.isActive !== false &&
            (path ? sessionCommandMatches(session.command, launcherCommandLine(path)) :
              sessionCommandMatches(session.command, "sh") && session.command.includes(needle)),
        )
        .sort((a, b) => b.created.getTime() - a.created.getTime())[0] ?? null
    );
  } catch {
    return "unknown";
  }
}

/**
 * One attempt to run a provisioning script, or to collect one already started
 * (sessionId). The keep-awake hold stays with the caller, across the retries.
 */
/**
 * stdout and stderr stay on the error for the run record. The message quotes
 * the last output line, because captureException sends only the message.
 */
function provisioningScriptError(exitCode: number, stdout: string, stderr: string): Error {
  const output = (stderr.trim() !== "" ? stderr : stdout).trim();
  const last = output.split("\n").at(-1)?.trim() ?? "";
  const detail = last.length > 500 ? last.slice(0, 500) : last;
  const message =
    detail === ""
      ? `provisioning script failed with exit code ${exitCode}`
      : `provisioning script failed with exit code ${exitCode}: ${detail}`;
  return Object.assign(new Error(message), { stdout, stderr, exitCode });
}

function collectProvisionSpawn(
  sprite: Sprite,
  command: string,
  args: string[],
  options?: { sessionId: string },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  /**
   * A fresh exec asks the server to keep the process past its socket, which
   * is what a later attempt attaches to. An attach joins a process that
   * already has that grace.
   */
  const child = sprite.spawn(
    command,
    args,
    options?.sessionId ? options : { maxRunAfterDisconnect: EXEC_DISCONNECT_GRACE },
  );
  feedStdin(child);
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      finish();
    };
    const deadline = setTimeout(() => {
      // The kill may go to a dead socket, so nothing waits on it. The reject
      // is the bound.
      void child.kill();
      settle(() =>
        reject(
          Object.assign(
            new Error(
              `provisioning script did not finish within ${PROVISION_SCRIPT_TIMEOUT_MS / 60_000} minutes`,
            ),
            { stdout, stderr },
          ),
        ),
      );
    }, PROVISION_SCRIPT_TIMEOUT_MS);
    deadline.unref?.();
    child.stdout.on("data", (d: Buffer | string) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer | string) => {
      stderr += d.toString();
    });
    child.on("error", (err: Error) => {
      closeQuietly(child);
      settle(() => reject(err));
    });
    child.on("exit", (code: number | null) => {
      settle(() => {
        /**
         * The SDK emits its -1 sentinel when the socket closes before the
         * exit byte, so a negative or missing code is a dropped connection.
         * stdout and stderr ride on the error for describeSandboxError.
         */
        if (code === null || code < 0) {
          reject(
            Object.assign(
              new Error("the connection to the sandbox closed before the provisioning script reported an exit"),
              { stdout, stderr, connectionClosed: true },
            ),
          );
          return;
        }
        if (code !== 0) {
          reject(provisioningScriptError(code, stdout, stderr));
          return;
        }
        resolve({ stdout, stderr, exitCode: code });
      });
    });
  });
}

function runScript(
  sprite: Sprite,
  script: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  /**
   * Provisioning also goes quiet for minutes (an installer, a large clone),
   * and a sandbox pausing under it would leave a half installed toolchain.
   */
  // Sprites 2 counts open exec sessions as activity, even when they are silent.
  const sprites2 = sprite.backend === "sprites_2";
  const awake = sprites2 ? undefined : holdSpriteAwake(sprite, "provision");
  const staged = sprites2 && (!fitsSprite2Args(["sh", "-c", script]) ||
    execUrlBytes("sh", ["-c", script], {}) > EXEC_URL_MAX_BYTES)
    ? `/tmp/bento-provision-${createHash("sha256").update(script).digest("hex")}.sh`
    : undefined;
  const run = (async () => {
    /**
     * Set once a socket closed after the script was running, and kept until a
     * listing answers. While set, a failed listing means wait, never a second
     * copy.
     */
    let reattachOnly = false;
    let carriedClose: Error | null = null;
    let stdout = "";
    let stderr = "";
    const absorb = (err: unknown) => {
      if (typeof err !== "object" || err === null) return;
      const out = (err as { stdout?: unknown }).stdout;
      const errText = (err as { stderr?: unknown }).stderr;
      if (typeof out === "string" && out.trim() !== "") stdout = out;
      if (typeof errText === "string" && errText.trim() !== "") stderr = errText;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        /**
         * A copy already running is joined, on the first attempt too: after a
         * refused upgrade, a dropped socket, or a previous run, the script
         * may still be alive, and another `sh -c` would race it.
         */
        const existing = await findProvisionSession(sprite, script, staged);
        // The latch stays set here: only a listing that says the process is
        // gone clears it.
        if (existing && existing !== "unknown") {
          return await collectProvisionSpawn(sprite, "sh", [], { sessionId: existing.id });
        }
        if (reattachOnly && existing === "unknown") {
          throw (
            carriedClose ??
            Object.assign(
              new Error("the connection to the sandbox closed before the provisioning script reported an exit"),
              { connectionClosed: true },
            )
          );
        }
        reattachOnly = false;
        if (staged) {
          await callFilesystem(() => sprite.filesystem("/").writeFile(staged, script, { mode: 0o600 }), "staging provisioning");
        }
        return await collectProvisionSpawn(sprite, "sh", staged ? [staged] : ["-c", script]);
      } catch (err) {
        absorb(err);
        const closed = provisionConnectionClosed(err);
        const delay = (execHandshakeIsRetriable(err) || closed)
          ? EXEC_HANDSHAKE_RETRY_DELAYS_MS[attempt]
          : undefined;
        if (delay === undefined) {
          if (err instanceof Error && (stdout !== "" || stderr !== "")) Object.assign(err, { stdout, stderr });
          throw presentExecFailure(err, attempt + 1);
        }
        if (closed && err instanceof Error) carriedClose = err;
        // Never cleared here: only a listing that answers clears it.
        if (closed) reattachOnly = true;
        await sleep(delay, true);
      }
    }
  })();
  return run.finally(() => {
    awake?.release();
    if (staged) void removeSpriteFile(sprite, staged).catch(() => {});
  });
}

/**
 * The SDK appends the exec URL, which is the script, so it is removed here. A
 * refused upgrade is described as the command not having started.
 */
function presentExecFailure(err: unknown, attempts: number): Error {
  if (!(err instanceof Error)) return new Error(scrubExecUrl(String(err)));
  const withOutput = err as Error & { stdout?: string; stderr?: string };
  if (provisionConnectionClosed(err)) {
    return Object.assign(
      new Error(
        `the connection to the sandbox closed before the provisioning script reported an exit after ${attempts} attempts`,
      ),
      { stdout: withOutput.stdout, stderr: withOutput.stderr, connectionClosed: true },
    );
  }
  if (!execHandshakeIsRetriable(err)) {
    if (scrubExecUrl(err.message) === err.message) return err;
    return Object.assign(new Error(scrubExecUrl(err.message)), {
      stdout: withOutput.stdout,
      stderr: withOutput.stderr,
    });
  }
  const detail = scrubExecUrl(err.message)
    .replace(/\s*\(url:\s*\[sandbox exec url\]\)/, "")
    .trim();
  return new Error(
    `the sandbox exec connection failed before the command started (${detail}) after ${attempts} attempts`,
  );
}

/**
 * Ends the process's stdin once the connection is open. The SDK sends EOF
 * only when this side ends the stream, and an agent CLI reads a piped stdin
 * to EOF before starting. On "spawn", because EOF is dropped while
 * connecting. Live sessions use exec's own stdin pump.
 */
function feedStdin(child: SpriteCommand): void {
  child.on("spawn", () => {
    child.stdin.end();
  });
}

/**
 * The SDK appends the exec URL to connection errors, and it carries the whole
 * environment, credentials included. These strings reach run transcripts, so
 * the URL must never survive.
 */
function scrubExecUrl(message: string): string {
  // Stops before a closing parenthesis: the SDK wraps the URL in "(url:
  // ...)".
  return message.replace(/wss?:\/\/[^\s)]+/g, "[sandbox exec url]");
}

/**
 * Names a sprite's shape for the meter, using the price list's four names. A
 * configuration matching none is named by its own dimensions, never rounded
 * into a familiar rate.
 */
export function spriteSize(cpus: number, ramMB: number): string {
  const gb = ramMB / 1024;
  if (cpus === 1 && gb === 2) return "small";
  if (cpus === 2 && gb === 4) return "standard";
  if (cpus === 4 && gb === 8) return "large";
  if (cpus === 8 && gb === 16) return "xl";
  return `custom-${cpus}c-${gb}g`;
}
