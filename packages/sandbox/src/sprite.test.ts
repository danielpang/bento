import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { APIError, FilesystemError, Sprite as SpriteClass, SpriteCommand, SpritesClient, type Sprite } from "@fly/sprites";
import { AGENT_BINARIES, agentToolchainScript } from "./agent-toolchain.js";

/**
 * The check is the top of the install, so a fake tells them apart by the
 * check's opening comment.
 */
const isCheck = (script: string): boolean => script.includes("bento-toolchain-check");
const isInstall = (script: string): boolean => script.includes("\nSTAMPS=") && !isCheck(script);
import { LineChannel, ProvisionFailure, collectExec, type ToolchainInstallFailure } from "./driver.js";
import {
  FILESYSTEM_RETRY_DELAYS_MS,
  SPRITES_2_API_VERSION,
  SpriteDriver,
  selectSpriteSession,
  EXEC_HANDSHAKE_RETRY_DELAYS_MS,
  SESSION_LIST_TIMEOUT_MS,
  EXEC_URL_MAX_BYTES,
  execUrlBytes,
  launcherScript,
  planExecLaunch,
  SPRITE_ACQUIRE_RATE_LIMIT_WAITS,
  SPRITE_ACQUIRE_RETRY_DELAYS_MS,
  SPRITE_DESTROY_RETRY_DELAYS_MS,
  SPRITE_LOOKUP_RETRY_DELAYS_MS,
  SPRITE_LOOKUP_TIMEOUT_MS,
  sandboxErrorKind,
  sessionCommandMatches,
  spriteExistsWithRetry,
  spriteName,
} from "./sprite.js";

/**
 * The sprite lists a direct spawn by its executable's resolved path (`sleep
 * 12` as `/usr/bin/sleep 12`) and a launcher's exec as typed. Both must
 * match, and nothing else.
 */
test("a listed session matches its command whether the sprite resolved the executable or not", () => {
  assert.equal(sessionCommandMatches("claude -p --input-format stream-json", "claude"), true);
  assert.equal(sessionCommandMatches("sleep 12", "sleep"), true);
  assert.equal(sessionCommandMatches("sh /tmp/bento-launch-k.sh", "sh /tmp/bento-launch-k.sh"), true);
  assert.equal(sessionCommandMatches("/usr/bin/sleep 12", "sleep"), true);
  assert.equal(sessionCommandMatches("/usr/local/bin/claude -p --input-format stream-json", "claude"), true);
  assert.equal(sessionCommandMatches("/usr/bin/git bundle create /tmp/x.bundle HEAD", "git bundle create /tmp/x.bundle"), true);
  // A word that begins another is not it, resolved or not.
  assert.equal(sessionCommandMatches("sleeper 12", "sleep"), false);
  assert.equal(sessionCommandMatches("/usr/bin/sleeper 12", "sleep"), false);
  // A line with arguments wants those arguments.
  assert.equal(sessionCommandMatches("/usr/bin/sleep 12", "sleep 20"), false);
  assert.equal(sessionCommandMatches("/usr/bin/git status", "git bundle create /tmp/x.bundle"), false);
  // A different program at the same basename's path depth is not it either.
  assert.equal(sessionCommandMatches("/usr/bin/node /x.js", "claude"), false);
});

/**
 * The workflow deletes the e2e sprite by name when the job is cancelled, so
 * two places derive one name. Pinned here because this test runs in ordinary
 * CI.
 */
test("the sandbox e2e workflow deletes the sprite that test creates", async () => {
  const workflow = await readFile(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../.github/workflows/sandbox-e2e.yml"),
    "utf8",
  );
  const e2e = await readFile(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "sprite.e2e.test.ts"),
    "utf8",
  );

  // The name the workflow's cleanup step deletes.
  const cleaned = spriteName("e2e-${{ github.run_id }}-${{ github.run_attempt }}");
  assert.ok(
    workflow.includes(cleaned),
    `the workflow does not delete ${cleaned}, so a cancelled run would leak its sprite`,
  );
  for (const variable of ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]) {
    assert.match(e2e, new RegExp(variable), `the e2e test no longer names its sprite after ${variable}`);
  }

  // It runs on a schedule, so a path that stopped resolving would go
  // unnoticed.
  const invoked = workflow.match(/scripts\/[\w.-]+\.ts/)?.[0];
  assert.ok(invoked, "the workflow no longer runs a cleanup script");
  await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", invoked), "utf8");
});

/** Lets pending microtasks and immediates run, twice over for chains. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * On a fake clock. Each delay is armed only after the previous attempt
 * rejects, so the clock advances one wait at a time.
 */
async function provisionWithFilesystemRetries(
  t: { mock: { timers: { enable(opts: { apis: Array<"setTimeout" | "setInterval"> }): void; tick(ms: number): void } } },
  driver: SpriteDriver,
  spec: Parameters<SpriteDriver["provision"]>[0] = {
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  },
): Promise<unknown> {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const outcome = driver.provision(spec).then(
    (value) => value,
    (err: unknown) => err,
  );
  await settle();
  await settle();
  for (const delay of FILESYSTEM_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay);
    await settle();
    await settle();
  }
  return outcome;
}

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill(): void;
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

/**
 * Supplies the default execFileHTTP every command calls to hold the machine
 * awake, and returns its calls. A stub's own execFileHTTP wins.
 */
function stubClient(driver: SpriteDriver, sprite: unknown): { taskCalls: string[] } {
  const target = sprite as {
    execFileHTTP?: (file: string, args: string[]) => Promise<unknown>;
  };
  const taskCalls: string[] = [];
  if (!target.execFileHTTP) {
    target.execFileHTTP = async (_file: string, args: string[]) => {
      taskCalls.push(args[1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    };
  }
  (driver as unknown as { client: { getSprite(name: string): Promise<unknown> } }).client = {
    async getSprite() {
      return sprite;
    },
  };
  return { taskCalls };
}

test("Sprite provisioning transfers a credential-free repository bundle", async () => {
  const writes: { path: string; data: Buffer }[] = [];
  const scripts: string[] = [];
  const removed: string[] = [];
  const messages: string[] = [];
  const sprite = {
    // Records argv: the SDK's exec() is not a shell, it splits on whitespace
    // and execs the first word.
    spawn(file: string, args: string[]) {
      assert.equal(file, "sh");
      assert.equal(args[0], "-c");
      scripts.push(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async writeFile(path: string, data: Buffer) {
          writes.push({ path, data });
        },
        async rm(path: string) {
          removed.push(path);
        },
        async readdir() {
          return [
            { name: "api", isDirectory: () => true },
            { name: "removed-repository", isDirectory: () => true },
          ];
        },
        async exists(path: string) {
          return path === "/workspace/removed-repository/.git";
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    repositories: [{
      name: "api",
      cloneUrl: "https://github.com/acme/api.git",
      branch: "feature/work",
      baseBranch: "main",
      seedBundle: Buffer.from("git bundle"),
    }],
    onProgress: (message) => {
      messages.push(message);
    },
  });

  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.data, Buffer.from("git bundle"));
  const commands = scripts.join("\n");
  assert.match(commands, /git clone '\/tmp\/bento-seed-api\.bundle'/);
  assert.doesNotMatch(commands, /sprite-control-token/);
  assert.doesNotMatch(commands, /x-access-token|password=/);
  assert.ok(removed.includes("/workspace/removed-repository"));

  // One short line per step, with no machine name and no timings.
  assert.deepEqual(messages, ["Starting sandbox.", "Installing tools.", "Preparing repositories."]);
});

/**
 * A worker on a clone driver must be cut from the swarm's unpushed branch,
 * not the default branch.
 */
test("a worker sprite is cut from the swarm branch it was handed, not from the default branch", async () => {
  const writes: { path: string; data: Buffer }[] = [];
  const scripts: string[] = [];
  const removed: string[] = [];
  const sprite = {
    spawn(file: string, args: string[]) {
      assert.equal(file, "sh");
      scripts.push(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async writeFile(path: string, data: Buffer) {
          writes.push({ path, data });
        },
        async rm(path: string) {
          removed.push(path);
        },
        async readdir() {
          return [{ name: "api", isDirectory: () => true }];
        },
        async exists() {
          return true;
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "swarm-1-aaaaaaaa",
    hostWorkspacePath: "/unused",
    repositories: [{
      name: "api",
      cloneUrl: "https://github.com/acme/api.git",
      branch: "swarm/checkout-aaaaaaaa",
      baseBranch: "main",
      seedBundle: Buffer.from("base history"),
      startBundle: { branch: "swarm/checkout", data: Buffer.from("what the swarm landed") },
    }],
  });

  assert.deepEqual(
    writes.map((write) => write.path),
    ["/tmp/bento-seed-api.bundle", "/tmp/bento-start-api.bundle"],
  );
  assert.deepEqual(writes[1]?.data, Buffer.from("what the swarm landed"));
  assert.ok(removed.includes("/tmp/bento-start-api.bundle"), "the swarm's commits do not stay in /tmp");

  const commands = scripts.join("\n");
  /*
   * Forced, because a machine provisioned twice finds the old head on the
   * ref. The export's bundle lists HEAD and a range bundle lists the branch
   * ref; hardcoding either is exit 128.
   */
  assert.match(commands, /git bundle list-heads '\/tmp\/bento-start-api\.bundle'/);
  assert.match(commands, /refs\/heads\/swarm\/checkout/);
  assert.doesNotMatch(
    commands,
    /git fetch '\/tmp\/bento-start-api\.bundle' \+refs\/heads\/swarm\/checkout:/,
    "a HEAD bundle has no branch ref to fetch by that name",
  );
  assert.match(commands, /git checkout -b 'swarm\/checkout-aaaaaaaa' 'swarm\/checkout'/);
  assert.doesNotMatch(
    commands,
    /git checkout -b 'swarm\/checkout-aaaaaaaa' 'origin\/main'/,
    "starting at the repository default is the bug this closes",
  );
  // The order matters: the incremental bundle's prerequisite is a
  // commit the seed brings in.
  assert.ok(
    commands.indexOf("bento-seed-api.bundle") < commands.indexOf("bento-start-api.bundle"),
    "the seed is fetched before the branch built on it",
  );
});

/**
 * repo_url is nullable, so a repository can have a seed bundle and no remote,
 * and must not be skipped.
 */
test("a repository seeded from a bundle is provisioned even with no remote to clone from", async () => {
  const writes: { path: string; data: Buffer }[] = [];
  const scripts: string[] = [];
  const sprite = {
    spawn(file: string, args: string[]) {
      assert.equal(file, "sh");
      scripts.push(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async writeFile(path: string, data: Buffer) {
          writes.push({ path, data });
        },
        async rm() {},
        async readdir() {
          return [{ name: "api", isDirectory: () => true }];
        },
        async exists() {
          return true;
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "swarm-1-aaaaaaaa",
    hostWorkspacePath: "/unused",
    repositories: [{
      name: "api",
      branch: "swarm/checkout-aaaaaaaa",
      baseBranch: "main",
      seedBundle: Buffer.from("base history"),
    }],
  });

  assert.deepEqual(
    writes.map((write) => write.path),
    ["/tmp/bento-seed-api.bundle"],
    "the seed never reached the machine, so the repository was skipped",
  );
  const commands = scripts.join("\n");
  assert.match(commands, /git clone '\/tmp\/bento-seed-api\.bundle' '\/workspace\/api'/);
  assert.match(commands, /git checkout -b 'swarm\/checkout-aaaaaaaa'/);
  /*
   * No origin is set or compared: an empty comparison would delete the
   * workspace on every re-provision.
   */
  assert.doesNotMatch(commands, /git remote set-url origin ''/);
  assert.doesNotMatch(commands, /current_origin/);
});

test("a worker with no branch handed to it is still cut from the base branch", async () => {
  const scripts: string[] = [];
  const sprite = {
    spawn(file: string, args: string[]) {
      void file;
      scripts.push(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async writeFile() {},
        async rm() {},
        async readdir() {
          return [{ name: "api", isDirectory: () => true }];
        },
        async exists() {
          return true;
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    repositories: [{
      name: "api",
      cloneUrl: "https://github.com/acme/api.git",
      branch: "bento/card",
      baseBranch: "main",
      seedBundle: Buffer.from("base history"),
    }],
  });

  const commands = scripts.join("\n");
  assert.match(commands, /git checkout -b 'bento\/card' 'origin\/main'/);
  assert.doesNotMatch(commands, /bento-start-api\.bundle/, "no second bundle, no second fetch");
});

/**
 * The sprites API answers a missing path with "no such file or directory" and
 * no code, which the SDK's exists() rethrows, so artifacts/.git must not be
 * probed.
 */
test("Sprite provisioning leaves the artifacts directory and unreadable directories alone", async () => {
  const probed: string[] = [];
  const removed: string[] = [];
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          return [
            { name: "api", isDirectory: () => true },
            { name: "artifacts", isDirectory: () => true },
            { name: "half-deleted", isDirectory: () => true },
            { name: "mid-clone", isDirectory: () => true },
            { name: "removed-repository", isDirectory: () => true },
          ];
        },
        async exists(path: string) {
          probed.push(path);
          if (path === "/workspace/removed-repository/.git") return true;
          // The SDK's other missing-path shape: /list answering with
          // entries null makes stat() dereference it unguarded.
          if (path === "/workspace/mid-clone/.git") {
            throw new TypeError("Cannot read properties of null (reading 'length')");
          }
          // What the live API really does with a missing path; the
          // SDK wraps it with code UNKNOWN, not ENOENT.
          throw new FilesystemError(`open ${path}: no such file or directory`, "UNKNOWN", path, "stat");
        },
        async rm(path: string) {
          removed.push(path);
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    repositories: [{ name: "api", cloneUrl: "https://github.com/acme/api.git", branch: "main" }],
  });

  assert.ok(!probed.includes("/workspace/artifacts/.git"));
  // A directory whose probe failed is left standing; the one that
  // answered "checkout" is reaped.
  assert.deepEqual(removed, ["/workspace/removed-repository"]);
});

/**
 * Only the shapes that name a missing path are forgiven: the SDK wraps a 503
 * or an expired token in FilesystemError too.
 */
test("Sprite provisioning still fails when the checkout probe fails for other reasons", async (t) => {
  const failures: { fail: () => never; retriable: boolean; pattern: RegExp }[] = [
    // A real 503 through the SDK: FilesystemError, but not a missing path.
    // Retried, then still a failure, so a held outage cannot skip the sweep.
    {
      retriable: true,
      pattern: /503/,
      fail: () => {
        throw new FilesystemError("stat failed with status 503", "UNKNOWN", "/workspace/leftover/.git", "stat");
      },
    },
    // undici's transport failure: a TypeError, but it carries a cause.
    // Not the sprites "please retry" shape, so it fails on the first try.
    {
      retriable: false,
      pattern: /fetch failed/,
      fail: () => {
        throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
      },
    },
    // A missing status that is not an outage. Retrying it would only
    // delay the failure, and it must not read as "no checkout".
    {
      retriable: false,
      pattern: /status 404/,
      fail: () => {
        throw new FilesystemError("stat failed with status 404", "UNKNOWN", "/workspace/leftover/.git", "stat");
      },
    },
  ];
  for (const { fail, retriable, pattern } of failures) {
    let probes = 0;
    const sprite = {
      spawn(_file: string, args: string[]) {
        const child = fakeChild();
        queueMicrotask(() => {
          if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0);
        });
        return child;
      },
      filesystem() {
        return {
          async readdir() {
            return [{ name: "leftover", isDirectory: () => true }];
          },
          async exists() {
            probes += 1;
            fail();
          },
        };
      },
    };
    const driver = new SpriteDriver({ token: "token" });
    stubClient(driver, sprite);

    const result = retriable
      ? await provisionWithFilesystemRetries(t, driver)
      : await driver
          .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
          .then(
            () => "resolved",
            (err: unknown) => err,
          );
    if (retriable) t.mock.timers.reset();
    assert.ok(result instanceof Error, "the checkout probe must still fail the provision");
    assert.match(result.message, pattern);
    assert.equal(probes, retriable ? FILESYSTEM_RETRY_DELAYS_MS.length + 1 : 1);
  }
});

test("Sprite provisioning tags each failure with its phase and whose fault it is", async () => {
  const scripted = (
    behave: (script: string) => { exit: number; stdout?: string; stderr?: string },
    filesystem?: () => unknown,
  ) => ({
    spawn(_file: string, args: string[]) {
      const outcome = behave(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        if (outcome.stdout) child.stdout.write(outcome.stdout);
        if (outcome.stderr) child.stderr.write(outcome.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", outcome.exit);
      });
      return child;
    },
    filesystem: filesystem ?? (() => ({ async readdir() { return []; } })),
  });
  const failure = async (driver: SpriteDriver) =>
    driver
      .provision({
        projectId: "project",
        workspaceKey: "feature",
        hostWorkspacePath: "/unused",
        repositories: [{ name: "api", cloneUrl: "https://github.com/acme/api.git", branch: "feature/work" }],
      })
      .then(() => null, (err: unknown) => err);

  // The control plane refused the machine: Fly's, in the acquire phase.
  const refused = new SpriteDriver({ token: "token" });
  (refused as unknown as { client: unknown }).client = {
    async getSprite() {
      throw new APIError("forbidden", { statusCode: 403 });
    },
  };
  const acquire = await failure(refused);
  assert.ok(acquire instanceof ProvisionFailure);
  assert.equal(acquire.phase, "acquire");
  assert.equal(acquire.blame, "provider");
  assert.match(acquire.message, /forbidden/);

  // The installer died: Fly's, in the install phase.
  const installFails = new SpriteDriver({ token: "token" });
  stubClient(installFails, scripted((script) => (script.includes("bento-toolchain-check") ? { exit: 1, stderr: "curl: (7) could not reach the installer\n" } : { exit: 0 })));
  const install = await failure(installFails);
  assert.ok(install instanceof ProvisionFailure);
  assert.equal(install.phase, "install");
  assert.equal(install.blame, "provider");
  assert.equal(install.stderr, "curl: (7) could not reach the installer\n");

  // git refused the clone: the project's, in the checkout phase.
  const cloneFails = new SpriteDriver({ token: "token" });
  stubClient(cloneFails, scripted((script) => {
    if (script.includes("bento-toolchain-check")) return { exit: 0, stdout: "bento-toolchain-needed: claude\n" };
    if (script.includes("git clone")) return { exit: 128, stderr: "fatal: repository 'https://github.com/acme/api.git/' not found\n" };
    return { exit: 0 };
  }));
  const checkout = await failure(cloneFails);
  assert.ok(checkout instanceof ProvisionFailure);
  assert.equal(checkout.phase, "checkout");
  assert.equal(checkout.blame, "project");
  assert.match(checkout.stderr ?? "", /not found/);
  assert.match(checkout.message, /exit code 128: fatal: repository 'https:\/\/github.com\/acme\/api.git\/' not found/);

  // The machine could not reach the remote at all: Fly's network, not the repository.
  const noRoute = new SpriteDriver({ token: "token" });
  stubClient(noRoute, scripted((script) => {
    if (script.includes("bento-toolchain-check")) return { exit: 0, stdout: "bento-toolchain-needed: claude\n" };
    if (script.includes("git clone")) return { exit: 128, stderr: "fatal: unable to access 'https://github.com/acme/api.git/': Could not resolve host: github.com\n" };
    return { exit: 0 };
  }));
  const unreachable = await failure(noRoute);
  assert.ok(unreachable instanceof ProvisionFailure);
  assert.equal(unreachable.phase, "checkout");
  assert.equal(unreachable.blame, "provider");

  // The sweep of old checkouts hit a transport failure: Fly's, in the cleanup phase.
  const sweepFails = new SpriteDriver({ token: "token" });
  stubClient(
    sweepFails,
    scripted(
      (script) => (script.includes("bento-toolchain-check") ? { exit: 0, stdout: "bento-toolchain-needed: claude\n" } : { exit: 0 }),
      () => ({
        async readdir() {
          throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
        },
      }),
    ),
  );
  const cleanup = await failure(sweepFails);
  assert.ok(cleanup instanceof ProvisionFailure);
  assert.equal(cleanup.phase, "cleanup");
  assert.equal(cleanup.blame, "provider");
});

/**
 * undici reports a transport failure as a TypeError too, and an outage must
 * not read as an empty workspace.
 */
test("Sprite provisioning still fails when listing the workspace hits a transport failure", async () => {
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" }),
    /fetch failed/,
  );
});

/**
 * The API answers an empty directory with entries null, and the SDK's readdir
 * throws `Cannot read properties of null (reading 'map')`.
 */
test("Sprite provisioning survives an empty workspace", async () => {
  const messages: string[] = [];
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          throw new TypeError("Cannot read properties of null (reading 'map')");
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const handle = await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    repositories: [],
    onProgress: (message) => {
      messages.push(message);
    },
  });
  assert.equal(handle.workdir, "/workspace");
});

/**
 * Only the SDK's null dereference is forgiven, or an unreachable API would
 * hand back a sandbox as ready.
 */
test("Sprite provisioning still fails when the filesystem API does", async () => {
  let listings = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          listings += 1;
          // A plain Error, not the SDK's FilesystemError. The retry is
          // only for the shape the sprites API actually returns.
          throw new Error("503 Service Unavailable");
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" }),
    /503/,
  );
  assert.equal(listings, 1);
});

/**
 * The API answers a blip with FilesystemError "service temporarily
 * unavailable, please retry" and no status. The sweep uses the listing that
 * finally arrived.
 */
test("Sprite provisioning retries a temporarily unavailable filesystem and still sweeps", async (t) => {
  const messages: string[] = [];
  const removed: string[] = [];
  let listings = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          listings += 1;
          if (listings < 3) {
            throw new FilesystemError(
              "service temporarily unavailable, please retry",
              "UNKNOWN",
              "/workspace",
              "readdir",
            );
          }
          return [{ name: "removed-repository", isDirectory: () => true }];
        },
        async exists(path: string) {
          return path === "/workspace/removed-repository/.git";
        },
        async rm(path: string) {
          removed.push(path);
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const result = await provisionWithFilesystemRetries(t, driver, {
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    onProgress: (message) => {
      messages.push(message);
    },
  });
  assert.ok(!(result instanceof Error), `provision should recover: ${result}`);
  assert.equal(listings, 3);
  assert.deepEqual(removed, ["/workspace/removed-repository"]);
  assert.equal(
    messages.filter((message) => message.includes("temporarily unavailable")).length,
    1,
  );
});

test("Sprite provisioning stops retrying when the filesystem stays unavailable", async (t) => {
  let listings = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          listings += 1;
          throw new FilesystemError(
            "service temporarily unavailable, please retry",
            "UNKNOWN",
            "/workspace",
            "readdir",
          );
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const result = await provisionWithFilesystemRetries(t, driver);
  assert.ok(result instanceof Error);
  assert.match(result.message, /service temporarily unavailable, please retry/);
  assert.equal(listings, FILESYSTEM_RETRY_DELAYS_MS.length + 1);
});

test("Sprite provisioning says which agent CLI could not be installed", async () => {
  const messages: string[] = [];
  const reported: ToolchainInstallFailure[] = [];
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        // The probe answers first; the toolchain script reports what it
        // could not put on the PATH.
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        else {
          child.stdout.write("bento-toolchain-missing: opencode \n");
          child.stderr.write("bento: opencode install failed\nbento: opencode: curl: (22) 403\n");
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          return [];
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const handle = await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    onProgress: (message) => {
      messages.push(message);
    },
    onToolchainMissing: (failure) => {
      reported.push(failure);
    },
  });

  assert.equal(handle.provider, "sprite");
  assert.deepEqual(reported, [
    { missing: ["opencode"], output: "bento: opencode install failed\nbento: opencode: curl: (22) 403\n" },
  ]);
  const said = messages.find((message) => message.includes("Could not install"));
  assert.ok(said, `no message named the missing CLI: ${messages.join(" | ")}`);
  assert.match(said, /opencode/);
  // No dashes in user-facing copy.
  assert.doesNotMatch(said, /[—–]|\s-\s/);
});

test("Sprite provisioning failures carry the script's stderr on the error", async () => {
  const sprite = {
    spawn() {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stderr.write("bento: claude code install failed");
        child.stderr.end();
        child.stdout.end();
        child.emit("exit", 1);
      });
      return child;
    },
    filesystem() {
      return {};
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" }),
    (err: Error & { stderr?: string }) => {
      assert.match(err.message, /exit code 1/);
      assert.match(err.stderr ?? "", /claude code install failed/);
      return true;
    },
  );
});

