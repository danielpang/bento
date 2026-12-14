import type { ExecChunk, SandboxDriver, SandboxHandle } from "@bento/sandbox";

/**
 * What a task's machine held before a new run: "none", "stopped" (one was
 * running and is gone), or "running" (it could not be stopped or the sandbox
 * could not say, so no second agent may start).
 */
export type LeftoverAgent = "none" | "stopped" | "running" | "unanswered";

/** How long a told-to-stop agent gets to exit before it counts as still running. */
export const LEFTOVER_AGENT_STOP_MS = 30_000;

/**
 * Stops an agent an earlier run of the task left in its machine: a restart
 * that could not reattach closes the run row but not the process. Attach
 * finds the session by command, abort kills it, a second attach confirms. No
 * answer counts as "running".
 */
export async function stopLeftoverAgent(
  driver: Pick<SandboxDriver, "attach">,
  handle: SandboxHandle,
  commands: string[][],
  options: { stopMs?: number; attachRetryMs?: number } = {},
): Promise<LeftoverAgent> {
  if (!driver.attach) return "none";
  let stopped = false;
  for (const argv of commands) {
    const outcome = await stopOne(driver as Required<Pick<SandboxDriver, "attach">>, handle, argv, options);
    if (outcome === "running" || outcome === "unanswered") return outcome;
    if (outcome === "stopped") stopped = true;
  }
  return stopped ? "stopped" : "none";
}

/** Retries before no answer counts as "running", to ride out a provider blip. */
const ATTACH_ATTEMPTS = 3;

async function stopOne(
  driver: Required<Pick<SandboxDriver, "attach">>,
  handle: SandboxHandle,
  argv: string[],
  options: { stopMs?: number; attachRetryMs?: number },
): Promise<LeftoverAgent> {
  const stopMs = options.stopMs ?? LEFTOVER_AGENT_STOP_MS;
  const controller = new AbortController();
  const stream = await attachWithRetry(
    () => driver.attach(handle, argv, { signal: controller.signal, timeoutMs: stopMs }),
    options.attachRetryMs ?? 2_000,
  );
  // A listing that never answers is reported apart from an agent that refused
  // to stop, so the run record names the sandbox.
  if (stream === "listing-timeout") return "unanswered";
  if (stream === "unanswered") return "running";
  if (!stream) return "none";

  controller.abort();
  const exited = await drainUntilExit(stream, stopMs);
  if (!exited) return "running";
  const again = await attachWithRetry(() => driver.attach(handle, argv, { timeoutMs: stopMs }), options.attachRetryMs ?? 2_000);
  if (again === "listing-timeout") return "unanswered";
  if (again === "unanswered") return "running";
  if (!again) return "stopped";
  void Promise.resolve(again[Symbol.asyncIterator]().return?.()).catch(() => {});
  return "running";
}

async function attachWithRetry(
  attach: () => Promise<AsyncIterable<ExecChunk> | null>,
  retryMs: number,
): Promise<AsyncIterable<ExecChunk> | null | "unanswered" | "listing-timeout"> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await attach();
    } catch (err) {
      // The session listing is already bounded, so a timeout is not retried:
      // that would only hold the worker slot.
      if (sessionListTimedOut(err)) return "listing-timeout";
      if (attempt >= ATTACH_ATTEMPTS) return "unanswered";
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/** The sprite driver's bound on listSessions, matched by its message. */
function sessionListTimedOut(err: unknown): boolean {
  return err instanceof Error && /listing sessions did not finish within/.test(err.message);
}

async function drainUntilExit(stream: AsyncIterable<ExecChunk>, ms: number): Promise<boolean> {
  const iterator = stream[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const read = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done || next.value.kind === "exit") return true;
    }
  })().catch(() => false);
  const exited = await Promise.race([read, timedOut]);
  clearTimeout(timer);
  if (!exited) void Promise.resolve(iterator.return?.()).catch(() => {});
  return exited;
}
