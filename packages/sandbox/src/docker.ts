import type Docker from "dockerode";
import { randomUUID } from "node:crypto";
import { createDockerClient } from "./docker-client.js";
import { collectExec, execTimeoutMessage, writeStdinLine, type ExecChunk, type ExecOptions, type ProvisionSpec, type SandboxDriver, type SandboxHandle } from "./driver.js";
import { DURABLE_DIR, DURABLE_READER, DURABLE_RUNNER, LIVE_DURABLE_FINDER, SANDBOX_NODE, parseDurableRecord } from "./docker-durable.js";

const DEFAULT_IMAGE = "bento-sandbox:dev";

/**
 * The daemon can stop answering without closing its socket (a frozen OrbStack
 * VM), so every Docker API call is bounded.
 */
const DOCKER_CALL_TIMEOUT_MS = 30_000;
/** How long a durable run's stop may take before its reader is ended without the exit record. */
const DURABLE_STOP_DEADLINE_MS = 15_000;
/** How long the reader is given to deliver the exit record a stop wrote. */
const DURABLE_EXIT_GRACE_MS = 2_000;
/** Silence after which a durable run asks whether its container is still up. */
const DEFAULT_LIVENESS_MS = 60_000;
export const SANDBOX_STOPPED_MESSAGE = "The sandbox stopped while the command was running.";

/** Maps host.docker.internal to the host, so a sandbox can reach the gateway. */
export const HOST_GATEWAY_ALIAS = "host.docker.internal:host-gateway";

/**
 * One long-lived container per feature, its worktree mounted at /workspace.
 * Each run is a docker exec, so deps and caches persist across stages.
 */
export class DockerDriver implements SandboxDriver {
  /**
   * Named by the operator (BENTO_SANDBOX_RESTRICTED_NETWORK), because the
   * egress rules live on the network.
   */
  private restrictedNetwork: string | undefined;
  provider = "docker" as const;
  readonly persistence = {
    filesystemAfterStop: "preserved",
    hostFailure: "requires-backup",
    processesAfterWake: "restart",
    outputReplay: "durable-record",
    networkAfterWake: "preserved",
    hibernation: "none",
  } as const;
  readonly workspace = "host" as const;
  supportsStdin = true;
  private docker: Docker;
  private livenessMs: number;

  constructor(docker?: Docker, restrictedNetwork?: string, options?: { livenessMs?: number }) {
    this.docker = docker ?? createDockerClient();
    this.restrictedNetwork = restrictedNetwork;
    this.livenessMs = options?.livenessMs ?? DEFAULT_LIVENESS_MS;
  }

  /** Only when the operator has named a network to use for it. */
  get supportsRestrictedNetwork(): boolean {
    return Boolean(this.restrictedNetwork);
  }

  containerName(workspaceKey: string): string {
    return `bento-sbx-${workspaceKey}`;
  }