test("Sprites 2 exec remains open through a minute of silence without a legacy keep-awake task", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const child = fakeChild();
  let legacyHolds = 0;
  const sprite = {
    backend: "sprites_2",
    spawn() {
      return child;
    },
    async execFileHTTP() {
      legacyHolds += 1;
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const iterator = driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["pi"]);
  const first = iterator.next();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60_000);

  child.emit("exit", 0);
  const chunk = await first;
  assert.deepEqual(chunk.value, { kind: "exit", exitCode: 0 });
  await iterator.return?.(undefined);

  assert.equal(legacyHolds, 0);
});

/**
 * An agent CLI reads a piped stdin to EOF before it starts, and the SDK holds
 * stdin open until this side ends it. See feedStdin.
 */
test("Sprite exec ends the process's stdin once the command is up", async () => {
  const child = fakeChild();
  const sprite = {
    spawn() {
      return child;
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const iterator = driver
    .exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["opencode"])
    [Symbol.asyncIterator]();
  const first = iterator.next();
  await new Promise((resolve) => setImmediate(resolve));

  // An EOF sent while the socket is still connecting is dropped.
  assert.equal(child.stdin.writableEnded, false);
  child.emit("spawn");
  assert.equal(child.stdin.writableEnded, true);

  child.emit("exit", 0);
  const chunk = await first;
  assert.deepEqual(chunk.value, { kind: "exit", exitCode: 0 });
  await iterator.return?.(undefined);
});

/**
 * Claude Code refuses --dangerously-skip-permissions as root unless
 * IS_SANDBOX is set, and sprites run as root.
 */
test("Sprite exec marks the sandbox as the security boundary for agent CLIs", async () => {
  let seenEnv: Record<string, string> | undefined;
  const child = fakeChild();
  const sprite = {
    spawn(_file: string, _args: string[], options?: { env?: Record<string, string> }) {
      seenEnv = options?.env;
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"], {
      env: { ANTHROPIC_API_KEY: "key" },
    }),
  );
  assert.equal(seenEnv?.IS_SANDBOX, "1");
  assert.equal(seenEnv?.ANTHROPIC_API_KEY, "key");
});

test("Sprite exec feeds live stdin lines and closes stdin when the conversation ends", async () => {
  const child = fakeChild();
  const sprite = {
    spawn() {
      return child;
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);
  assert.equal(driver.supportsStdin, true);

  const channel = new LineChannel();
  channel.write('{"type":"user"}');
  const iterator = driver
    .exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"], { stdin: channel })
    [Symbol.asyncIterator]();
  const first = iterator.next();
  await settle();

  const written: string[] = [];
  child.stdin.on("data", (d: Buffer | string) => written.push(d.toString()));
  child.emit("spawn");
  await settle();
  assert.deepEqual(written, ['{"type":"user"}\n']);
  assert.equal(child.stdin.writableEnded, false);

  channel.write("follow-up");
  await settle();
  assert.deepEqual(written, ['{"type":"user"}\n', "follow-up\n"]);

  channel.end();
  await settle();
  assert.equal(child.stdin.writableEnded, true);

  child.emit("exit", 0);
  const chunk = await first;
  assert.deepEqual(chunk.value, { kind: "exit", exitCode: 0 });
  await iterator.return?.(undefined);
});

/**
 * The SDK appends the exec URL, which carries the environment and its
 * credentials, to connection errors. It must not reach the stream, and the
 * refused upgrade must still be retried.
 */
test("Sprite exec keeps the credential-bearing exec URL out of error output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let spawned = 0;
  const sprite = {
    spawn() {
      spawned += 1;
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit(
          "error",
          new Error(
            "WebSocket error: connect ETIMEDOUT (url: wss://api.sprites.dev/v1/sprites/x/exec?env=ANTHROPIC_API_KEY%3Dsk-secret&cmd=claude)",
          ),
        );
      });
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  for (const delay of EXEC_HANDSHAKE_RETRY_DELAYS_MS) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  const result = await pending;
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /ETIMEDOUT/);
  assert.match(result.stderr, /\[sandbox exec url\]/);
  assert.match(result.stderr, /did not accept the exec connection, and it stayed that way through the retries/);
  assert.equal(result.neverStarted, "refused");
  assert.doesNotMatch(result.stderr, /sk-secret|wss:/);
  // The first upgrade plus one retry per delay.
  assert.equal(spawned, 1 + EXEC_HANDSHAKE_RETRY_DELAYS_MS.length);
});

/**
 * When the server started the command and only the 101 was lost, the retry
 * joins that session instead of launching a second copy.
 */
test("Sprite exec joins a command the refused upgrade had already started", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const started = fakeChild();
  const attached = fakeChild();
  const spawns: { args: string[]; sessionId?: string }[] = [];
  const sprite = {
    spawn(_file: string, args: string[] = [], options?: { sessionId?: string }) {
      spawns.push({ args, ...(options?.sessionId ? { sessionId: options.sessionId } : {}) });
      if (spawns.length === 1) {
        queueMicrotask(() => {
          started.emit(
            "error",
            new Error(
              "WebSocket error: Received network error or non-101 status code. (url: wss://api.sprites.dev/v1/sprites/x/exec?cmd=claude)",
            ),
          );
        });
        return started;
      }
      queueMicrotask(() => attached.emit("spawn"));
      return attached;
    },
    async listSessions() {
      return [
        {
          id: "sess-started",
          command: "claude -p do the task",
          workdir: "/workspace",
          created: new Date(),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", "do the task"]),
  );
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  attached.stdout.write('{"type":"result"}\n');
  attached.emit("exit", 0);
  const result = await pending;

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /result/);
  assert.match(result.stderr, /reattached to the running command/);
  assert.doesNotMatch(result.stderr, /wss:/);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1]?.sessionId, "sess-started");
  assert.deepEqual(spawns[1]?.args, []);
});

