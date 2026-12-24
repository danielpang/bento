import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shellQuote } from "./shell.js";
import { WorktreeManager, uncommittedChanges } from "./worktree.js";
import { SandboxedProcessDriver, commonGitDirs, type SandboxPolicy, type SandboxRuntime } from "./sandboxed-process.js";

async function worktree(): Promise<{ repo: string; dataDir: string; workspace: string; checkout: string }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "bento-srt-")));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  const workspace = path.join(dataDir, "worktrees", "card");
  const checkout = path.join(workspace, "repo");
  await mkdir(repo, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("worktree", "add", "-q", "-b", "card", checkout);
  return { repo, dataDir, workspace, checkout };
}

function fakeRuntime(seen: { command?: string; policy?: Partial<SandboxPolicy> }, errors: string[] = []): SandboxRuntime {
  return {
    initialize: async () => {},
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors, warnings: [] }),
    wrapWithSandbox: async (command, _shell, policy) => {
      seen.command = command;
      if (policy) seen.policy = policy;
      return `/bin/sh -c ${shellQuote(command)}`;
    },
  };
}

test("a worktree's commits land in the main repository, whose hooks and config stay read only", async () => {
  const { repo, dataDir, workspace, checkout } = await worktree();
  assert.deepEqual(await commonGitDirs([workspace]), [path.join(repo, ".git")]);
  assert.deepEqual(await commonGitDirs([checkout]), [path.join(repo, ".git")]);

  const driver = new SandboxedProcessDriver({ dataDir, runtime: fakeRuntime({}), home: "/home/someone" });
  const policy = await driver.policyFor(workspace, checkout, { CODEX_HOME: "~/elsewhere" });
  assert.ok(policy.filesystem.allowWrite.includes(workspace));
  assert.ok(policy.filesystem.allowWrite.includes(path.join(repo, ".git")));
  assert.ok(policy.filesystem.allowWrite.includes("/home/someone/elsewhere"));
  assert.ok(!policy.filesystem.allowWrite.includes(repo));
  for (const name of ["hooks", "config", "config.worktree"]) {
    assert.ok(policy.filesystem.denyWrite.includes(path.join(repo, ".git", name)), name);
  }
  assert.ok(policy.filesystem.denyWrite.includes(path.join(checkout, ".git")));
  assert.ok(policy.filesystem.denyWrite.some((entry) => /\.git\/worktrees\/[^/]+\/gitdir$/.test(entry)));
  assert.ok(policy.filesystem.denyWrite.includes("/home/someone/.claude/settings.json"));
  assert.ok(policy.filesystem.denyWrite.includes("/home/someone/.codex/config.toml"));
  assert.ok(policy.filesystem.denyRead.includes("/home/someone/.bento"));
  assert.ok(policy.filesystem.denyRead.includes("/var/run/docker.sock"));
  assert.ok(policy.filesystem.denyRead.includes("/home/someone/.ssh"));
  assert.ok(policy.filesystem.denyRead.includes(dataDir));
  assert.ok(policy.filesystem.allowRead?.includes(workspace));
  assert.equal(policy.network.allowedDomains, undefined);
});

test("a host list confines the network, and no list leaves it open", async () => {
  const { workspace } = await worktree();
  const driver = new SandboxedProcessDriver({ dataDir: "/data", runtime: fakeRuntime({}), allowedDomains: ["api.anthropic.com"] });
  assert.deepEqual((await driver.policyFor(workspace, workspace, {})).network.allowedDomains, ["api.anthropic.com"]);
});

test("the command runs through the sandbox with every argument quoted", async () => {
  const { workspace } = await worktree();
  const seen: { command?: string } = {};
  const driver = new SandboxedProcessDriver({ dataDir: "/data", runtime: fakeRuntime(seen) });
  const handle = await driver.provision({ projectId: "p", workspaceKey: "card", hostWorkspacePath: workspace });
  let out = "";
  for await (const chunk of driver.exec(handle, ["printf", "%s", "it's $HOME; echo two"])) if (chunk.kind === "stdout") out += chunk.data;
  assert.equal(out, "it's $HOME; echo two");
  assert.equal(seen.command, `exec 'printf' '%s' 'it'\\''s $HOME; echo two'`);
});

