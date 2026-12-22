import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { execTimeoutMessage, writeStdinLine, type ExecChunk, type ExecOptions, type ProvisionSpec, type SandboxDriver, type SandboxHandle } from "./driver.js";

/**
 * NO isolation: plain host processes in the worktree, for tests and users who
 * opt out of Docker. Never pair with skip-permissions flags on real agent
 * CLIs outside CI.
 */
export class LocalProcessDriver implements SandboxDriver {
  provider = "local-process" as const;
  readonly persistence = {
    filesystemAfterStop: "host-managed",
    hostFailure: "requires-backup",
    processesAfterWake: "host-managed",
    outputReplay: "none",
    networkAfterWake: "host-managed",
    hibernation: "none",
  } as const;
  readonly workspace = "host" as const;
  supportsStdin = true;

  async provision(spec: ProvisionSpec): Promise<SandboxHandle> {
    return {
      externalId: `local-${spec.workspaceKey}`,
      provider: "local-process",
      workdir: spec.hostWorkspacePath,
    };
  }

  /** Checks this server's own PATH, the one `exec` spawns with, not a login shell's. */
  async checkTools(binaries: readonly string[]): Promise<Record<string, boolean>> {
    const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    const entries = await Promise.all(binaries.map(async (binary) => [binary, await onPath(binary, dirs)] as const));
    return Object.fromEntries(entries);
  }

  async *exec(handle: SandboxHandle, argv: string[], opts?: ExecOptions): AsyncIterable<ExecChunk> {
    const [cmd, ...args] = argv;
    if (!cmd) throw new Error("empty argv");
    const child = spawn(cmd, args, {
      cwd: opts?.cwd ?? handle.workdir,
      env: { ...process.env, ...opts?.env },
      stdio: [opts?.stdin ? "pipe" : "ignore", "pipe", "pipe"] as ["pipe" | "ignore", "pipe", "pipe"],
    });

    // Live sessions: the iterable ending closes stdin.
    if (opts?.stdin && child.stdin) {
      const input = child.stdin;
      void (async () => {
        try {
          for await (const line of opts.stdin!) {
            if (input.destroyed) break;
            await writeStdinLine(input, line);
          }
        } catch {
          // Process died first; the exit chunk tells the story.
        } finally {
          input.end();
        }
      })();
    }

    const queue: ExecChunk[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    const push = (chunk: ExecChunk) => {
      queue.push(chunk);
      notify?.();
    };

    // stdout/stderr are always "pipe" above; only stdin varies.
    child.stdout!.on("data", (d: Buffer) => push({ kind: "stdout", data: d.toString("utf8") }));
    child.stderr!.on("data", (d: Buffer) => push({ kind: "stderr", data: d.toString("utf8") }));
    child.on("error", (err) => {
      push({ kind: "stderr", data: String(err) });
      push({ kind: "exit", exitCode: 127 });
      done = true;
      notify?.();
    });
    child.on("close", (code) => {
      push({ kind: "exit", exitCode: code ?? -1 });
      done = true;
      notify?.();
    });

    // A cancel kills the child the same way a timeout does.
    const onAbort = () => child.kill("SIGTERM");
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    const timeout = opts?.timeoutMs
      ? setTimeout(() => {
          push({ kind: "stderr", data: execTimeoutMessage(opts.timeoutMs!) });
          child.kill("SIGKILL");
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
      if (!done) child.kill("SIGKILL");
    }
  }

  async destroy(): Promise<void> {
  }
}

/** Whether `binary` names an executable file in one of `dirs` (or is a path to one). */
async function onPath(binary: string, dirs: readonly string[]): Promise<boolean> {
  const executable = (path: string) =>
    access(path, constants.X_OK).then(
      () => true,
      () => false,
    );
  if (binary.includes("/")) return isAbsolute(binary) ? executable(binary) : false;
  for (const dir of dirs) {
    if (await executable(join(dir, binary))) return true;
  }
  return false;
}