/**
 * A real exit code is an unsigned byte, so a negative one means the socket
 * closed without an exit frame.
 */
test("Sprite exec explains a connection that closed without an exit", async () => {
  const child = fakeChild();
  const sprite = {
    spawn() {
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const result = await collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /connection to the sandbox closed before the command reported an exit/);
});

test("a finished command Sprites 2 still lists is not a leftover, and Sprites 1's quiet one is", async () => {
  const attachOn = async (backend: "sprites_1" | "sprites_2", execution?: { provider: "sprite"; id: string }) => {
    const sprite = {
      backend,
      spawn() {
        const child = fakeChild();
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
      async listSessions() {
        return [
          { id: "s-1", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
        ];
      },
    };
    const driver = new SpriteDriver({ token: "token" });
    stubClient(driver, sprite);
    const controller = new AbortController();
    const found = await driver.attach(
      { externalId: "sprite", provider: "sprite", workdir: "/w" },
      ["claude"],
      { signal: controller.signal, ...(execution ? { execution } : {}) },
    );
    controller.abort();
    return found;
  };
  assert.equal(await attachOn("sprites_2"), null);
  assert.ok(await attachOn("sprites_1"));
  assert.ok(await attachOn("sprites_2", { provider: "sprite", id: "s-1" }), "a named session still answers with its exit");
});

/**
 * The socket is not the process: a close without an exit finds the surviving
 * session and picks the stream back up.
 */
test("Sprite exec reattaches to the running command when the connection drops", async () => {
  const child1 = fakeChild();
  const child2 = fakeChild();
  const spawns: { file: string; args: string[]; options?: Record<string, unknown> }[] = [];
  const sprite = {
    spawn(file: string, args: string[], options?: Record<string, unknown>) {
      spawns.push({ file, args, ...(options ? { options } : {}) });
      return spawns.length === 1 ? child1 : child2;
    },
    async listSessions() {
      return [
        {
          id: "sess-1",
          command: "claude -p do the task",
          workdir: "/workspace",
          created: new Date(0),
          bytesPerSecond: 0,
          isActive: false,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", "do the task"]),
  );
  await settle();
  child1.emit("spawn");
  child1.stdout.write('{"type":"assistant"}\n');
  await settle();
  child1.emit("exit", -1); // the socket dropped, no exit frame arrived

  for (let i = 0; i < 50 && spawns.length < 2; i++) await settle();
  assert.equal(spawns.length, 2, "the driver should have attached to the surviving session");
  child2.emit("spawn");
  await settle();
  child2.stdout.write('{"type":"result"}\n');
  child2.emit("exit", 0);

  const result = await collected;
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /assistant/);
  assert.match(result.stdout, /result/);
  assert.match(result.stderr, /reattached to the running command/);
  assert.doesNotMatch(result.stderr, /closed before the command reported an exit/);
  // The first spawn asks for the disconnect grace; the second names the
  // session instead of a command.
  assert.equal(spawns[0]?.options?.maxRunAfterDisconnect, "10m");
  assert.equal(spawns[1]?.options?.sessionId, "sess-1");
});

/**
 * A sprite counts only output as activity, so a silent agent's machine pauses
 * and the process dies. A task held for the length of the command stops the
 * pause.
 */
test("Sprite exec holds the sandbox awake for the length of the command", async () => {
  const child = fakeChild();
  const calls: string[] = [];
  const sprite = {
    name: "sprite",
    spawn() {
      return child;
    },
    async execFileHTTP(file: string, args: string[]) {
      // The Tasks API is on the machine's management socket, reachable only
      // from inside the sandbox.
      assert.equal(file, "sh");
      assert.equal(args[0], "-c");
      calls.push(args[1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", "task"]),
  );
  await settle();
  child.emit("spawn");
  await settle();

  // Registered before the command goes quiet.
  assert.equal(calls.length, 1, `expected one registration, got ${calls.length}`);
  assert.match(calls[0]!, /-X POST/);
  assert.match(calls[0]!, /\/v1\/tasks/);
  const taskName = calls[0]!.match(/"name":"(bento-claude-[0-9a-f]{8})"/)?.[1];
  assert.ok(taskName, `the registration did not name a task: ${calls[0]}`);
  // An expiry, so a server that dies mid run cannot pin a machine awake
  // forever.
  assert.match(calls[0]!, /"expire":"\d+[smh]"/);

  child.emit("exit", 0);
  assert.equal((await collected).exitCode, 0);
  await settle();

  // Released when the command ends: a held machine is a billed one.
  const last = calls.at(-1) ?? "";
  assert.match(last, /-X DELETE/);
  assert.match(last, new RegExp(`/v1/tasks/${taskName}`));
});

/**
 * The platform caps a single task below how long an agent can work, so the
 * hold is renewed, falling back to registering again when the task expired.
 */
test("Sprite exec keeps renewing its hold while the command runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const child = fakeChild();
  const calls: string[] = [];
  const sprite = {
    name: "sprite",
    spawn() {
      return child;
    },
    async execFileHTTP(_file: string, args: string[]) {
      calls.push(args[1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  await settle();
  child.emit("spawn");
  await settle();
  assert.equal(calls.length, 1);

  t.mock.timers.tick(60_000);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();

  const renewals = calls.slice(1);
  assert.equal(renewals.length, 2, `expected two renewals, got ${renewals.length}`);
  for (const renewal of renewals) {
    assert.match(renewal, /-X PUT/);
    assert.match(renewal, /\|\|.*-X POST/);
  }

  child.emit("exit", 0);
  await collected;
  await settle();
  const after = calls.length;
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(calls.length, after, "the hold went on renewing after the command ended");
});

/** Best effort: a sandbox whose Tasks API refuses must still run the command. */
test("Sprite exec still runs the command when the sandbox refuses the hold", async () => {
  const child = fakeChild();
  const sprite = {
    name: "sprite",
    spawn() {
      return child;
    },
    async execFileHTTP() {
      throw new Error("404 page not found");
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  await settle();
  child.emit("spawn");
  child.stdout.write("working\n");
  await settle();
  child.emit("exit", 0);

  const result = await collected;
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /working/);
  // A failed hold is the operator's problem and must not appear in the
  // transcript.
  assert.doesNotMatch(result.stderr, /task|awake|404/i);
});

/**
 * A sandbox that slept after the command began means the hold never took,
 * which is what an operator can act on.
 */
test("Sprite exec names the pause when the sandbox slept through the command", async () => {
  const child = fakeChild();
  const sprite = {
    name: "sprite",
    spawn() {
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      return [];
    },
    lastWarmingAt: new Date(Date.now() + 1_000),
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const result = await collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /went to sleep/);
  assert.match(result.stderr, /gone when the driver tried to reattach/);
  // Transcript copy, so no dashes.
  assert.doesNotMatch(result.stderr, /[—–]|\s-\s/);
});

test("Sprite exec does not blame a pause that predates the command", async () => {
  const child = fakeChild();
  const sprite = {
    name: "sprite",
    spawn() {
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      return [];
    },
    lastWarmingAt: new Date(Date.now() - 60 * 60_000),
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const result = await collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  assert.equal(result.exitCode, -1);
  assert.doesNotMatch(result.stderr, /went to sleep/);
  assert.match(result.stderr, /the process was gone when the driver tried to reattach/);
});

/** Provisioning goes quiet too: a long download, a large clone. */
test("Sprite provisioning holds the sandbox awake while its scripts run", async () => {
  const calls: string[] = [];
  const sprite = {
    name: "sprite",
    spawn() {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async execFileHTTP(_file: string, args: string[]) {
      calls.push(args[1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    filesystem() {
      return {
        async readdir() {
          return [];
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await driver.provision({ projectId: "p", workspaceKey: "f", hostWorkspacePath: "/unused" });

  const registered = calls.filter((call) => /-X POST/.test(call));
  const released = calls.filter((call) => /-X DELETE/.test(call));
  assert.ok(registered.length > 0, "provisioning never held the sandbox awake");
  assert.ok(registered.every((call) => /"name":"bento-provision-[0-9a-f]{8}"/.test(call)));
  // Every script releases its own hold.
  assert.equal(released.length, registered.length, `${registered.length} holds taken, ${released.length} released`);
});

/**
 * A stop must not reattach, and is also sent over HTTP because the WebSocket
 * kill dies with its socket.
 */
test("Sprite exec does not reattach when the run was told to stop, and stops it over HTTP", async () => {
  const child = fakeChild();
  let spawned = 0;
  const kills: { id: string; signal?: string; timeout?: string }[] = [];
  const sprite = {
    spawn() {
      spawned += 1;
      return child;
    },
    async listSessions() {
      return [
        {
          id: "sess-3",
          command: "claude",
          workdir: "/workspace",
          created: new Date(0),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
    async killSession(id: string, signal?: string, timeout?: string) {
      kills.push({ id, ...(signal ? { signal } : {}), ...(timeout ? { timeout } : {}) });
      return { async processAll() {} };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const controller = new AbortController();
  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"], {
      signal: controller.signal,
    }),
  );
  await settle();
  child.emit("spawn");
  await settle();
  controller.abort();
  child.emit("exit", -1);

  const result = await collected;
  await settle();
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /closed before the command reported an exit/);
  assert.equal(spawned, 1, "a cancelled run must not be reattached");
  assert.deepEqual(kills, [{ id: "sess-3", signal: "SIGTERM", timeout: "10s" }]);
});

/**
 * The SDK's connect has no bound: a blackholed connection emits neither open
 * nor error.
 */
test("Sprite exec gives up on a connection the sandbox never accepts", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const child = fakeChild(); // never emits anything at all
  const sprite = {
    spawn() {
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
  );
  await settle();
  t.mock.timers.tick(2 * 60_000);
  await settle();
  await settle();

  const result = await collected;
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /did not accept the connection in time/);
});

/**
 * The conversation belongs to the run, not a connection: lines and the
 * closing EOF go through the new socket.
 */
test("Sprite exec keeps the live conversation flowing across a reattach", async () => {
  const child1 = fakeChild();
  const child2 = fakeChild();
  const spawns: string[] = [];
  const sprite = {
    spawn(file: string) {
      spawns.push(file);
      return spawns.length === 1 ? child1 : child2;
    },
    async listSessions() {
      return [
        {
          id: "sess-2",
          command: "claude",
          workdir: "/workspace",
          created: new Date(0),
          bytesPerSecond: 0,
          isActive: false,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const channel = new LineChannel();
  channel.write("first");
  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"], {
      stdin: channel,
    }),
  );
  await settle();
  const written1: string[] = [];
  child1.stdin.on("data", (d: Buffer | string) => written1.push(d.toString()));
  child1.emit("spawn");
  await settle();
  assert.deepEqual(written1, ["first\n"]);

  child1.emit("exit", -1); // the socket dropped mid conversation
  for (let i = 0; i < 50 && spawns.length < 2; i++) await settle();
  assert.equal(spawns.length, 2);
  const written2: string[] = [];
  child2.stdin.on("data", (d: Buffer | string) => written2.push(d.toString()));
  child2.emit("spawn");
  await settle();

  channel.write("second");
  await settle();
  assert.deepEqual(written2, ["second\n"]);
  assert.equal(child2.stdin.writableEnded, false);

  channel.end();
  await settle();
  assert.equal(child2.stdin.writableEnded, true);

  child2.emit("exit", 0);
  const result = await collected;
  assert.equal(result.exitCode, 0);
});

/**
 * Only the command's first word matters for the match, and tty sessions are
 * never Bento's.
 */
test("Sprite attach streams the surviving session to completion", async () => {
  const child = fakeChild();
  const spawns: { file: string; args: string[]; options?: Record<string, unknown> }[] = [];
  const sprite = {
    spawn(file: string, args: string[], options?: Record<string, unknown>) {
      spawns.push({ file, args, ...(options ? { options } : {}) });
      return child;
    },
    async listSessions() {
      return [
        { id: "tty-1", command: "claude", workdir: "/w", created: new Date(3), bytesPerSecond: 0, isActive: true, tty: true },
        { id: "old-1", command: "claude -p earlier task", workdir: "/w", created: new Date(1), bytesPerSecond: 0, isActive: false, tty: false },
        { id: "sess-7", command: "claude -p do the task", workdir: "/w", created: new Date(2), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const attaching = driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude", "-p", "do the task"],
  );
  await settle();
  child.emit("spawn");
  const stream = await attaching;
  assert.ok(stream, "a listed session must be attachable");

  const collected = collectExec(stream!);
  child.stdout.write('{"type":"result"}\n');
  child.emit("exit", 0);
  const result = await collected;

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /result/);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0]?.args, []);
  assert.equal(spawns[0]?.options?.sessionId, "sess-7");
});

/**
 * Null, not an error: the process ended while nobody was attached, and the
 * caller can close the run.
 */
test("Sprite attach answers null when the process is gone", async () => {
  let spawned = 0;
  const sprite = {
    spawn() {
      spawned += 1;
      return fakeChild();
    },
    async listSessions() {
      return [
        { id: "tty-1", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: true, tty: true },
        { id: "sh-1", command: "sh -lc export", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const stream = await driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude"],
  );
  assert.equal(stream, null);
  assert.equal(spawned, 0);
});

/**
 * A transport failure is not proof the session is gone. Null would make the
 * caller close the run for good.
 */
test("Sprite attach rejects rather than answering null when the connection will not open", async () => {
  const child = fakeChild();
  let signalled = false;
  child.kill = () => {
    signalled = true;
  };
  const sprite = {
    spawn() {
      queueMicrotask(() => child.emit("error", new Error("WebSocket error: connect refused")));
      return child;
    },
    async listSessions() {
      return [
        { id: "sess-8", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.attach({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"]),
    /connect refused/,
  );
  // The process must not be signalled for a failure that is ours.
  assert.equal(signalled, false);
});

test("Sprite attach inherits the drop-recovery ladder", async () => {
  const child1 = fakeChild();
  const child2 = fakeChild();
  const spawns: { options?: Record<string, unknown> }[] = [];
  const sprite = {
    spawn(_file: string, _args: string[], options?: Record<string, unknown>) {
      spawns.push({ ...(options ? { options } : {}) });
      return spawns.length === 1 ? child1 : child2;
    },
    async listSessions() {
      return [
        { id: "sess-9", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const attaching = driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude"],
  );
  await settle();
  child1.emit("spawn");
  const stream = await attaching;
  assert.ok(stream);
  const collected = collectExec(stream!);

  child1.emit("exit", -1); // the reattached socket dropped again
  for (let i = 0; i < 50 && spawns.length < 2; i++) await settle();
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1]?.options?.sessionId, "sess-9");
  child2.emit("spawn");
  await settle();
  child2.stdout.write('{"type":"result"}\n');
  child2.emit("exit", 0);

  const result = await collected;
  assert.equal(result.exitCode, 0);
  assert.match(result.stderr, /reattached to the running command/);
});

test("Sprite attach carries the live conversation and closes stdin when it ends", async () => {
  const child = fakeChild();
  const sprite = {
    spawn() {
      return child;
    },
    async listSessions() {
      return [
        { id: "sess-10", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const channel = new LineChannel();
  const attaching = driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude"],
    { stdin: channel },
  );
  await settle();
  child.emit("spawn");
  const stream = await attaching;
  assert.ok(stream);
  const collected = collectExec(stream!);

  const written: string[] = [];
  child.stdin.on("data", (d: Buffer | string) => written.push(d.toString()));
  channel.write("a follow-up");
  await settle();
  assert.deepEqual(written, ["a follow-up\n"]);
  assert.equal(child.stdin.writableEnded, false);

  channel.end();
  await settle();
  assert.equal(child.stdin.writableEnded, true);

  child.emit("exit", 0);
  const result = await collected;
  assert.equal(result.exitCode, 0);
});

/**
 * A cancel on a resumed run must stop the agent, over the socket and over
 * HTTP, and never reattach.
 */
test("Sprite attach does not resurrect a cancelled run", async () => {
  const child = fakeChild();
  let spawned = 0;
  const kills: { id: string; signal?: string }[] = [];
  const sprite = {
    spawn() {
      spawned += 1;
      return child;
    },
    async listSessions() {
      return [
        { id: "sess-11", command: "claude", workdir: "/w", created: new Date(0), bytesPerSecond: 0, isActive: false, tty: false },
      ];
    },
    async killSession(id: string, signal?: string) {
      kills.push({ id, ...(signal ? { signal } : {}) });
      return { async processAll() {} };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const controller = new AbortController();
  const attaching = driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude"],
    { signal: controller.signal },
  );
  await settle();
  child.emit("spawn");
  const stream = await attaching;
  assert.ok(stream);
  const collected = collectExec(stream!);

  controller.abort();
  child.emit("exit", -1); // the socket closed without a real exit
  const result = await collected;
  await settle();

  assert.equal(result.exitCode, -1);
  assert.equal(spawned, 1, "a cancelled run must not be reattached");
  assert.deepEqual(kills, [{ id: "sess-11", signal: "SIGTERM" }]);
});

/**
 * Pins against the installed SDK that ending the stdin stream sends the
 * end-of-input frame.
 */
test("the installed SDK still sends stdin end-of-input when the stream ends", async () => {
  const sprite = {
    name: "pin",
    client: { token: "token", baseURL: "https://example.invalid" },
  } as unknown as Sprite;
  const command = new SpriteCommand(sprite, "true");
  const ws = (command as unknown as { wsCmd?: { sendStdinEOF?: unknown } }).wsCmd;
  assert.equal(typeof ws?.sendStdinEOF, "function");
  let sent = 0;
  (ws as { sendStdinEOF: () => void }).sendStdinEOF = () => {
    sent += 1;
  };
  command.stdin.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent, 1);
});

/** Same pin for the live half: written lines must reach writeStdin. */
test("the installed SDK still forwards stdin writes to the socket", async () => {
  const sprite = {
    name: "pin",
    client: { token: "token", baseURL: "https://example.invalid" },
  } as unknown as Sprite;
  const command = new SpriteCommand(sprite, "true");
  const ws = (command as unknown as { wsCmd?: { writeStdin?: unknown } }).wsCmd;
  assert.equal(typeof ws?.writeStdin, "function");
  const written: string[] = [];
  (ws as { writeStdin: (data: Buffer) => Promise<void> }).writeStdin = async (data) => {
    written.push(data.toString());
  };
  command.stdin.write("a user message\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["a user message\n"]);
});

test("Sprite provisioning gives up on a script whose connection went silent", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const child = fakeChild();
  let killed = false;
  child.kill = () => {
    killed = true;
  };
  const sprite = {
    spawn() {
      return child;
    },
    filesystem() {
      return {};
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const provisioning = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  });
  const outcome = provisioning.then(
    () => "resolved",
    (err: Error) => err,
  );
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(21 * 60_000);
  const result = await outcome;
  assert.ok(result instanceof Error, "provisioning must fail rather than hang");
  assert.match(result.message, /did not finish within/);
  assert.ok(killed, "the stuck process was told to stop");
});

/** The retried upgrade's URL is the whole script and must not leave the driver. */
test("Sprite provisioning retries a refused exec upgrade and then installs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  const sprite = {
    spawn(file: string, args: string[]) {
      assert.equal(file, "sh");
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (isInstall(body)) {
          toolchainSpawns += 1;
          if (toolchainSpawns === 1) {
            child.emit(
              "error",
              new Error(
                "WebSocket error: Received network error or non-101 status code. (url: wss://api.sprites.dev/v1/sprites/bento/exec?cmd=sh&cmd=-c&cmd=MARKER%3Dsecret-script)",
              ),
            );
            return;
          }
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem() {
      return { async readdir() { return []; } };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  });
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  const handle = await pending;
  assert.equal(handle.externalId, "bento-feature");
  assert.equal(toolchainSpawns, 2);
});

test("Sprite provisioning reports a refused exec upgrade without the exec URL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (isInstall(body)) {
          toolchainSpawns += 1;
          child.emit(
            "error",
            new Error(
              "WebSocket error: Received network error or non-101 status code. (url: wss://api.sprites.dev/v1/sprites/bento/exec?cmd=sh&cmd=-c&cmd=MARKER%3Dsecret-script)",
            ),
          );
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver
    .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  for (const delay of EXEC_HANDSHAKE_RETRY_DELAYS_MS) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /failed before the command started/);
  assert.match(result.message, /non-101 status code/);
  assert.match(result.message, new RegExp(`after ${1 + EXEC_HANDSHAKE_RETRY_DELAYS_MS.length} attempts`));
  assert.doesNotMatch(result.message, /wss:|secret-script|sandbox exec url/);
  assert.equal(toolchainSpawns, 1 + EXEC_HANDSHAKE_RETRY_DELAYS_MS.length);
});

/**
 * The server can start the script and still fail the upgrade. The retry
 * collects that process.
 */
test("Sprite provisioning attaches to a script the refused upgrade already started", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const spawns: { args: string[]; sessionId?: string }[] = [];
  const sprite = {
    spawn(file: string, args: string[] = [], options?: { sessionId?: string }) {
      assert.equal(file, "sh");
      spawns.push({ args, ...(options?.sessionId ? { sessionId: options.sessionId } : {}) });
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (options?.sessionId) {
          child.stdout.write("bento-toolchain-missing: \n");
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0);
          return;
        }
        if (isInstall(body)) {
          child.emit(
            "error",
            new Error("WebSocket error: Received network error or non-101 status code. (url: wss://api.sprites.dev/x)"),
          );
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      const toolchain = spawns.find((spawn) => isInstall((spawn.args[1] ?? "")));
      if (!toolchain) return [];
      return [
        {
          id: "install-1",
          command: `sh -c ${toolchain.args[1]}`,
          workdir: "/",
          created: new Date(),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
    filesystem() {
      return { async readdir() { return []; } };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  });
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  await pending;

  const installs = spawns.filter((spawn) => isInstall((spawn.args[1] ?? "")) || spawn.sessionId);
  assert.equal(installs.length, 2);
  assert.equal(installs[0]?.sessionId, undefined);
  assert.equal(installs[1]?.sessionId, "install-1");
  assert.deepEqual(installs[1]?.args, []);
});

/** A script that ran and failed is its own answer, not a transport failure. */
test("Sprite provisioning does not retry a script that exited", async () => {
  let toolchainSpawns = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (isInstall(body)) {
          toolchainSpawns += 1;
          child.stderr.write("installer exploded\n");
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 1);
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /exit code 1/);
      assert.equal((err as { stderr?: string }).stderr?.includes("installer exploded"), true);
      return true;
    },
  );
  assert.equal(toolchainSpawns, 1);
});

/**
 * The SDK emits its -1 sentinel from handleClose when the socket ends without
 * an exit frame. The disconnect grace keeps the process, and the retry joins
 * it.
 */
test("Sprite provisioning reattaches when the exec socket closes without an exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const spawns: { args: string[]; options?: { sessionId?: string; maxRunAfterDisconnect?: string } }[] = [];
  const sprite = {
    spawn(file: string, args: string[] = [], options?: { sessionId?: string; maxRunAfterDisconnect?: string }) {
      assert.equal(file, "sh");
      spawns.push({ args, ...(options ? { options } : {}) });
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (options?.sessionId) {
          child.stdout.write("bento-toolchain-missing: \n");
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0);
          return;
        }
        if (isInstall(body)) {
          child.stderr.write("still installing\n");
          child.emit("exit", -1);
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      const toolchain = spawns.find((spawn) => isInstall((spawn.args[1] ?? "")));
      if (!toolchain) return [];
      return [
        {
          id: "install-1",
          command: `sh -c ${toolchain.args[1]}`,
          workdir: "/",
          created: new Date(),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
    filesystem() {
      return { async readdir() { return []; } };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  });
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  await pending;

  const installs = spawns.filter((spawn) => isInstall((spawn.args[1] ?? "")) || spawn.options?.sessionId);
  assert.equal(installs.length, 2);
  assert.equal(installs[0]?.options?.maxRunAfterDisconnect, "10m");
  assert.equal(installs[0]?.options?.sessionId, undefined);
  assert.equal(installs[1]?.options?.sessionId, "install-1");
  assert.equal(installs[1]?.options?.maxRunAfterDisconnect, undefined);
});

/** Provisioning scripts are written to be run twice. */
test("Sprite provisioning starts a script again when the closed socket took the process with it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (isInstall(body)) {
          toolchainSpawns += 1;
          if (toolchainSpawns === 1) {
            child.emit("exit", -1);
            return;
          }
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem() {
      return { async readdir() { return []; } };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
  });
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  await pending;
  assert.equal(toolchainSpawns, 2);
});

/**
 * A listing that fails has not said the process is gone, so the retry waits
 * rather than start a second installer.
 */
/**
 * A refused reattach says nothing about the process, so a failed listing must
 * still mean wait.
 */
test("Sprite provisioning stays reattach-only after a reattach's own upgrade is refused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  let attaches = 0;
  let listings = 0;
  const sprite = {
    spawn(_file: string, args: string[], options?: { sessionId?: string }) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (options?.sessionId) {
          attaches += 1;
          child.emit("error", new Error("Received network error or non-101 status code (url: wss://x)"));
          return;
        }
        if (isInstall(body)) {
          toolchainSpawns += 1;
          child.emit("exit", null); // the socket dropped under the installer
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      if (toolchainSpawns === 0) return [];
      listings += 1;
      // Listed once, for the reattach that is then refused. Every
      // listing after that fails.
      if (listings > 1) throw new Error("Network error: fetch failed");
      return [
        {
          id: "install-1",
          command: `sh -c ${agentToolchainScript(AGENT_BINARIES)}`,
          workdir: "/",
          created: new Date(),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver
    .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  for (const delay of EXEC_HANDSHAKE_RETRY_DELAYS_MS) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  const result = await pending;
  assert.ok(result instanceof ProvisionFailure, String(result));
  assert.equal(attaches, 1, "the kept process was joined once");
  assert.equal(toolchainSpawns, 1, "and never started a second time while the listing was down");
});

/**
 * A previous run can leave its copy alive under the disconnect grace. It is
 * joined, not raced.
 */
test("Sprite provisioning joins a copy of the script already running on the machine", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  let attaches = 0;
  const sprite = {
    spawn(_file: string, args: string[], options?: { sessionId?: string }) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (options?.sessionId) {
          attaches += 1;
          child.stdout.write("bento-toolchain-missing: \n");
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0);
          return;
        }
        if (isInstall(body)) toolchainSpawns += 1;
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      // The previous run's installer, still going, and a finished one that is
      // not joined.
      const command = `sh -c ${agentToolchainScript(AGENT_BINARIES)}`;
      return [
        { id: "old-done", command, workdir: "/", created: new Date(Date.now() - 600_000), bytesPerSecond: 0, isActive: false, tty: false },
        { id: "old-live", command, workdir: "/", created: new Date(Date.now() - 120_000), bytesPerSecond: 0, isActive: true, tty: false },
      ];
    },
    filesystem() {
      return { async readdir() { return []; } };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await driver.provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" });
  assert.equal(attaches, 1, "the live copy is joined");
  assert.equal(toolchainSpawns, 0, "and no second installer is started beside it");
});

test("Sprite provisioning does not start a second script while the session list is down", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let toolchainSpawns = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (isInstall(body)) {
          toolchainSpawns += 1;
          child.emit("exit", -1);
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      throw new Error("Network error: fetch failed");
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver
    .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  for (const delay of EXEC_HANDSHAKE_RETRY_DELAYS_MS) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  const result = await pending;
  assert.ok(result instanceof ProvisionFailure);
  assert.equal(result.phase, "install");
  assert.equal(result.blame, "provider");
  assert.match(result.message, /closed before the provisioning script reported an exit/);
  assert.match(result.message, /after 4 attempts/);
  assert.doesNotMatch(result.message, /exit code -1/);
  assert.equal(toolchainSpawns, 1);
});

/** A missing exit is the provider's socket, not the project's checkout. */
test("Sprite provisioning blames a checkout whose socket closed on the provider", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let cloneSpawns = 0;
  const sprite = {
    spawn(_file: string, args: string[], options?: { maxRunAfterDisconnect?: string }) {
      const child = fakeChild();
      const body = args[1] ?? "";
      queueMicrotask(() => {
        if (body.includes("git clone")) {
          cloneSpawns += 1;
          assert.equal(options?.maxRunAfterDisconnect, "10m");
          child.stderr.write("fatal: early close\n");
          child.emit("exit", null);
          return;
        }
        if (body.includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver
    .provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      repositories: [{ name: "api", cloneUrl: "https://github.com/acme/api.git", branch: "feature/work" }],
    })
    .then(
      () => "resolved",
      (err: unknown) => err,
    );
  for (const delay of EXEC_HANDSHAKE_RETRY_DELAYS_MS) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  const result = await pending;
  assert.ok(result instanceof ProvisionFailure);
  assert.equal(result.phase, "checkout");
  assert.equal(result.blame, "provider");
  assert.match(result.message, /closed before the provisioning script reported an exit after 4 attempts/);
  assert.doesNotMatch(result.message, /exit code/);
  assert.match(result.stderr ?? "", /early close/);
  assert.equal(cloneSpawns, 1 + EXEC_HANDSHAKE_RETRY_DELAYS_MS.length);
});

test("the SDK versions Sprites 2 creation and binary file writes", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ name: "pin", backend: "sprites_2" }));
  const client = new SpritesClient("test-token", { apiVersion: SPRITES_2_API_VERSION });
  const sprite = await client.createSprite("pin", { maxCpus: 2, maxRamGb: 4 });
  assert.equal(sprite.backend, "sprites_2");
  const bytes = Buffer.from([0, 0x80, 0xff]);
  await sprite.filesystem("/").writeFile("/tmp/test", bytes, { mode: 0o600 });
  assert.equal(fetch.mock.callCount(), 2);
  const [[, create], [writeUrl, write]] = fetch.mock.calls.map(({ arguments: args }) => args);
  assert.equal(new Headers(create.headers).get("Sprites-Api-Version"), SPRITES_2_API_VERSION);
  assert.deepEqual(JSON.parse(create.body), { name: "pin", config: { max_cpus: 2, max_ram_gb: 4 } });
  assert.equal(new Headers(write.headers).get("Sprites-Api-Version"), SPRITES_2_API_VERSION);
  assert.equal(new Headers(write.headers).get("Content-Type"), "application/octet-stream");
  assert.equal(new URL(writeUrl).searchParams.get("mode"), "0600");
  assert.deepEqual(write.body, bytes);
});

test("Sprites 2 stages an argument above Fly's per-argument byte limit", () => {
  assert.equal(planExecLaunch(["echo", "x".repeat(8192)], undefined, true).launcher, undefined);
  assert.ok(planExecLaunch(["echo", "x".repeat(8193)], undefined, true).launcher);
});

test("the SDK requests root only for a new Sprites 2 exec", () => {
  const sprite = {
    name: "pin",
    backend: "sprites_2",
    client: { token: "token", baseURL: "https://example.invalid" },
  } as unknown as Sprite;
  const wire = (command: SpriteCommand) =>
    (command as unknown as { wsCmd: { url: string; headers: Record<string, string> } }).wsCmd;
  const fresh = wire(new SpriteCommand(sprite, "true"));
  assert.equal(fresh.headers["Sprites-Api-Version"], "2026-12-01");
  assert.equal(new URL(fresh.url).searchParams.get("user"), "root");
  const attach = wire(new SpriteCommand(sprite, "true", [], { sessionId: "sess-9" }));
  assert.equal(attach.headers["Sprites-Api-Version"], "2026-12-01");
  assert.equal(new URL(attach.url).searchParams.has("user"), false);
  const legacy = wire(new SpriteCommand({ ...sprite, backend: "sprites_1" } as Sprite, "true"));
  assert.equal(legacy.headers["Sprites-Api-Version"], undefined);
  assert.equal(new URL(legacy.url).searchParams.has("user"), false);
});

/**
 * Pins the three SDK behaviors reattach rests on: max_run_after_disconnect on
 * the exec URL, sessionId routing to /exec/{id}, and a close on the private
 * WSCommand that does not signal the process.
 */
test("the installed SDK still supports surviving a disconnect and reattaching", () => {
  const sprite = {
    name: "pin",
    client: { token: "token", baseURL: "https://example.invalid" },
  } as unknown as Sprite;
  const kept = new SpriteCommand(sprite, "claude", [], { maxRunAfterDisconnect: "10m" });
  const keptWs = (kept as unknown as { wsCmd?: { url?: string } }).wsCmd;
  assert.match(keptWs?.url ?? "", /max_run_after_disconnect=10m/);

  const attach = new SpriteCommand(sprite, "claude", [], { sessionId: "sess-9" });
  const attachWs = (attach as unknown as { wsCmd?: { url?: string; isAttach?: boolean; close?: unknown } }).wsCmd;
  assert.match(attachWs?.url ?? "", /\/exec\/sess-9\?/);
  assert.equal(attachWs?.isAttach, true);
  assert.equal(typeof attachWs?.close, "function");

  // Sessions are found again through listSessions on the Sprite class,
  // and a stop reaches the process over HTTP through killSession.
  assert.equal(typeof SpriteClass.prototype.listSessions, "function");
  assert.equal(typeof SpriteClass.prototype.killSession, "function");

  /**
   * The keep-awake hold rides execFileHTTP, so a renewal cannot be lost with
   * the command's socket.
   */
  assert.equal(typeof SpriteClass.prototype.execFileHTTP, "function");
});

/** The checkpoint stream reports failure as an error message, not a rejection. */
test("Sprite snapshot surfaces a checkpoint the sandbox failed to take", async () => {
  const sprite = {
    async createCheckpoint() {
      return {
        async processAll(handler: (message: { type: string; error?: string; data?: string }) => void) {
          handler({ type: "info", data: "creating checkpoint" });
          handler({ type: "error", error: "disk full" });
        },
        close() {},
      };
    },
    async listCheckpoints() {
      return [{ id: "v1", createTime: new Date(0) }];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await assert.rejects(
    driver.snapshot({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "before stage"),
    /disk full/,
  );
});

/** The checkpoint fetch carries no timeout at any layer. */
test("Sprite snapshot gives up when listing checkpoints stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const sprite = {
    async createCheckpoint() {
      return {
        async processAll() {},
        close() {},
      };
    },
    listCheckpoints() {
      return new Promise(() => {});
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const outcome = driver
    .snapshot({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "before stage")
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  await settle();
  t.mock.timers.tick(6 * 60_000);
  const result = await outcome;
  assert.ok(result instanceof Error, "a stalled checkpoint listing must fail rather than hang");
  assert.match(result.message, /listing checkpoints did not finish within/);
});

test("Sprite attach gives up when listing sessions stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const sprite = {
    listSessions() {
      return new Promise(() => {});
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const outcome = driver
    .attach({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude"])
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  await settle();
  t.mock.timers.tick(SESSION_LIST_TIMEOUT_MS + 1_000);
  const result = await outcome;
  assert.ok(result instanceof Error, "a stalled session listing must fail rather than hang");
  assert.match(result.message, /listing sessions did not finish within/);
});

test("Sprite lookup fails when the info endpoint never answers", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const driver = new SpriteDriver({ token: "token" });
  (driver as unknown as { client: { getSprite(): Promise<unknown> } }).client = {
    getSprite: () => new Promise(() => {}),
  };

  const outcome = driver
    .snapshot({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "before stage")
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  // One bound per attempt, then the short wait before the next lookup.
  // The last attempt throws and does not sleep.
  for (let attempt = 0; attempt < 5; attempt++) {
    await settle();
    t.mock.timers.tick(SPRITE_LOOKUP_TIMEOUT_MS);
    await settle();
    if (attempt < 4) {
      t.mock.timers.tick(2_000);
      await settle();
    }
  }
  const result = await outcome;
  assert.ok(result instanceof Error, "a stalled sprite lookup must fail rather than hang");
  assert.match(result.message, /looking up the sprite did not finish within/);
});

test("Sprite snapshot gives up on a checkpoint stream that stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let closed = false;
  const sprite = {
    async createCheckpoint() {
      return {
        processAll() {
          return new Promise(() => {});
        },
        close() {
          closed = true;
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const outcome = driver
    .snapshot({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "before stage")
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  await settle();
  t.mock.timers.tick(6 * 60_000);
  const result = await outcome;
  assert.ok(result instanceof Error, "the stalled checkpoint must fail rather than hang");
  assert.match(result.message, /did not finish within/);
  assert.ok(closed, "the stalled stream was closed");
});

/** Filesystem calls have no SDK timeout either. */
test("Sprite provisioning fails rather than hangs when a filesystem call stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const sprite = {
    spawn() {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        readdir() {
          return new Promise(() => {});
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const outcome = driver
    .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
    .then(
      () => "resolved",
      (err: Error) => err,
    );
  await settle();
  await settle();
  t.mock.timers.tick(6 * 60_000);
  const result = await outcome;
  assert.ok(result instanceof Error, "the stalled provision must fail rather than hang");
  assert.match(result.message, /listing the workspace did not finish/);
});

function exportBundlePath(script: string): string {
  const match = script.match(/bundle='([^']+)'/);
  assert.ok(match, `the export script does not name its bundle: ${script}`);
  return match[1]!;
}

function listedSession(command: string, id = "sess") {
  return {
    id,
    command,
    workdir: "/workspace",
    created: new Date(0),
    bytesPerSecond: 0,
    isActive: true,
    tty: false,
  };
}

/**
 * A reattach's second spawn is wired only after its "spawn" event, so stdout
 * follows it by a turn.
 */
function finishAfterSpawn(child: FakeChild, write: () => void): void {
  queueMicrotask(() => {
    child.emit("spawn");
    queueMicrotask(write);
  });
}

test("Sprite repository export returns committed objects without credentials", async () => {
  const bundle = Buffer.from("bundle bytes");
  let script = "";
  const sprite = {
    spawn(_file: string, args: string[]) {
      script = args[1] ?? script;
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.write("base-sha\nhead-sha\n");
        child.stdout.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readFile(path: string) {
          assert.equal(path, exportBundlePath(script));
          return bundle;
        },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  const exported = await driver.exportRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    "main",
  );
  assert.equal(exported?.baseSha, "base-sha");
  assert.equal(exported?.headSha, "head-sha");
  assert.deepEqual(exported?.data, bundle);
  assert.match(script, /git bundle create "\$bundle" HEAD "\^\$base_sha"/);
  assert.doesNotMatch(script, /base64/);

  await driver.exportRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    "main",
    { selfContained: true },
  );
  assert.match(script, /git bundle create "\$bundle" HEAD/);
  assert.doesNotMatch(script, /git bundle create "\$bundle" HEAD "\^\$base_sha"/);
  assert.doesNotMatch(script, /base_sha.*head_sha.*exit 3/);
});

/**
 * While git bundle is the foreground process the session is listed as `git
 * bundle create /tmp/...`, not `sh`.
 */
test("Sprite repository export reattaches when the session is listed as git bundle", async () => {
  const bundle = Buffer.from("bundle bytes");
  let script = "";
  const spawns: { sessionId?: string }[] = [];
  const sprite = {
    spawn(_file: string, args: string[], options?: { sessionId?: string }) {
      spawns.push({ ...(options?.sessionId ? { sessionId: options.sessionId } : {}) });
      if (args[1]) script = args[1];
      const child = fakeChild();
      if (options?.sessionId) {
        finishAfterSpawn(child, () => {
          child.stdout.write("base-sha\nhead-sha\n");
          child.stdout.end();
          child.emit("exit", 0);
        });
        return child;
      }
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      const path = exportBundlePath(script);
      return [listedSession(`git bundle create ${path} HEAD ^abc`)];
    },
    filesystem() {
      return {
        async readFile() {
          return bundle;
        },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  const exported = await driver.exportRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    "main",
  );
  assert.equal(exported?.baseSha, "base-sha");
  assert.deepEqual(exported?.data, bundle);
  assert.equal(spawns.length, 2, "the driver should have reattached to the git session");
  assert.equal(spawns[1]?.sessionId, "sess");
});

/**
 * git finished, the exit frame never arrived, and the session is gone. The
 * bundle is on disk.
 */
test("Sprite repository export reads the bundle when the process exited before the exit frame", async () => {
  const bundle = Buffer.from("bundle bytes");
  let spawns = 0;
  const sprite = {
    spawn() {
      spawns += 1;
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem() {
      return {
        async readFile(path: string, encoding?: string) {
          if (encoding === "utf8") return "base-sha\nhead-sha\n";
          assert.match(path, /\.bundle$/);
          return bundle;
        },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  const exported = await driver.exportRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    "main",
  );
  assert.equal(exported?.headSha, "head-sha");
  assert.deepEqual(exported?.data, bundle);
  assert.equal(spawns, 1, "a finished bundle must not be exported again");
});

test("Sprite repository export starts the script again when the drop left nothing behind", async () => {
  const bundle = Buffer.from("bundle bytes");
  let spawns = 0;
  const sprite = {
    spawn() {
      spawns += 1;
      const child = fakeChild();
      const ready = spawns >= 2;
      queueMicrotask(() => {
        if (!ready) {
          child.emit("exit", -1);
          return;
        }
        child.stdout.write("base-sha\nhead-sha\n");
        child.emit("exit", 0);
      });
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem() {
      return {
        async readFile(path: string) {
          if (spawns < 2) {
            throw new FilesystemError(`open ${path}: no such file or directory`, "ENOENT", path, "readFile");
          }
          return bundle;
        },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  const exported = await driver.exportRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    "main",
  );
  assert.deepEqual(exported?.data, bundle);
  assert.equal(spawns, 2);
});

test("Sprite repository export does not start a second git while the first is still listed", async () => {
  let script = "";
  let listings = 0;
  let spawns = 0;
  const sprite = {
    spawn(_file: string, args: string[]) {
      spawns += 1;
      if (args[1]) script = args[1];
      const child = fakeChild();
      queueMicrotask(() => child.emit("exit", -1));
      return child;
    },
    async listSessions() {
      listings += 1;
      // The reattach's own listing misses it. The check after that
      // sees git still running and must not launch another copy.
      if (listings === 1) return [];
      return [listedSession(`git bundle create ${exportBundlePath(script)} HEAD ^abc`)];
    },
    filesystem() {
      return {
        async readFile(path: string) {
          throw new FilesystemError(`open ${path}: no such file or directory`, "ENOENT", path, "readFile");
        },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await assert.rejects(
    () =>
      driver.exportRepository({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "api", "main"),
    /process was gone when the driver tried to reattach/,
  );
  assert.equal(spawns, 1);
});

test("Sprite repository export does not retry a git failure", async () => {
  let spawns = 0;
  const sprite = {
    spawn() {
      spawns += 1;
      const child = fakeChild();
      queueMicrotask(() => {
        child.stderr.write("fatal: not a git repository\n");
        child.emit("exit", 128);
      });
      return child;
    },
    filesystem() {
      return { async rm() {} };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  await assert.rejects(
    () =>
      driver.exportRepository({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "api", "main"),
    /could not export api: fatal: not a git repository/,
  );
  assert.equal(spawns, 1);
});

test("Sprite repository import uploads a bundle and fast-forwards with a compare-and-swap", async () => {
  const writes: { path: string; data: Buffer }[] = [];
  const removed: string[] = [];
  const scripts: string[] = [];
  const oldHead = "1".repeat(40);
  const newHead = "2".repeat(40);
  const data = Buffer.from("trusted landing bundle");
  const sprite = {
    spawn(file: string, args: string[]) {
      assert.equal(file, "sh");
      assert.equal(args[0], "-lc");
      scripts.push(args[1] ?? "");
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.write(`${newHead}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async writeFile(path: string, contents: Buffer) {
          writes.push({ path, data: contents });
        },
        async rm(path: string) {
          removed.push(path);
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);

  const outcome = await driver.importRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    { baseSha: oldHead, headSha: newHead, data },
    { branch: "swarm/demo", expectedHeadSha: oldHead },
  );

  assert.deepEqual(outcome, { ok: true, headSha: newHead });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]!.data, data);
  assert.deepEqual(removed, [writes[0]!.path]);
  assert.match(scripts[0]!, /symbolic-ref --quiet --short HEAD/);
  assert.match(scripts[0]!, /git diff --quiet/);
  assert.match(scripts[0]!, /git merge --ff-only/);
  assert.doesNotMatch(scripts[0]!, /reset|force/);
});

test("Sprite repository import classifies a moved head as retryable", async () => {
  const sprite = {
    spawn() {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stderr.write("the swarm branch moved from old to new\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 12);
      });
      return child;
    },
    filesystem() {
      return { async writeFile() {}, async rm() {} };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);
  const outcome = await driver.importRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    "api",
    { baseSha: "1".repeat(40), headSha: "2".repeat(40), data: Buffer.from("bundle") },
    { branch: "swarm/demo", expectedHeadSha: "1".repeat(40) },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.reason, "moved");
});

/** A refused delete must not read as a machine gone: a sprite is billed until deleted. */
test("destroying a sprite tolerates one that is already gone and reports everything else", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempted: string[] = [];
  let failure: unknown = null;
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  (driver as unknown as { client: { deleteSprite(name: string): Promise<void> } }).client = {
    async deleteSprite(name: string) {
      attempted.push(name);
      if (failure) throw failure;
    },
  };
  const handle = { externalId: "bento-feature", provider: "sprite" as const, workdir: "/workspace" };

  await driver.destroy(handle);
  assert.deepEqual(attempted, ["bento-feature"]);

  // Already gone is the one outcome that means the same thing as a
  // successful delete.
  failure = new APIError("sprite not found", { statusCode: 404 });
  await driver.destroy(handle);
  failure = new Error("Failed to delete sprite (status 404): no such sprite");
  await driver.destroy(handle);

  // A refusal reaches the caller at once, so the delete route can answer 502
  // and keep the card.
  attempted.length = 0;
  failure = new APIError("forbidden", { statusCode: 403 });
  await assert.rejects(driver.destroy(handle), /forbidden/);
  assert.equal(attempted.length, 1);
  failure = new Error("fetch failed");
  await assert.rejects(driver.destroy(handle), /fetch failed/);
  assert.equal(attempted.length, 2);

  // A control plane that is unwell gets asked again, and still
  // reaches the caller once the waits are spent.
  attempted.length = 0;
  failure = new APIError("upstream is unwell", { statusCode: 500 });
  const pending = driver.destroy(handle).then(
    () => "ok" as const,
    (err: Error) => err,
  );
  await settle();
  assert.equal(attempted.length, 1);
  for (const delay of SPRITE_DESTROY_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay);
    await settle();
  }
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /upstream is unwell/);
  assert.equal(attempted.length, SPRITE_DESTROY_RETRY_DELAYS_MS.length + 1);
});

test("destroying a sprite retries a transient control-plane failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  (driver as unknown as { client: { deleteSprite(name: string): Promise<void> } }).client = {
    async deleteSprite() {
      calls += 1;
      if (calls === 1) throw new APIError("service temporarily unavailable, please retry", { statusCode: 503 });
      if (calls === 2) throw new Error("Network error: fetch failed");
    },
  };
  const handle = { externalId: "bento-feature", provider: "sprite" as const, workdir: "/workspace" };

  let settled = false;
  const pending = driver.destroy(handle).then(() => {
    settled = true;
  });
  await settle();
  assert.equal(calls, 1);
  assert.equal(settled, false);
  t.mock.timers.tick(SPRITE_DESTROY_RETRY_DELAYS_MS[0]!);
  await settle();
  assert.equal(calls, 2);
  assert.equal(settled, false);
  t.mock.timers.tick(SPRITE_DESTROY_RETRY_DELAYS_MS[1]!);
  await pending;
  assert.equal(calls, 3);
});

/** A timeout is still not "gone", and a status the API returned is answered once. */
test("a sprite lookup retries a control-plane timeout and still reports a real failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const notices: string[] = [];
  let calls = 0;
  const client = {
    async getSprite() {
      calls += 1;
      throw new Error("Network error: The operation was aborted due to timeout");
    },
  };
  const pending = spriteExistsWithRetry(client as never, "bento-e2e", (err) => {
    notices.push(err instanceof Error ? err.message : String(err));
    throw new Error("progress must not replace the lookup error");
  }).then(
    (found) => found as boolean | Error,
    (err: Error) => err,
  );

  await settle();
  assert.equal(calls, 1);
  for (const delay of SPRITE_LOOKUP_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay);
    await settle();
  }
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /aborted due to timeout/);
  assert.equal(calls, SPRITE_LOOKUP_RETRY_DELAYS_MS.length + 1);
  assert.equal(notices.length, SPRITE_LOOKUP_RETRY_DELAYS_MS.length);

  calls = 0;
  const flaky = {
    async getSprite() {
      calls += 1;
      if (calls < 3) throw new Error("Network error: fetch failed");
      return { name: "bento-e2e" };
    },
  };
  const found = spriteExistsWithRetry(flaky as never, "bento-e2e");
  await settle();
  t.mock.timers.tick(SPRITE_LOOKUP_RETRY_DELAYS_MS[0]!);
  await settle();
  t.mock.timers.tick(SPRITE_LOOKUP_RETRY_DELAYS_MS[1]!);
  await settle();
  assert.equal(await found, true);
  assert.equal(calls, 3);

  // A 404 on the last try is "gone", which is what the e2e wants before
  // it creates a machine.
  calls = 0;
  const absent = {
    async getSprite() {
      calls += 1;
      if (calls < 3) throw new Error("Network error: The operation was aborted due to timeout");
      throw new APIError("sprite not found", { statusCode: 404 });
    },
  };
  const gone = spriteExistsWithRetry(absent as never, "bento-e2e");
  await settle();
  t.mock.timers.tick(SPRITE_LOOKUP_RETRY_DELAYS_MS[0]!);
  await settle();
  t.mock.timers.tick(SPRITE_LOOKUP_RETRY_DELAYS_MS[1]!);
  await settle();
  assert.equal(await gone, false);
  assert.equal(calls, 3);

  // A response with a status is answered once. Waiting here would turn
  // a refused token into a long pause.
  calls = 0;
  notices.length = 0;
  const refused = {
    async getSprite() {
      calls += 1;
      throw new APIError("upstream is unwell", { statusCode: 500 });
    },
  };
  await assert.rejects(
    spriteExistsWithRetry(refused as never, "bento-e2e", (err) => {
      notices.push(String(err));
    }),
    /upstream is unwell/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(notices, []);
});

/**
 * delete-sprite.ts's only pending work during a retry is this timer. Unref'd,
 * Node exits with "unsettled top-level await".
 */
test("a sprite lookup retry keeps its backoff on the event loop", async () => {
  // A separate process, because the check replaces setTimeout. The script
  // runs the callback itself.
  const source = `
    import { APIError } from "@fly/sprites";
    import { spriteExistsWithRetry } from "./src/sprite.ts";
    const real = global.setTimeout;
    let referenced = false;
    let release = () => {};
    global.setTimeout = (fn, ms, ...args) => {
      const timer = real(fn, ms, ...args);
      referenced = timer.hasRef();
      release = () => {
        clearTimeout(timer);
        fn(...args);
      };
      return timer;
    };
    let calls = 0;
    const pending = spriteExistsWithRetry({
      async getSprite() {
        calls += 1;
        if (calls === 1) throw new Error("Network error: The operation was aborted due to timeout");
        throw new APIError("upstream is unwell", { statusCode: 500 });
      },
    }, "bento-e2e");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    if (!referenced) {
      console.error("retry backoff was not keeping the event loop alive");
      process.exit(1);
    }
    global.setTimeout = real;
    release();
    await pending.then(
      () => process.exit(1),
      (err) => {
        if (!String(err).includes("upstream is unwell")) {
          console.error(err);
          process.exit(1);
        }
      },
    );
  `;
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", source],
      { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), "..") },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`${stderr}\n${stdout}\n${err.message}`));
        else resolve({ stdout, stderr });
      },
    );
  });
  assert.equal(stderr, "", stderr);
  assert.equal(stdout, "");
});

/**
 * The sprite a cold provision talks to once acquireSprite has a machine. The
 * rest of provision must finish for the retry to count.
 */
function acquiredSprite() {
  return {
    name: "bento-feature",
    async execFileHTTP() {
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    spawn(_file: string, args: string[]) {
      const child = fakeChild();
      queueMicrotask(() => {
        if ((args[1] ?? "").includes("bento-toolchain-check")) child.stdout.write("bento-toolchain-needed: claude\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", 0);
      });
      return child;
    },
    filesystem() {
      return {
        async readdir() {
          throw new TypeError("Cannot read properties of null (reading 'map')");
        },
      };
    },
  };
}

/**
 * A createSprite that 500s may still have made the machine, so a retry looks
 * the name up before another create.
 */
test("Sprite provisioning retries a control-plane 500 and reuses the sprite a failed create made", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const html500 = () =>
    new APIError("<title>500 Internal Server Error · Sprites · Fly.io</title>", { statusCode: 500 });

  // The 500 created the machine. The next lookup finds it, so create
  // runs once.
  {
    const messages: string[] = [];
    let lookups = 0;
    let creates = 0;
    const sprite = acquiredSprite();
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        lookups += 1;
        if (lookups === 1) throw new APIError("sprite not found", { statusCode: 404 });
        return sprite;
      },
      async createSprite() {
        creates += 1;
        throw html500();
      },
    };
    const pending = driver.provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      repositories: [],
      onProgress: (message) => {
        messages.push(message);
      },
    });
    await settle();
    assert.equal(creates, 1);
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[0]!);
    const handle = await pending;
    assert.equal(handle.externalId, "bento-feature");
    assert.equal(creates, 1);
    assert.ok(messages.some((message) => message.includes("Creating the sandbox failed on the control plane")));
    assert.ok(messages.includes("Starting sandbox."));
  }

  // Still missing: one confirming lookup, then a second create. When that
  // 500s too, the original error comes back.
  {
    let lookups = 0;
    let creates = 0;
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        lookups += 1;
        throw new APIError("sprite not found", { statusCode: 404 });
      },
      async createSprite() {
        creates += 1;
        throw html500();
      },
    };
    let settled = false;
    const pending = driver
      .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
      .then(
        () => {
          settled = true;
          return "ok" as const;
        },
        (err: Error) => {
          settled = true;
          return err;
        },
      );
    await settle();
    assert.equal(creates, 1);
    // The wait the 500 itself asked for. The sprite is still absent,
    // and that single 404 must not spend another create.
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[0]!);
    await settle();
    assert.equal(creates, 1);
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[1]!);
    await settle();
    assert.equal(creates, 2);
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[2]!);
    await settle();
    const result = await pending;
    assert.equal(settled, true);
    assert.ok(result instanceof Error);
    assert.match(result.message, /500 Internal Server Error/);
    assert.equal(creates, 2);
    assert.ok(lookups > 1);
  }

  // A lookup that 500s has not said the sprite is missing, so it must
  // not spend a create.
  {
    let creates = 0;
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        throw html500();
      },
      async createSprite() {
        creates += 1;
        throw new Error("create should not run");
      },
    };
    const pending = driver
      .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
      .then(
        () => "ok" as const,
        (err: Error) => err,
      );
    await settle();
    for (const delay of SPRITE_ACQUIRE_RETRY_DELAYS_MS) {
      t.mock.timers.tick(delay);
      await settle();
    }
    const result = await pending;
    assert.ok(result instanceof Error);
    assert.match(result.message, /500 Internal Server Error/);
    assert.equal(creates, 0);
  }

  {
    let creates = 0;
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        throw new APIError("sprite not found", { statusCode: 404 });
      },
      async createSprite() {
        creates += 1;
        throw new APIError("bad request", { statusCode: 400 });
      },
    };
    let settled = false;
    const pending = driver
      .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
      .then(
        () => {
          settled = true;
          return "ok" as const;
        },
        (err: Error) => {
          settled = true;
          return err;
        },
      );
    await settle();
    assert.equal(settled, true);
    assert.equal(creates, 1);
    const result = await pending;
    assert.ok(result instanceof Error);
    assert.match(result.message, /bad request/);
  }

  // A 429 names its own wait, and a sprite a previous attempt made is reused.
  {
    const messages: string[] = [];
    let lookups = 0;
    let creates = 0;
    const sprite = acquiredSprite();
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        lookups += 1;
        if (lookups === 1) throw new APIError("sprite not found", { statusCode: 404 });
        return sprite;
      },
      async createSprite() {
        creates += 1;
        throw new APIError("Sprite creation rate limit exceeded", {
          statusCode: 429,
          retryAfterSeconds: 60,
        });
      },
    };
    const pending = driver.provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      repositories: [],
      onProgress: (message) => {
        messages.push(message);
      },
    });
    await settle();
    assert.equal(creates, 1);
    t.mock.timers.tick(59_000);
    await settle();
    assert.equal(lookups, 1, "the rate limit wait should elapse before another lookup");
    t.mock.timers.tick(1_000);
    const handle = await pending;
    assert.equal(handle.externalId, "bento-feature");
    assert.equal(creates, 1);
    assert.ok(messages.some((message) => message.includes("Sprite creation is rate limited")));
  }
});

/**
 * From sandbox-e2e run 35762235632: a 500, lookups that 404 or hang, then a
 * 429. Spent short waits must not stop the rate limit wait.
 */
test("Sprite provisioning waits out a rate limit even after the short retries are spent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const html500 = () =>
    new APIError("<title>500 Internal Server Error · Sprites · Fly.io</title>", { statusCode: 500 });
  const rateLimited = () =>
    new APIError("Sprite creation rate limit exceeded. You can create 10 sprites per minute.", {
      statusCode: 429,
      retryAfterSeconds: 60,
    });
  const notFound = () => new APIError("sprite not found", { statusCode: 404 });

  // The run as it happened, with the machine arriving on the create
  // after the rate limit wait.
  {
    const messages: string[] = [];
    let lookups = 0;
    let creates = 0;
    const sprite = acquiredSprite();
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        lookups += 1;
        if (lookups === 3) throw new Error("Network error: The operation was aborted due to timeout");
        throw notFound();
      },
      async createSprite() {
        creates += 1;
        if (creates === 1) throw html500();
        if (creates === 2) throw rateLimited();
        return sprite;
      },
    };
    const pending = driver.provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      repositories: [],
      onProgress: (message) => {
        messages.push(message);
      },
    });
    await settle();
    assert.equal(creates, 1);
    // The 500's wait, then the lookup that confirms the machine is
    // absent, which spends the second short wait.
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[0]!);
    await settle();
    assert.equal(lookups, 2);
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[1]!);
    await settle();
    assert.equal(lookups, 3);
    t.mock.timers.tick(SPRITE_ACQUIRE_RETRY_DELAYS_MS[2]!);
    await settle();
    // Absent, so a second create, which meets the rate limit. Nothing
    // is left in the short budget, and that must not matter.
    assert.equal(lookups, 4);
    assert.equal(creates, 2);
    assert.ok(messages.some((message) => message.includes("Sprite creation is rate limited")));
    t.mock.timers.tick(59_000);
    await settle();
    assert.equal(creates, 2, "the create has to wait for the retry-after the API asked for");
    t.mock.timers.tick(1_000);
    const handle = await pending;
    assert.equal(handle.externalId, "bento-feature");
    assert.equal(creates, 3);
    assert.ok(messages.includes("Starting sandbox."));
  }

  // A limit that never clears still ends the provision, after exactly
  // the waits it is allowed, and with the 429 as the reason.
  {
    let creates = 0;
    const driver = new SpriteDriver({ token: "token" });
    (driver as unknown as { client: unknown }).client = {
      async getSprite() {
        throw notFound();
      },
      async createSprite() {
        creates += 1;
        throw rateLimited();
      },
    };
    const pending = driver
      .provision({ projectId: "project", workspaceKey: "feature", hostWorkspacePath: "/unused" })
      .then(
        () => "ok" as const,
        (err: Error) => err,
      );
    await settle();
    assert.equal(creates, 1);
    for (let wait = 0; wait < SPRITE_ACQUIRE_RATE_LIMIT_WAITS; wait++) {
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(creates, wait + 2);
    }
    const result = await pending;
    assert.ok(result instanceof Error);
    assert.match(result.message, /rate limit exceeded/);
    assert.equal(creates, SPRITE_ACQUIRE_RATE_LIMIT_WAITS + 1);
  }
});

const spriteHandle = { externalId: "bento-feature", provider: "sprite" as const, workdir: "/workspace" };

/**
 * A "sprite not found" from getSprite is retried, then the sprite is
 * addressed by the name provision stored.
 */
test("Sprite exec retries a sprite the info endpoint has not caught up to", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild();
  let calls = 0;
  const noted: Array<{ retries: number; outcome: string; reason: string; name: string }> = [];
  const driver = new SpriteDriver({
    token: "token",
    onLookupRetry(info) {
      noted.push(info);
      throw new Error("metrics must not fail the command");
    },
  });
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      calls += 1;
      if (calls < 3) throw new APIError("sprite not found", { statusCode: 404 });
      return {
        spawn() {
          return child;
        },
        async execFileHTTP() {
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
    },
    sprite() {
      throw new Error("a sprite that appears on retry must not be addressed by name");
    },
  };

  const pending = collectExec(driver.exec(spriteHandle, ["claude"])).then(
    (result) => result,
    (err: Error) => err,
  );
  await settle();
  t.mock.timers.tick(200);
  await settle();
  t.mock.timers.tick(500);
  await settle();
  await settle();
  child.emit("spawn");
  child.emit("exit", 0);
  const result = await pending;
  assert.ok(!(result instanceof Error), result instanceof Error ? result.message : "");
  assert.equal(result.exitCode, 0);
  assert.equal(calls, 3);
  assert.deepEqual(noted, [{ name: "bento-feature", retries: 2, outcome: "recovered", reason: "not_found" }]);
});

test("Sprite exec addresses a sprite by name when the info endpoint keeps saying it is missing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild();
  let lookups = 0;
  let handled: string | null = null;
  const noted: Array<{ name: string; retries: number; outcome: string; reason: string }> = [];
  const driver = new SpriteDriver({
    token: "token",
    onLookupRetry(info) {
      noted.push(info);
    },
  });
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      lookups += 1;
      throw new APIError("sprite not found", { statusCode: 404 });
    },
    sprite(name: string) {
      handled = name;
      return {
        spawn() {
          return child;
        },
        async execFileHTTP() {
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
    },
  };

  const pending = collectExec(driver.exec(spriteHandle, ["claude"])).then(
    (result) => result,
    (err: Error) => err,
  );
  for (const delay of [200, 500, 1_000, 2_000]) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  await settle();
  assert.equal(handled, "bento-feature");
  assert.equal(lookups, 5);
  assert.deepEqual(noted, [
    { name: "bento-feature", retries: 5, outcome: "addressed_by_name", reason: "not_found" },
  ]);
  child.emit("spawn");
  child.stdout.write("ok\n");
  child.emit("exit", 0);
  const result = await pending;
  assert.ok(!(result instanceof Error), result instanceof Error ? result.message : "");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /ok/);
});

test("Sprite exec stops when the command itself reports the sandbox is missing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild();
  let spawns = 0;
  const driver = new SpriteDriver({ token: "token" });
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      throw new APIError("sprite not found", { statusCode: 404 });
    },
    sprite() {
      return {
        spawn() {
          spawns += 1;
          queueMicrotask(() => child.emit("error", new Error('HTTP 404: {"error":"sprite not found"}')));
          return child;
        },
        async execFileHTTP() {
          return { stdout: "", stderr: "", exitCode: 0 };
        },
        async listSessions() {
          throw new Error("should not reattach when the sprite is gone");
        },
      };
    },
  };

  const pending = collectExec(driver.exec(spriteHandle, ["claude"])).then(
    (result) => result,
    (err: Error) => err,
  );
  for (const delay of [200, 500, 1_000, 2_000]) {
    await settle();
    t.mock.timers.tick(delay);
  }
  await settle();
  await settle();
  const result = await pending;
  assert.ok(!(result instanceof Error), result instanceof Error ? result.message : "");
  assert.equal(spawns, 1);
  assert.equal(result.exitCode, -1);
  assert.match(result.stderr, /was not found, so the command was not started/);
  assert.match(result.stderr, /Start the run again to provision a new sandbox/);
  assert.doesNotMatch(result.stderr, /[—–]/);
});

test("Sprite exec does not paper over a lookup that failed for another reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let handled = false;
  const noted: Array<{ name: string; retries: number; outcome: string; reason: string }> = [];
  const driver = new SpriteDriver({
    token: "token",
    onLookupRetry(info) {
      noted.push(info);
    },
  });
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      calls += 1;
      throw new APIError("upstream is unwell", { statusCode: 500 });
    },
    sprite() {
      handled = true;
      return {};
    },
  };

  const pending = collectExec(driver.exec(spriteHandle, ["claude"])).then(
    () => "resolved" as const,
    (err: Error) => err,
  );
  for (let i = 0; i < 6; i++) {
    await settle();
    t.mock.timers.tick(2_000);
  }
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /upstream is unwell/);
  assert.equal(handled, false);
  assert.equal(calls, 5);
  assert.deepEqual(noted, [{ name: "bento-feature", retries: 5, outcome: "failed", reason: "transient" }]);

  let unauthorized = 0;
  noted.length = 0;
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      unauthorized += 1;
      throw new APIError("unauthorized", { statusCode: 401 });
    },
    sprite() {
      throw new Error("an unauthorized lookup must not fall through to a handle");
    },
  };
  await assert.rejects(collectExec(driver.exec(spriteHandle, ["claude"])), /unauthorized/);
  assert.equal(unauthorized, 1);
  assert.deepEqual(noted, []);
});

test("Sprite exec reports a lookup that mixed a missing sprite with a blinking API", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const noted: Array<{ name: string; retries: number; outcome: string; reason: string }> = [];
  const driver = new SpriteDriver({
    token: "token",
    onLookupRetry(info) {
      noted.push(info);
    },
  });
  (driver as unknown as { client: Record<string, unknown> }).client = {
    async getSprite() {
      calls += 1;
      if (calls === 1) throw new APIError("sprite not found", { statusCode: 404 });
      throw new APIError("upstream is unwell", { statusCode: 500 });
    },
    sprite() {
      throw new Error("a failed lookup must not be addressed by name");
    },
  };

  const pending = collectExec(driver.exec(spriteHandle, ["claude"])).then(
    () => "resolved" as const,
    (err: Error) => err,
  );
  for (let i = 0; i < 6; i++) {
    await settle();
    t.mock.timers.tick(2_000);
  }
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /upstream is unwell/);
  assert.equal(calls, 5);
  assert.deepEqual(noted, [{ name: "bento-feature", retries: 5, outcome: "failed", reason: "mixed" }]);
});

test("sandboxErrorKind tells the concurrent sprite limit apart from the creation rate limit", () => {
  // Both are 429s. Only the error code says which one will clear on its own.
  assert.equal(
    sandboxErrorKind(new APIError("too many sprites", { statusCode: 429, errorCode: "concurrent_sprite_limit_exceeded" })),
    "capacity",
  );
  assert.equal(
    sandboxErrorKind(new APIError("slow down", { statusCode: 429, errorCode: "sprite_creation_rate_limited" })),
    "rate_limited",
  );
  assert.equal(
    sandboxErrorKind(new Error('Failed to create sprite (status 429): {"error":"concurrent_sprite_limit_exceeded"}')),
    "capacity",
  );
  assert.equal(sandboxErrorKind(new Error("Failed to create sprite (status 429): busy")), "rate_limited");
  assert.equal(sandboxErrorKind(new APIError("upstream is unwell", { statusCode: 503 })), "control_plane");
  assert.equal(sandboxErrorKind(new Error("Network error: fetch failed")), "control_plane");
  assert.equal(sandboxErrorKind(new APIError("forbidden", { statusCode: 403 })), "other");
  assert.equal(sandboxErrorKind(new Error("Command failed with exit code 1")), "other");
});

/**
 * Fly's edge refuses an exec URL past roughly 64KB (a 414 undici reports as
 * "non-101"), so the command is staged in a launcher and the URL carries only
 * `sh <launcher>`.
 */
test("Sprite exec stages a command that does not fit the exec URL in a launcher", async () => {
  const prompt = "plan from these sources: " + "<div class=\"hub\">{ color: #fff; }</div>\n".repeat(1500);
  const child = fakeChild();
  const spawns: { file: string; args: string[]; options?: Record<string, unknown> }[] = [];
  const writes: { path: string; data: string; options?: { mode?: number } }[] = [];
  const removed: string[] = [];
  const sprite = {
    spawn(file: string, args: string[], options?: Record<string, unknown>) {
      spawns.push({ file, args, ...(options ? { options } : {}) });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem() {
      return {
        async writeFile(path: string, data: string, options?: { mode?: number }) {
          writes.push({ path, data, ...(options ? { options } : {}) });
        },
        async rm(path: string) {
          removed.push(path);
        },
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["codex", "exec", prompt, "--json"], {
      cwd: "/workspace/bento",
      env: { OPENAI_API_KEY: "sk-test", NOTE: "it's a 'quoted'\nvalue" },
      sessionKey: "run-1",
    }),
  );
  await settle();
  child.stdout.write('{"type":"turn.completed"}\n');
  child.emit("exit", 0);
  const result = await collected;

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /turn.completed/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, "/tmp/bento-exec-run-1.sh");
  assert.equal(writes[0]?.options?.mode, 0o600);
  const script = writes[0]?.data ?? "";
  assert.match(script, /^#!\/bin\/sh\n/);
  // It removes itself first, so no credentials stay on disk whatever happens
  // to the server.
  assert.ok(script.includes('\nrm -f -- "$0"\n'), script);
  assert.ok(script.includes("export IS_SANDBOX='1'\n"), "IS_SANDBOX still reaches the agent");
  assert.ok(script.includes("export OPENAI_API_KEY='sk-test'\n"));
  assert.ok(script.includes("export NOTE='it'\\''s a '\\''quoted'\\''\nvalue'\n"), script);
  assert.ok(script.endsWith(`exec 'codex' 'exec' '${prompt}' '--json'\n`));
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0]?.file, "sh");
  assert.deepEqual(spawns[0]?.args, ["/tmp/bento-exec-run-1.sh"]);
  assert.equal(spawns[0]?.options?.env, undefined);
  assert.equal(spawns[0]?.options?.cwd, "/workspace/bento");
  assert.equal(spawns[0]?.options?.maxRunAfterDisconnect, "10m");
  // Swept afterwards, for a launcher the sandbox never ran.
  await settle();
  assert.deepEqual(removed, ["/tmp/bento-exec-run-1.sh"]);
});

/**
 * Reported in the stream like a refused upgrade, so the executor classifies
 * and bills both the same.
 */
test("Sprite exec reports a launcher the sandbox would not take as a command that never started", async () => {
  const prompt = "x".repeat(EXEC_URL_MAX_BYTES);
  const spawns: string[] = [];
  const make = (writeFile: () => Promise<void>) => {
    const sprite = {
      spawn(file: string) {
        spawns.push(file);
        return fakeChild();
      },
      async listSessions() {
        return [];
      },
      filesystem() {
        return { writeFile, async rm() {} };
      },
    };
    const driver = new SpriteDriver({ token: "token" });
    stubClient(driver, sprite);
    return driver;
  };

  const refused = await collectExec(
    make(async () => {
      throw new Error("Failed to write file: permission denied (url: wss://api.sprites.dev/v1/sprites/x/exec?env=KEY%3Dsecret)");
    }).exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", prompt], { env: { KEY: "secret" } }),
  );
  assert.equal(refused.exitCode, -1);
  assert.match(refused.stderr, /could not take the command, so it was not started: Failed to write file: permission denied/);
  assert.doesNotMatch(refused.stderr, /secret|wss:/);
  assert.equal(refused.neverStarted, "refused", "the driver says so on the exit, not only in words");

  const gone = await collectExec(
    make(async () => {
      throw new Error("sprite not found");
    }).exec({ externalId: "bento-x", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", prompt]),
  );
  assert.equal(gone.exitCode, -1);
  assert.match(gone.stderr, /the cloud sandbox bento-x was not found, so the command was not started/);
  assert.equal(gone.neverStarted, "gone");
  assert.deepEqual(spawns, [], "nothing is spawned without its launcher");
});

/**
 * A refused upgrade whose listing shows the command started is a running
 * process: the reattach ladder's case, never "never started".
 */
test("Sprite exec does not call a started command refused when its attach fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const spawns: { options?: { sessionId?: string } }[] = [];
  const attached = fakeChild();
  const sprite = {
    spawn(_file: string, _args: string[] = [], options?: { sessionId?: string }) {
      spawns.push(options ? { options } : {});
      if (spawns.length === 1) {
        const started = fakeChild();
        queueMicrotask(() =>
          started.emit("error", new Error("WebSocket error: Received network error or non-101 status code. (url: wss://x)")),
        );
        return started;
      }
      if (spawns.length === 2) {
        return fakeChild();
      }
      queueMicrotask(() => attached.emit("spawn"));
      return attached;
    },
    async listSessions() {
      return [
        {
          id: "sess-started",
          command: "claude -p do the task",
          workdir: "/workspace",
          created: new Date(),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", "do the task"]),
  );
  await settle();
  t.mock.timers.tick(EXEC_HANDSHAKE_RETRY_DELAYS_MS[0]!);
  await settle();
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 50 && spawns.length < 3; i++) {
    await settle();
    t.mock.timers.tick(1_000);
  }
  assert.equal(spawns.length, 3, "the reattach ladder should have tried the session");
  assert.equal(spawns[2]?.options?.sessionId, "sess-started");
  await settle();
  attached.stdout.write('{"type":"result"}\n');
  attached.emit("exit", 0);
  const result = await pending;

  assert.equal(result.exitCode, 0);
  assert.match(result.stderr, /the command is running but its connection could not be opened \(attach timed out\), reattaching/);
  assert.match(result.stderr, /reattached to the running command/);
  assert.equal(result.neverStarted, undefined, "a command that started is not marked as never started");
});

test("Sprite exec reattaches to a staged command by its launcher's command line", async () => {
  const prompt = "x".repeat(EXEC_URL_MAX_BYTES);
  const child1 = fakeChild();
  const child2 = fakeChild();
  const spawns: { file: string; args: string[]; options?: Record<string, unknown> }[] = [];
  const sprite = {
    spawn(file: string, args: string[], options?: Record<string, unknown>) {
      spawns.push({ file, args, ...(options ? { options } : {}) });
      return spawns.length === 1 ? child1 : child2;
    },
    async listSessions() {
      return [
        {
          id: "sess-launcher",
          command: "sh /tmp/bento-exec-run-2.sh",
          workdir: "/workspace",
          created: new Date(0),
          bytesPerSecond: 0,
          isActive: false,
          tty: false,
        },
      ];
    },
    filesystem() {
      return {
        async writeFile() {},
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const collected = collectExec(
    driver.exec({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", prompt], {
      sessionKey: "run-2",
    }),
  );
  await settle();
  child1.emit("spawn");
  await settle();
  child1.emit("exit", -1); // the socket dropped without an exit frame
  for (let i = 0; i < 50 && spawns.length < 2; i++) await settle();
  assert.equal(spawns.length, 2, "the driver should have attached to the launcher's session");
  assert.equal(spawns[1]?.options?.sessionId, "sess-launcher");
  child2.emit("spawn");
  await settle();
  child2.stdout.write('{"type":"result"}\n');
  child2.emit("exit", 0);

  const result = await collected;
  assert.equal(result.exitCode, 0);
  assert.match(result.stderr, /reattached to the running command/);
});

test("Sprite attach finds a staged command through its session key", async () => {
  const child = fakeChild();
  const spawns: { file: string; options?: Record<string, unknown> }[] = [];
  const sprite = {
    spawn(file: string, _args: string[], options?: Record<string, unknown>) {
      spawns.push({ file, ...(options ? { options } : {}) });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    async listSessions() {
      return [
        {
          id: "sess-launcher",
          command: "sh /tmp/bento-exec-run-3.sh",
          workdir: "/workspace",
          created: new Date(0),
          bytesPerSecond: 0,
          isActive: true,
          tty: false,
        },
      ];
    },
  };
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const stream = await driver.attach(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" },
    ["claude", "-p", "the prompt the run started with"],
    { sessionKey: "run-3" },
  );
  assert.ok(stream, "the launcher's session is this run's");
  assert.equal(spawns[0]?.options?.sessionId, "sess-launcher");
  const collected = collectExec(stream);
  child.stdout.write('{"type":"result"}\n');
  child.emit("exit", 0);
  const result = await collected;
  assert.equal(result.exitCode, 0);

  // Without the key there is nothing to name the launcher by, and a
  // session that is some other run's is not adopted.
  assert.equal(
    await driver.attach({ externalId: "sprite", provider: "sprite", workdir: "/workspace" }, ["claude", "-p", "x"]),
    null,
  );
});

test("a command that fits the exec URL rides it unchanged", () => {
  const launch = planExecLaunch(["claude", "-p", "do the task"], { env: { ANTHROPIC_API_KEY: "sk" } });
  assert.equal(launch.launcher, undefined);
  assert.deepEqual(launch.spawn, {
    command: "claude",
    args: ["-p", "do the task"],
    env: { IS_SANDBOX: "1", ANTHROPIC_API_KEY: "sk" },
  });
  assert.deepEqual(launch.commandLines, ["claude"]);
  // A shell's foreground command is what the sprite lists, so the
  // reattach has to be told that line as well as `sh`.
  const shell = planExecLaunch(["sh", "-lc", "git bundle create /tmp/bento-export-1.bundle HEAD"], {
    sessionCommands: ["git bundle create /tmp/bento-export-1.bundle"],
  });
  assert.deepEqual(shell.commandLines, ["sh", "git bundle create /tmp/bento-export-1.bundle"]);

  // "<p>" is seven bytes on the URL, as the SDK encodes it.
  const html = "<p>".repeat(EXEC_URL_MAX_BYTES / 6);
  assert.ok(execUrlBytes("codex", ["exec", html], {}) > EXEC_URL_MAX_BYTES);
  assert.ok(execUrlBytes("codex", ["exec", "a".repeat(EXEC_URL_MAX_BYTES / 2)], {}) < EXEC_URL_MAX_BYTES);
  // The directory counts, with the workspace standing in when the caller
  // leaves it out.
  assert.ok(execUrlBytes("sh", ["-c", "true"], {}, "/workspace/" + "d".repeat(EXEC_URL_MAX_BYTES)) > EXEC_URL_MAX_BYTES);
  // The environment counts too: keys ride the same URL as the prompt.
  const staged = planExecLaunch(["codex", "exec", "short"], {
    env: { BIG: "v".repeat(EXEC_URL_MAX_BYTES) },
    sessionKey: "run/4 ok",
  });
  assert.equal(staged.spawn.command, "sh");
  assert.deepEqual(staged.spawn.args, ["/tmp/bento-exec-run-4-ok.sh"]);
  // Found again by the launcher's line, or by the command it exec'd
  // into, which is what a real sprite lists once the command is up.
  assert.deepEqual(staged.commandLines, ["sh /tmp/bento-exec-run-4-ok.sh", "codex"]);
});

test("a launcher exports every value intact and refuses a name no shell can", () => {
  const script = launcherScript("claude", ["-p", "it's\nmulti line"], { A: "x'y", B: "" });
  assert.equal(
    script,
    [
      "#!/bin/sh",
      "# Written by Bento for one command that did not fit the exec URL.",
      'rm -f -- "$0"',
      "export A='x'\\''y'",
      "export B=''",
      "exec 'claude' '-p' 'it'\\''s\nmulti line'",
      "",
    ].join("\n"),
  );
  assert.throws(() => launcherScript("claude", [], { "BAD-NAME": "x" }), /not a name a shell can export/);
});

test("Sprite repository import never starts a merge after upload loses its lease", async () => {
  const controller = new AbortController();
  let commands = 0;
  const sprite = {
    spawn() { commands++; return fakeChild(); },
    filesystem() {
      return {
        async writeFile() { controller.abort(new Error("usage lost")); },
        async rm() {},
      };
    },
  };
  const driver = new SpriteDriver({ token: "sprite-control-token" });
  stubClient(driver, sprite);
  await assert.rejects(driver.importRepository(
    { externalId: "sprite", provider: "sprite", workdir: "/workspace" }, "app",
    { baseSha: "1".repeat(40), headSha: "2".repeat(40), data: Buffer.from("bundle") },
    { branch: "main", expectedHeadSha: "1".repeat(40), signal: controller.signal },
  ), /usage lost/);
  assert.equal(commands, 0);
});

test("a recorded Sprite session is authoritative even beside a newer matching command", () => {
  const sessions = [1, 2].map((n) => ({ id: `session-${n}`, command: "claude -p task", workdir: "/w", created: new Date(n), bytesPerSecond: 0, isActive: true, tty: false }));
  assert.equal(selectSpriteSession(sessions, ["claude"], "session-1")?.id, "session-1");
  assert.equal(selectSpriteSession(sessions, ["claude"], "missing"), undefined);
  assert.equal(selectSpriteSession(sessions, ["claude"])?.id, "session-2");
});

test("cancelling during the initial execution identity lookup never starts an agent", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  let finishListing!: (rows: never[]) => void;
  const listingStarted = new Promise<void>((resolve) => { entered = resolve; });
  const listing = new Promise<never[]>((resolve) => { finishListing = resolve; });
  let spawns = 0;
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, {
    listSessions: () => { entered(); return listing; },
    spawn: () => {
      spawns += 1;
      const child = fakeChild();
      queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0); });
      return child;
    },
  });
  const result = collectExec(driver.exec(
    { externalId: "box", provider: "sprite", workdir: "/workspace" }, ["claude"],
    { signal: controller.signal, onExecution: async () => {} },
  ));
  await listingStarted;
  controller.abort(new Error("run was cancelled"));
  finishListing([]);
  await assert.rejects(result, /run was cancelled/);
  assert.equal(spawns, 0);
});

/**
 * Records each script's start and end. `behave` decides what it prints, how
 * it exits, and whether it waits first.
 */
function recordingSprite(
  behave: (script: string) => { exit?: number; stdout?: string; stderr?: string; wait?: Promise<void> },
): { sprite: unknown; events: string[]; scripts: string[] } {
  const events: string[] = [];
  const scripts: string[] = [];
  const label = (script: string) =>
    isCheck(script) ? "check" : isInstall(script) ? "install" : script.includes("git clone") ? "clone" : "other";
  const sprite = {
    spawn(_file: string, args: string[]) {
      const script = args[1] ?? "";
      scripts.push(script);
      events.push(`start:${label(script)}`);
      const outcome = behave(script);
      const child = fakeChild();
      void (outcome.wait ?? Promise.resolve()).then(() =>
        queueMicrotask(() => {
          events.push(`end:${label(script)}`);
          if (outcome.stdout) child.stdout.write(outcome.stdout);
          if (outcome.stderr) child.stderr.write(outcome.stderr);
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", outcome.exit ?? 0);
        }),
      );
      return child;
    },
    async listSessions() {
      return [];
    },
    filesystem: () => ({ async readdir() { return []; } }),
  };
  return { sprite, events, scripts };
}

const oneRepository = [{ name: "api", cloneUrl: "https://github.com/acme/api.git", branch: "bento/card" }];

/** The check's "ready" is the whole answer, and the full script is not sent after it. */
test("a sprite marks its boot lines as steps, and a failure to install as a line to keep", async () => {
  const { sprite } = recordingSprite((script) => {
    if (isCheck(script)) return { stdout: "bento-toolchain-needed: opencode\n" };
    if (isInstall(script)) return { stdout: "bento-toolchain-missing: opencode \n" };
    return {};
  });
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);
  const said: [string, boolean][] = [];

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    agentBinaries: ["opencode"],
    repositories: oneRepository,
    onToolchainMissing: () => {},
    onProgress: (message, options) => void said.push([message, options?.step === true]),
  });

  assert.deepEqual(
    said.map(([message, step]) => [message.split(" in this sandbox")[0], step]),
    [
      ["Starting sandbox.", true],
      ["Installing tools.", true],
      ["Could not install opencode", false],
      ["Preparing repositories.", true],
    ],
  );
});

test("a sprite that already has this run's agent settles the toolchain in one round trip", async () => {
  const { sprite, scripts } = recordingSprite((script) => (isCheck(script) ? { stdout: "bento-toolchain-ready\n" } : {}));
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);
  const messages: string[] = [];
  const phases: { phase: string; installed?: boolean }[] = [];

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    agentBinaries: ["claude"],
    onProgress: (message) => void messages.push(message),
    onPhase: ({ phase, installed }) => void phases.push({ phase, ...(installed !== undefined ? { installed } : {}) }),
  });

  assert.equal(scripts.filter(isCheck).length, 1);
  assert.equal(scripts.filter(isInstall).length, 0, "the installer script was sent to a machine with nothing to install");
  assert.match(scripts.find(isCheck) ?? "", /mkdir -p '?\/workspace'?/);
  assert.match(scripts.find(isCheck) ?? "", /ALL='claude'/);
  // A warm start with no repository is one line.
  assert.deepEqual(messages, ["Starting sandbox."]);
  assert.deepEqual(phases, [
    { phase: "acquire" },
    { phase: "install", installed: false },
    { phase: "checkout" },
    { phase: "cleanup" },
  ]);
});

test("a sprite missing this run's agent installs that one CLI", async () => {
  const { sprite, scripts } = recordingSprite((script) => (isCheck(script) ? { stdout: "bento-toolchain-needed: codex\n" } : {}));
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);
  const phases: { phase: string; installed?: boolean }[] = [];

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    agentBinaries: ["codex"],
    onPhase: ({ phase, installed }) => void phases.push({ phase, ...(installed !== undefined ? { installed } : {}) }),
  });

  const installs = scripts.filter(isInstall);
  assert.equal(installs.length, 1);
  assert.match(installs[0] ?? "", /ALL='codex'/);
  assert.deepEqual(phases[1], { phase: "install", installed: true });
});

test("a cold sprite with git starts the checkout while the agent is still installing", async () => {
  let finishInstall = () => {};
  const installing = new Promise<void>((resolve) => {
    finishInstall = resolve;
  });
  const { sprite, events } = recordingSprite((script) => {
    if (isCheck(script)) return { stdout: "bento-toolchain-needed: claude\nbento-git-present\n" };
    if (isInstall(script)) return { wait: installing };
    return {};
  });
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    agentBinaries: ["claude"],
    repositories: oneRepository,
  });
  for (let turn = 0; turn < 20; turn++) await settle();
  assert.ok(events.includes("end:clone"), `the clone waited for the install: ${events.join(", ")}`);
  assert.ok(!events.includes("end:install"));
  finishInstall();
  await pending;
  assert.ok(events.indexOf("end:install") > events.indexOf("end:clone"));
});

test("a cold sprite without git installs before it checks out", async () => {
  const { sprite, events } = recordingSprite((script) =>
    isCheck(script) ? { stdout: "bento-toolchain-needed: claude\n" } : {},
  );
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  await driver.provision({
    projectId: "project",
    workspaceKey: "feature",
    hostWorkspacePath: "/unused",
    agentBinaries: ["claude"],
    repositories: oneRepository,
  });
  assert.ok(events.indexOf("end:install") < events.indexOf("start:clone"), events.join(", "));
});

/**
 * The install's failure is the one reported: it is the provider's, which lets
 * another provider be asked.
 */
test("when the install and the checkout both fail, the install's failure is the provision's", async () => {
  let failInstall = () => {};
  const installing = new Promise<void>((resolve) => {
    failInstall = resolve;
  });
  const { sprite, events } = recordingSprite((script) => {
    if (isCheck(script)) return { stdout: "bento-toolchain-needed: claude\nbento-git-present\n" };
    if (isInstall(script)) return { wait: installing, exit: 1, stderr: "apt-get: could not resolve the mirror\n" };
    if (script.includes("git clone")) return { exit: 128, stderr: "fatal: repository 'https://github.com/acme/api.git/' not found\n" };
    return {};
  });
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const pending = driver
    .provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      agentBinaries: ["claude"],
      repositories: oneRepository,
    })
    .then(
      () => null,
      (err: unknown) => err,
    );
  for (let turn = 0; turn < 20; turn++) await settle();
  assert.ok(events.includes("end:clone"));
  failInstall();
  const err = await pending;
  assert.ok(err instanceof ProvisionFailure);
  assert.equal(err.phase, "install");
  assert.equal(err.blame, "provider");
});

test("a checkout the project broke is still the project's when it ran beside a good install", async () => {
  const { sprite } = recordingSprite((script) => {
    if (isCheck(script)) return { stdout: "bento-toolchain-needed: claude\nbento-git-present\n" };
    if (script.includes("git clone")) return { exit: 128, stderr: "fatal: repository 'https://github.com/acme/api.git/' not found\n" };
    return {};
  });
  const driver = new SpriteDriver({ token: "token" });
  stubClient(driver, sprite);

  const err = await driver
    .provision({
      projectId: "project",
      workspaceKey: "feature",
      hostWorkspacePath: "/unused",
      agentBinaries: ["claude"],
      repositories: oneRepository,
    })
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  assert.ok(err instanceof ProvisionFailure);
  assert.equal(err.phase, "checkout");
  assert.equal(err.blame, "project");
});