test("a sandbox that cannot start says what is missing", async () => {
  const driver = new SandboxedProcessDriver({ dataDir: "/data", runtime: fakeRuntime({}, ["bubblewrap (bwrap) not installed"]) });
  await assert.rejects(driver.prepare(), /bubblewrap \(bwrap\) not installed/);
});

test("commits are not signed, because the signing keys are unreadable, and config the run brought stays", async () => {
  const { workspace } = await worktree();
  const driver = new SandboxedProcessDriver({ dataDir: "/data", runtime: fakeRuntime({}) });
  const handle = await driver.provision({ projectId: "p", workspaceKey: "card", hostWorkspacePath: workspace });
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "kept" };
  let out = "";
  for await (const chunk of driver.exec(handle, ["sh", "-c", "git config user.name; git config commit.gpgsign"], { env })) if (chunk.kind === "stdout") out += chunk.data;
  assert.equal(out, "kept\nfalse\n");
});

test("a .git file an agent rewrote names no folder to write", async () => {
  const { repo, dataDir, workspace, checkout } = await worktree();
  const driver = new SandboxedProcessDriver({ dataDir, runtime: fakeRuntime({}), home: "/home/someone" });

  await writeFile(path.join(checkout, ".git"), `gitdir: ${path.dirname(repo)}\n`);
  assert.deepEqual(await commonGitDirs([workspace]), []);

  // A look-alike the agent built where it may write, pointing its common folder elsewhere.
  const fake = path.join(workspace, "fake", "worktrees", "x");
  await mkdir(fake, { recursive: true });
  await writeFile(path.join(fake, "gitdir"), `${path.join(checkout, ".git")}\n`);
  await writeFile(path.join(fake, "commondir"), `${path.dirname(repo)}\n`);
  await writeFile(path.join(checkout, ".git"), `gitdir: ${fake}\n`);
  assert.deepEqual(await commonGitDirs([workspace]), []);
  const policy = await driver.policyFor(workspace, checkout, {});
  assert.ok(!policy.filesystem.allowWrite.includes(path.dirname(repo)));
  assert.ok(!policy.filesystem.allowWrite.includes(path.join(workspace, "fake")));
});

test("a settings file the list does not name is read only once it exists, and sessions stay writable", async () => {
  const { dataDir, workspace } = await worktree();
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "bento-home-")));
  await mkdir(path.join(home, ".claude", "projects"), { recursive: true });
  await writeFile(path.join(home, ".claude", "new-setting.json"), "{}");
  const driver = new SandboxedProcessDriver({ dataDir, runtime: fakeRuntime({}), home });
  const { denyWrite } = (await driver.policyFor(workspace, workspace, { CODEX_HOME: "~/codex" })).filesystem;
  assert.ok(denyWrite.includes(path.join(home, ".claude", "new-setting.json")));
  assert.ok(!denyWrite.includes(path.join(home, ".claude", "projects")));
  assert.ok(denyWrite.includes(path.join(home, "codex", "config.toml")));
});

test("on macOS a command reaches its own sockets and none outside", { skip: process.platform !== "darwin" }, async () => {
  const { repo, dataDir, workspace } = await worktree();
  const driver = new SandboxedProcessDriver({ dataDir });
  const handle = await driver.provision({ projectId: "p", workspaceKey: "card", hostWorkspacePath: workspace });
  const outside = path.join(path.dirname(repo), "s");
  const server = net.createServer((socket) => socket.end()).listen(outside);
  await new Promise((resolve) => server.once("listening", resolve));
  const script = `const net = require("node:net");
    const reach = (at) => new Promise((done) => net.connect(at).on("connect", () => done("open")).on("error", (e) => done(e.code)));
    const own = process.env.TMPDIR + "/bento-test-" + process.pid;
    const server = net.createServer().listen(own, async () => {
      console.log(await reach(process.argv[1]), await reach(own));
      process.exit();
    });`;
  let out = "";
  try {
    for await (const chunk of driver.exec(handle, [process.execPath, "-e", script, outside])) if (chunk.kind !== "exit") out += chunk.data;
  } finally {
    server.close();
    // The runtime's proxy would keep this process alive.
    await (await import("@anthropic-ai/sandbox-runtime")).SandboxManager.reset();
    await rm(path.dirname(repo), { recursive: true, force: true });
  }
  assert.equal(out, "EPERM open\n");
});