  async provision(spec: ProvisionSpec): Promise<SandboxHandle> {
    const name = this.containerName(spec.workspaceKey);
    const image = spec.image ?? DEFAULT_IMAGE;
    const binds = [
      `${spec.hostWorkspacePath}:/workspace`,
      ...(spec.mounts ?? []).map(
        (m) => `${m.hostPath}:${m.containerPath}${m.readOnly === false ? "" : ":ro"}`,
      ),
    ];

    const existing = this.docker.getContainer(name);
    try {
      const info = await existing.inspect();
      // HostConfig is immutable, so a container without the gateway host
      // alias is rebuilt.
      const hasGatewayHost = (info.HostConfig?.ExtraHosts ?? []).includes(HOST_GATEWAY_ALIAS);
      if (hasGatewayHost && sameBinds(info.HostConfig?.Binds ?? [], binds)) {
        if (!info.State.Running) await existing.start();
        return { externalId: info.Id, provider: "docker", workdir: "/workspace", createdSandbox: false };
      }
      // Mounts changed, so it is rebuilt: reusing it would run the agent in
      // an old workspace with old credentials.
      await existing.remove({ force: true });
    } catch {
    }

    const container = await this.docker.createContainer({
      name,
      Image: image,
      Cmd: ["sleep", "infinity"],
      Labels: {
        "dev.bento.project": spec.projectId,
        "dev.bento.workspace": spec.workspaceKey,
      },
      Env: Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`),
      WorkingDir: "/workspace",
      HostConfig: {
        Binds: binds,
        // Maps only host.docker.internal, and widens nothing else the sandbox
        // can dial.
        ExtraHosts: [HOST_GATEWAY_ALIAS],
        // Modest defaults; agent profiles can raise these later.
        Memory: 4 * 1024 * 1024 * 1024,
        NanoCpus: 2_000_000_000,
        /**
         * A locked down organization runs on the operator's restricted
         * network. Without one, provisioning has already refused.
         */
        ...(spec.network === "restricted" && this.restrictedNetwork
          ? { NetworkMode: this.restrictedNetwork }
          : {}),
      },
    });
    await container.start();
    const info = await container.inspect();
    return { externalId: info.Id, provider: "docker", workdir: "/workspace", createdSandbox: true };
  }

  async *exec(handle: SandboxHandle, argv: string[], opts?: ExecOptions): AsyncIterable<ExecChunk> {
    if (opts?.sessionKey) {
      yield* this.execDurable(handle, argv, opts);
      return;
    }
    if (opts?.signal?.aborted) {
      yield { kind: "stderr", data: "cancelled" };
      yield { kind: "exit", exitCode: -1 };
      return;
    }
    const container = this.docker.getContainer(handle.externalId);
    // Inherited by child processes, including detached background commands.
    // Docker's exec PID is a host PID; it cannot safely be killed inside the container.
    const executionId = randomUUID();
    const exec = await withDeadline(container.exec({
      Cmd: argv,
      AttachStdin: opts?.stdin !== undefined,
      AttachStdout: true,
      AttachStderr: true,
      WorkingDir: opts?.cwd ?? handle.workdir,
      /**
       * Claude Code needs IS_SANDBOX to accept --dangerously-skip-permissions
       * as root, which the image runs as.
       */
      Env: [
        "IS_SANDBOX=1",
        ...Object.entries(opts?.env ?? {}).map(([k, v]) => `${k}=${v}`),
        `BENTO_EXEC_ID=${executionId}`,
      ],
    }), "docker exec create");
    const stream = await withDeadline(
      exec.start({ hijack: true, stdin: opts?.stdin !== undefined }),
      "docker exec start",
      (late) => late.destroy(),
    );

    // Live sessions: the iterable ending is end-of-input.
    if (opts?.stdin) {
      void (async () => {
        try {
          for await (const line of opts.stdin!) {
            if (stream.destroyed) break;
            await writeStdinLine(stream, line);
          }
        } catch {
          // The stream died first; the exit chunk tells the story.
        } finally {
          try {
            stream.end();
          } catch {
          }
        }
      })();
    }

    const queue: ExecChunk[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    let stopping: Promise<void> | undefined;
    const push = (chunk: ExecChunk) => {
      queue.push(chunk);
      notify?.();
    };
    const finish = (exitCode: number) => {
      if (done) return;
      done = true;
      push({ kind: "exit", exitCode });
    };
    const stop = (reason: string) => {
      if (done || stopping) return;
      push({ kind: "stderr", data: reason });
      stopping = (async () => {
        try {
          await stopDockerExec(container, executionId);
        } catch (error) {
          push({ kind: "stderr", data: `Could not stop sandbox processes: ${String(error)}` });
        } finally {
          finish(-1);
          stream.destroy();
        }
      })();
    };

    // Docker multiplexes stdout/stderr over one stream; demux into chunks.
    const stdout = new CollectingStream((data) => push({ kind: "stdout", data }));
    const stderr = new CollectingStream((data) => push({ kind: "stderr", data }));
    this.docker.modem.demuxStream(stream, stdout, stderr);

    stream.on("end", async () => {
      if (stopping || done) return;
      try {
        const info = await withDeadline(exec.inspect(), "docker exec inspect");
        if (!stopping) finish(info.ExitCode ?? -1);
      } catch (err) {
        stop(String(err));
      }
    });
    stream.on("error", (err: Error) => {
      stop(String(err));
    });

    const onAbort = () => stop("cancelled");
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts?.signal?.aborted) onAbort();

    const timeout = opts?.timeoutMs
      ? setTimeout(() => {
          stop(execTimeoutMessage(opts.timeoutMs!));
        }, opts.timeoutMs)
      : null;

    try {
      while (true) {
        while (queue.length > 0) {
          const chunk = queue.shift()!;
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
      if (timeout) clearTimeout(timeout);
      opts?.signal?.removeEventListener("abort", onAbort);
      if (!done) stop("execution stream closed");
      await stopping;
      stream.destroy();
    }
  }

  private async *execDurable(handle: SandboxHandle, argv: string[], opts: ExecOptions): AsyncIterable<ExecChunk> {
    if (opts.signal?.aborted) {
      yield { kind: "stderr", data: "cancelled" };
      yield { kind: "exit", exitCode: -1 };
      return;
    }
    const key = durableKey(opts.sessionKey);
    await opts.onExecution?.({ provider: "docker", id: key });
    const container = this.docker.getContainer(handle.externalId);
    const execution = await withDeadline(container.exec({
      Cmd: [SANDBOX_NODE, "-e", DURABLE_RUNNER, JSON.stringify({
        key, argv, cwd: opts.cwd ?? handle.workdir, stdin: Boolean(opts.stdin),
      })],
      WorkingDir: opts.cwd ?? handle.workdir,
      Env: ["IS_SANDBOX=1", `BENTO_EXEC_ID=${key}`, ...Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`)],
    }), "docker exec create");
    const detached = await withDeadline(execution.start({ Detach: true }), "docker exec start", (late) => late.destroy());
    detached.resume();
    if (!(await this.waitForDurableRun(handle, key))) throw new Error("sandbox run did not start");
    yield* this.durableStream(handle, key, opts);
  }

  async attach(
    handle: SandboxHandle,
    argv: string[],
    opts?: ExecOptions,
  ): Promise<AsyncIterable<ExecChunk> | null> {
    if (opts?.execution && opts.execution.provider !== "docker") throw new Error("Execution belongs to another provider");
    if (!opts?.execution && !opts?.sessionKey) {
      // By command alone, as the leftover agent check asks: only a live runner counts.
      const [command] = argv;
      if (!command) throw new Error("empty argv");
      const key = await this.liveDurableRunFor(handle, command);
      return key ? this.durableStream(handle, key, opts) : null;
    }
    const key = durableKey(opts?.execution?.id ?? opts?.sessionKey);
    if (!(await this.waitForDurableRun(handle, key))) return null;
    await opts?.onExecution?.({ provider: "docker", id: key });
    return this.durableStream(handle, key, opts);
  }

  private async liveDurableRunFor(handle: SandboxHandle, command: string): Promise<string | null> {
    const result = await collectExec(this.exec(handle, [SANDBOX_NODE, "-e", LIVE_DURABLE_FINDER, command], { timeoutMs: 10_000 }));
    if (result.exitCode !== 0) throw new Error(`could not list durable runs: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    const key = result.stdout.trim();
    return key ? durableKey(key) : null;
  }

  private async waitForDurableRun(handle: SandboxHandle, key: string): Promise<boolean> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const check = await collectExec(this.exec(handle, ["test", "-f", `${DURABLE_DIR}/${key}/ready`], {
        timeoutMs: 5000,
      }));
      if (check.exitCode === 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  private async *durableStream(handle: SandboxHandle, key: string, opts?: ExecOptions): AsyncIterable<ExecChunk> {
    const container = this.docker.getContainer(handle.externalId);
    let finished = false;
    let stopping: Promise<void> | undefined;
    // Set when the run must end without its exit record, as its exit reason.
    let forced: string | undefined;
    const reader = new AbortController();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (ms: number, fn: () => void) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      timers.push(timer);
    };
    const force = (reason: string) => {
      if (finished || forced !== undefined) return;
      forced = reason;
      reader.abort();
    };
    const stop = (reason: string) => {
      if (finished || stopping) return;
      stopping = (async () => {
        try {
          await stopDockerExec(container, key);
        } catch {
          // A container that is gone has nothing left to stop.
        }
        try {
          const payload = JSON.stringify({ kind: "stderr", data: Buffer.from(reason).toString("base64"), seq: 0 }) + "\n"
            + JSON.stringify({ kind: "exit", exitCode: -1, seq: 0 }) + "\n";
          await collectExec(this.exec(handle, [SANDBOX_NODE, "-e",
            "require('node:fs').appendFileSync(process.argv[1], Buffer.from(process.argv[2], 'base64'))",
            `${DURABLE_DIR}/${key}/events`, Buffer.from(payload).toString("base64")], { timeoutMs: 5000 }));
        } catch {
          // The reader is ended below instead.
        }
      })();
      // A daemon that stopped answering, or a gone container, never delivers
      // the record.
      void stopping.then(() => later(DURABLE_EXIT_GRACE_MS, () => force(reason)));
      later(DURABLE_STOP_DEADLINE_MS, () => force(reason));
    };
    const onAbort = () => stop("cancelled");
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts?.signal?.aborted) onAbort();
    const timeout = opts?.timeoutMs
      ? setTimeout(() => stop(`exec timeout: the command reached its ${opts.timeoutMs! / 1000} second limit`), opts.timeoutMs)
      : null;

    // Silence alone says nothing. A container that is no longer up does.
    let heard = true;
    let checking = false;
    const liveness = setInterval(() => {
      if (heard || checking || finished || forced !== undefined) {
        heard = false;
        return;
      }
      checking = true;
      this.running(handle)
        .then((up) => {
          if (!up) force(SANDBOX_STOPPED_MESSAGE);
        })
        .catch(() => {
          // Not an answer. The run's own timeout still applies.
        })
        .finally(() => {
          checking = false;
        });
    }, this.livenessMs);
    liveness.unref?.();

    if (opts?.stdin) {
      void (async () => {
        try {
          for await (const line of opts.stdin!) {
            if (finished || stopping) break;
            const data = Buffer.from(line.endsWith("\n") ? line : `${line}\n`).toString("base64");
            await collectExec(this.exec(handle, [SANDBOX_NODE, "-e",
              "require('node:fs').appendFileSync(process.argv[1], JSON.stringify({kind:'line',data:process.argv[2]})+'\\n')",
              `${DURABLE_DIR}/${key}/input`, data], { timeoutMs: 5000 }));
          }
          if (!finished && !stopping) {
            await collectExec(this.exec(handle, [SANDBOX_NODE, "-e",
              "require('node:fs').appendFileSync(process.argv[1], JSON.stringify({kind:'end'})+'\\n')",
              `${DURABLE_DIR}/${key}/input`], { timeoutMs: 5000 }));
          }
        } catch {
          // A closed server loses its writer; the sandbox process and
          // input record remain for the successor's writer.
        }
      })();
    }

    let pending = "";
    try {
      for await (const chunk of this.exec(handle, [SANDBOX_NODE, "-e", DURABLE_READER, key, String(opts?.afterCursor ?? 0)], {
        signal: reader.signal,
      })) {
        heard = true;
        if (forced !== undefined) {
          if (chunk.kind !== "exit") continue;
          yield { kind: "stderr", data: forced };
          yield { kind: "exit", exitCode: -1 };
          return;
        }
        if (chunk.kind === "exit") {
          if (!finished) throw new Error(`durable output reader exited with ${chunk.exitCode}`);
          break;
        }
        if (chunk.kind === "stderr") {
          yield chunk;
          continue;
        }
        pending += chunk.data;
        let newline;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          const record = parseDurableRecord(line);
          if (record.kind === "exit") {
            finished = true;
            yield { kind: "exit", exitCode: record.exitCode, cursor: record.seq };
            return;
          }
          if (record.seq > (opts?.afterCursor ?? 0)) {
            yield { kind: record.kind, data: record.data, cursor: record.seq };
          }
        }
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      clearInterval(liveness);
      for (const timer of timers) clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
      // A forced end is one whose cleanup is not answering.
      if (forced === undefined) await stopping;
    }
  }

  async running(handle: SandboxHandle): Promise<boolean> {
    try {
      const info = await withDeadline(this.docker.getContainer(handle.externalId).inspect(), "docker inspect");
      return Boolean(info.State?.Running);
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return false;
      throw err;
    }
  }

  async freeDiskBytes(): Promise<number | null> {
    const [running] = await this.docker.listContainers({ filters: { name: ["bento-sbx-"], status: ["running"] } });
    if (!running) return null;
    const handle: SandboxHandle = { externalId: running.Id, provider: "docker", workdir: "/" };
    const result = await collectExec(this.exec(handle, ["df", "-Pk", "/"], { timeoutMs: 5000 }));
    return result.exitCode === 0 ? parseDfAvailableBytes(result.stdout) : null;
  }

  /** Asked of the sandbox image, where agents run, not of this machine. */
  async checkTools(binaries: readonly string[], image?: string): Promise<Record<string, boolean> | null> {
    // Names arrive as arguments rather than inside the script, so no
    // tool name can ever be read as shell.
    const script = 'for tool in "$@"; do command -v "$tool" >/dev/null 2>&1 && echo "$tool"; done';
    let container;
    try {
      container = await this.docker.createContainer({
        Image: image ?? DEFAULT_IMAGE,
        Cmd: ["sh", "-lc", script, "sh", ...binaries],
        // A TTY returns the log unframed, so nothing needs demuxing.
        Tty: true,
      });
    } catch {
      // No such image, or no daemon. Unanswerable, not "missing".
      return null;
    }
    try {
      await container.start();
      await container.wait();
      const logs = await container.logs({ stdout: true, stderr: false });
      const found = new Set(String(logs).split(/\s+/).filter(Boolean));
      return Object.fromEntries(binaries.map((binary) => [binary, found.has(binary)]));
    } catch {
      return null;
    } finally {
      await container.remove({ force: true }).catch(() => {});
    }
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const container = this.docker.getContainer(handle.externalId);
    try {
      await container.remove({ force: true });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }
  }
}

/** Closing a Docker exec socket only detaches. Explicitly stop this exec and its children. */
async function stopDockerExec(container: Docker.Container, executionId: string): Promise<void> {
  const command = await withDeadline(container.exec({
    Cmd: ["sh", "-c", `
set -eu
command -v grep >/dev/null
bento_marker="BENTO_EXEC_ID=$1"
for pass in 1 2 3; do
  for process in /proc/[0-9]*; do
    if grep -zqxF -- "$bento_marker" "$process/environ" 2>/dev/null; then
      kill -KILL "\${process##*/}" 2>/dev/null || true
    fi
  done
done
`, "bento-stop-exec", executionId],
    AttachStdout: true,
    AttachStderr: true,
  }), "process cleanup", undefined, 5000);
  const stream = await withDeadline(command.start({ hijack: true }), "process cleanup", (late) => late.destroy(), 5000);
  const timer = setTimeout(() => stream.destroy(new Error("process cleanup timed out")), 5000);
  try {
    // The script never prints process environments or credentials.
    for await (const _chunk of stream) { /* Drain Docker's framed output. */ }
    const info = await withDeadline(command.inspect(), "process cleanup", undefined, 5000);
    if (info.ExitCode !== 0) throw new Error(`process cleanup exited with ${info.ExitCode}`);
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
}

/** The "Available" column of `df -Pk`, in bytes. */
export function parseDfAvailableBytes(output: string): number | null {
  const row = output.trim().split("\n").at(-1)?.trim().split(/\s+/);
  const kb = row && row.length >= 4 ? Number(row[3]) : NaN;
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

/** `discard` releases what the call returns if it answers after the deadline. */
function withDeadline<T>(
  call: Promise<T>,
  what: string,
  discard?: (late: T) => void,
  ms: number = DOCKER_CALL_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error(`${what} timed out: Docker did not answer within ${Math.round(ms / 1000)} seconds`));
    }, ms);
    timer.unref?.();
    call.then(
      (value) => {
        clearTimeout(timer);
        if (expired) discard?.(value);
        else resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (!expired) reject(err);
      },
    );
  });
}

/**
 * Order aside. Both sides come from the same generator, so string set
 * equality is enough.
 */
export function sameBinds(actual: string[], wanted: string[]): boolean {
  if (actual.length !== wanted.length) return false;
  const have = new Set(actual);
  return wanted.every((b) => have.has(b));
}

import { Writable } from "node:stream";

class CollectingStream extends Writable {
  constructor(private onData: (data: string) => void) {
    super();
  }
  override _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.onData(chunk.toString("utf8"));
    cb();
  }
}

function durableKey(key: string | undefined): string {
  if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error("invalid durable sandbox run key");
  return key;
}
