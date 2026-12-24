import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shellQuote } from "./shell.js";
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
  assert.deepEqual((await driver.policyFor(workspace, workspace, {})).network, { allowedDomains: ["api.anthropic.com"], deniedDomains: [] });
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