test("on macOS Claude Code may write the login keychain, and nothing else may", { skip: process.platform !== "darwin" }, async () => {
  const { repo, dataDir, workspace } = await worktree();
  // The temporary folder is writable to every run, so this home is not in it.
  const home = await realpath(await mkdtemp(path.join(process.cwd(), ".keychain (test) ")));
  const keychains = path.join(home, "Library", "Keychains");
  await mkdir(keychains, { recursive: true });
  const script = `#!/bin/sh
    for name in login.keychain-db login.keychain-db.sb-1a-2b other.keychain-db login.keychain-db.sb-x/y; do
      if echo x 2>/dev/null > "${keychains}/$name"; then echo wrote; else echo refused; fi
    done 2>/dev/null`;
  for (const name of ["claude", "codex"]) await writeFile(path.join(home, name), script, { mode: 0o755 });
  const driver = new SandboxedProcessDriver({ dataDir, home });
  const handle = await driver.provision({ projectId: "p", workspaceKey: "card", hostWorkspacePath: workspace });
  const said = async (name: string) => {
    let out = "";
    const env = { PATH: `${home}:${process.env.PATH}` };
    for await (const chunk of driver.exec(handle, [name], { env })) if (chunk.kind === "stdout") out += chunk.data;
    return out.trim().split("\n");
  };
  try {
    assert.deepEqual(await said("codex"), ["refused", "refused", "refused", "refused"]);
    assert.deepEqual(await said("claude"), ["wrote", "wrote", "refused", "refused"]);
  } finally {
    await (await import("@anthropic-ai/sandbox-runtime")).SandboxManager.reset();
    await rm(home, { recursive: true, force: true });
    await rm(path.dirname(repo), { recursive: true, force: true });
  }
});

test("a repository planted in a checkout runs nothing when Bento reads or moves the checkout", async () => {
  const { repo, dataDir, checkout } = await worktree();
  const ran = path.join(path.dirname(checkout), "ran");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" });
  assert.equal(await uncommittedChanges(checkout), "");
  git(checkout, "init", "-q", "sub");
  const sub = path.join(checkout, "sub");
  git(sub, "commit", "-q", "--allow-empty", "-m", "s");
  await writeFile(path.join(checkout, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./x\n\tignore = none\n');
  git(checkout, "add", ".gitmodules", "sub");
  git(checkout, "commit", "-q", "-m", "x");
  git(sub, "config", "core.fsmonitor", `touch '${ran}'; false`);
  assert.match(await uncommittedChanges(checkout), /sub/);
  const manager = new WorktreeManager(dataDir);
  const specs = [{ name: "repo", localPath: repo }];
  await manager.ensureAll(specs, "card", "card-2", { branchChanged: true });
  await manager.ensureAll(specs, "card", "card", { branchChanged: true });
  // Whether a bare `git status` runs the plant depends on the git version, so only the guarded read is asserted.
  await assert.rejects(realpath(ran));
});

test("opencode's moved settings folder is not writable", async () => {
  const { dataDir, workspace } = await worktree();
  const driver = new SandboxedProcessDriver({ dataDir, runtime: fakeRuntime({}), home: "/home/someone" });
  const policy = await driver.policyFor(workspace, workspace, { OPENCODE_CONFIG_DIR: "/home/someone/oc" });
  assert.ok(!policy.filesystem.allowWrite.includes("/home/someone/oc"));
});
