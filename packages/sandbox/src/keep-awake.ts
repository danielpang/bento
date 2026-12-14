import { randomUUID } from "node:crypto";
import type { Sprite } from "@fly/sprites";

/**
 * Holds a Sprite awake while a command runs. A Sprite counts only output as
 * activity and a pause ends every exec'd process. A live task in the Tasks
 * API, reached on the management socket from inside the sandbox, keeps it up.
 * Not defuseKeepalive in sprite.ts, which is about a quiet socket.
 */

/**
 * How long a sandbox stays awake, and billed, after its server dies mid run.
 * Long enough to ride out a few missed refreshes. The platform caps a task at
 * an hour.
 */
const TASK_EXPIRE = "5m";

/** Four refreshes in a row must fail before a live run loses its hold. */
const REFRESH_MS = 60_000;

/** So a management socket that stops answering cannot pile requests up. */
const CALL_TIMEOUT_MS = 30_000;

/** A live hold. Releasing is idempotent. */
export interface AwakeHold {
  readonly taskName: string;
  release(): void;
}

/**
 * Best effort: every call is swallowed, because a refusing management socket
 * must never fail a run. The first failure is logged once.
 */
export function holdSpriteAwake(sprite: Sprite, label = "run"): AwakeHold {
  const taskName = `bento-${sanitize(label)}-${randomUUID().slice(0, 8)}`;
  let released = false;
  let warned = false;

  /**
   * One chain, so a release that lands while registration is in flight still
   * deletes the task it creates.
   */
  let chain: Promise<void> = Promise.resolve();
  const queue = (what: string, script: string): Promise<void> => {
    chain = chain.then(async () => {
      try {
        await sprite.execFileHTTP("sh", ["-c", script], { timeout: CALL_TIMEOUT_MS });
      } catch (err) {
        /**
         * Once per hold, and to the server log: the operator's problem, not
         * transcript.
         */
        if (!warned) {
          warned = true;
          console.warn(
            `could not ${what} the keep-awake task on ${sprite.name}; it may pause mid run:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    });
    return chain;
  };

  void queue("register", taskRequest("POST", "/v1/tasks", { name: taskName, expire: TASK_EXPIRE }));

  const timer = setInterval(() => {
    if (released) return;
    // PUT renews. The POST behind it covers a task that already expired.
    void queue(
      "refresh",
      `${taskRequest("PUT", `/v1/tasks/${taskName}`, { expire: TASK_EXPIRE })} || ${taskRequest("POST", "/v1/tasks", {
        name: taskName,
        expire: TASK_EXPIRE,
      })}`,
    );
  }, REFRESH_MS);
  timer.unref?.();

  return {
    taskName,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      // Queued so it lands after the registration. The expiry is the
      // backstop.
      void queue("release", taskRequest("DELETE", `/v1/tasks/${taskName}`));
    },
  };
}

/**
 * One management socket call as a shell command. `sprite-env curl` is the
 * image's shorthand, with the explicit form behind it for an image without
 * the shim. `-f` makes an HTTP error a non-zero exit. Exported so
 * sprite.e2e.test.ts runs these exact requests on a real machine.
 */
export function taskRequest(method: string, path: string, body?: Record<string, string>): string {
  const args = ["-fsS", "-X", method];
  if (body) args.push("-H", quote("Content-Type: application/json"), "-d", quote(JSON.stringify(body)));
  const flags = args.join(" ");
  return (
    `{ if command -v sprite-env >/dev/null 2>&1; then ` +
    `sprite-env curl ${flags} ${path}; ` +
    `else ` +
    `curl ${flags} --unix-socket /.sprite/api.sock -H ${quote("Host: sprite")} http://sprite${path}; ` +
    `fi; }`
  );
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Interpolated into a shell command and a URL path, so only characters that
 * mean nothing in either.
 */
function sanitize(label: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 24) || "run";
}
