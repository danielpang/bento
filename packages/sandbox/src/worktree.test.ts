import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WorktreeManager } from "./worktree.js";

const run = promisify(execFile);

/**
 * A temporary directory git and node spell the same way. /var/folders and
 * /var/tmp are symlinks on macOS and git stores the resolved path, so an
 * unresolved fixture would compare /var against /private/var.
 */
async function scratchDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

async function fixtureRepo(base = "main"): Promise<string> {
  const dir = await scratchDir("bento-worktree-repo-");
  await run("git", ["-C", dir, "init", "-qb", base]);
  await writeFile(path.join(dir, "README.md"), "fixture\n");
  await run("git", ["-C", dir, "add", "-A"]);
  await run("git", ["-C", dir, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "init"]);
  return dir;
}

/**
 * A change of data directory (between `bento` and the container stack) leaves
 * the branch checked out in the old one, and git allows a branch in one
 * worktree only.
 */
test("a clean worktree from an old data directory is reclaimed", async () => {
  const repo = await fixtureRepo();
  const branch = "feature/reclaim-me";

  const oldDataDir = await mkdtemp(path.join(tmpdir(), "bento-old-data-"));
  const before = new WorktreeManager(oldDataDir);
  await before.ensureAll([{ name: "app", localPath: repo }], "feat-1", branch);

  const newDataDir = await mkdtemp(path.join(tmpdir(), "bento-new-data-"));
  const after = new WorktreeManager(newDataDir);
  const prepared = await after.ensureAll([{ name: "app", localPath: repo }], "feat-1", branch);

  assert.equal(prepared[0]!.worktreePath, path.join(newDataDir, "worktrees", "feat-1", "app"));
  const { stdout } = await run("git", ["-C", repo, "worktree", "list", "--porcelain"]);
  const homes = stdout.split("\n").filter((l) => l.includes(`refs/heads/${branch}`));
  assert.equal(homes.length, 1, "the branch lives in exactly one worktree again");
});

test("a dirty leftover worktree is refused by name, not deleted", async () => {
  const repo = await fixtureRepo();
  const branch = "feature/dirty-hands";

  const oldDataDir = await mkdtemp(path.join(tmpdir(), "bento-old-data-"));
  const before = new WorktreeManager(oldDataDir);
  const [old] = await before.ensureAll([{ name: "app", localPath: repo }], "feat-2", branch);
  await writeFile(path.join(old!.worktreePath, "WIP.md"), "uncommitted\n");

  const after = new WorktreeManager(await mkdtemp(path.join(tmpdir(), "bento-new-data-")));
  await assert.rejects(
    after.ensureAll([{ name: "app", localPath: repo }], "feat-2", branch),
    /uncommitted changes/,
    "work in the old worktree must not be silently discarded",
  );
});

/**
 * BENTO_DATA_DIR defaults under /var/tmp, which macOS sweeps. The directory
 * goes and git's record of it stays.
 */
test("a worktree whose directory was swept away is recreated", async () => {
  const repo = await fixtureRepo();
  const branch = "feature/swept-away";

  const dataDir = await scratchDir("bento-swept-data-");
  const manager = new WorktreeManager(dataDir);
  const [first] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-3", branch);
  await rm(first!.worktreePath, { recursive: true, force: true });

  const [again] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-3", branch);
  assert.equal(again!.worktreePath, first!.worktreePath);
  const { stdout } = await run("git", ["-C", again!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(stdout.trim(), branch, "the card is back on its own branch");
});

test("a worktree whose Git registration vanished is rebuilt without deleting its files", async () => {
  const repo = await fixtureRepo();
  const manager = new WorktreeManager(await scratchDir("bento-orphan-data-"));
  const [first] = await manager.ensureAll([{ name: "app", localPath: repo }], "swarm-orphan", "swarm/demo");
  await writeFile(path.join(first!.worktreePath, "unfinished.txt"), "agent work\n");
  const metadata = (await run("git", ["-C", first!.worktreePath, "rev-parse", "--git-dir"])).stdout.trim();
  await rm(metadata, { recursive: true, force: true });

  const [again] = await manager.ensureAll([{ name: "app", localPath: repo }], "swarm-orphan", "swarm/demo");
  assert.equal((await run("git", ["-C", again!.worktreePath, "branch", "--show-current"])).stdout.trim(), "swarm/demo");
  const entries = await readdir(manager.workspacePath("swarm-orphan"));
  const backup = entries.find((name) => name.startsWith("app.orphan-"));
  assert.ok(backup, "the old checkout was preserved beside its replacement");
  assert.equal(await readFile(path.join(manager.workspacePath("swarm-orphan"), backup, "unfinished.txt"), "utf8"), "agent work\n");
});

/**
 * A merged pull request, or a local tidy up, can delete the branch of a card
 * still on the board.
 */
test("a card whose branch is gone starts a new one", async () => {
  const repo = await fixtureRepo();
  const branch = "feature/merged-and-deleted";

  const dataDir = await scratchDir("bento-merged-data-");
  const manager = new WorktreeManager(dataDir);
  const [first] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-4", branch);
  await rm(first!.worktreePath, { recursive: true, force: true });
  await run("git", ["-C", repo, "worktree", "unlock", first!.worktreePath]);
  await run("git", ["-C", repo, "worktree", "prune", "--expire=now"]);
  await run("git", ["-C", repo, "branch", "-D", branch]);

  const [again] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-4", branch);
  const { stdout } = await run("git", ["-C", again!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(stdout.trim(), branch, "a new branch of the same name carries the follow-up work");
});

/**
 * The workspace already exists from the run that opened the merged pull
 * request. The new branch must start where the merge landed, and the checkout
 * must move to it.
 */
test("a card's new branch starts from the base branch and the worktree follows", async () => {
  const repo = await fixtureRepo();
  const origin = await scratchDir("bento-origin-");
  await run("git", ["-C", origin, "init", "-q", "--bare", "-b", "main"]);
  await run("git", ["-C", repo, "remote", "add", "origin", origin]);
  await run("git", ["-C", repo, "push", "-q", "origin", "main"]);

  const dataDir = await scratchDir("bento-rotate-data-");
  const manager = new WorktreeManager(dataDir);
  const [worked] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-5", "feature/landed");
  await writeFile(path.join(worked!.worktreePath, "card.md"), "the card's work\n");
  await run("git", ["-C", worked!.worktreePath, "add", "-A"]);
  await run("git", [
    "-C",
    worked!.worktreePath,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "card work",
  ]);

  const clone = await scratchDir("bento-merger-");
  await run("git", ["-C", clone, "clone", "-q", origin, "."]);
  await writeFile(path.join(clone, "merged.md"), "landed\n");
  await run("git", ["-C", clone, "add", "-A"]);
  await run("git", ["-C", clone, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "merge"]);
  await run("git", ["-C", clone, "push", "-q", "origin", "main"]);
  await run("git", ["-C", repo, "fetch", "-q", "origin", "main"]);
  const { stdout: landed } = await run("git", ["-C", repo, "rev-parse", "origin/main"]);

  const [next] = await manager.ensureAll(
    [{ name: "app", localPath: repo, startFromBranch: "main" }],
    "feat-5",
    "feature/landed-2",
    { branchChanged: true },
  );

  assert.equal(next!.worktreePath, worked!.worktreePath, "the workspace is reused, not rebuilt");
  const { stdout: head } = await run("git", ["-C", next!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(head.trim(), "feature/landed-2");
  const { stdout: at } = await run("git", ["-C", next!.worktreePath, "rev-parse", "HEAD"]);
  assert.equal(at.trim(), landed.trim(), "the new branch starts at the merge, not at the branch that merged");
});

test("a follow-up branch with nothing on it catches up with the base, and one with a commit does not move", async () => {
  const repo = await fixtureRepo();
  const manager = new WorktreeManager(await scratchDir("bento-follow-up-data-"));
  await manager.ensureAll([{ name: "app", localPath: repo }], "feat-8", "feature/x");
  const follow = async () => {
    const [prepared] = await manager.ensureAll(
      [{ name: "app", localPath: repo, startFromBranch: "main" }],
      "feat-8",
      "feature/x-2",
      { branchChanged: true },
    );
    return (await run("git", ["-C", prepared!.worktreePath, "rev-parse", "HEAD"])).stdout.trim();
  };
  const commit = (cwd: string) =>
    run("git", ["-C", cwd, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "more"]);

  await follow();
  await commit(repo);
  assert.equal(await follow(), (await run("git", ["-C", repo, "rev-parse", "main"])).stdout.trim());

  await commit(manager.worktreePath("feat-8", "app"));
  const own = (await run("git", ["-C", repo, "rev-parse", "feature/x-2"])).stdout.trim();
  await commit(repo);
  assert.equal(await follow(), own);
});

test("a new card starts from main and does not inherit the host feature branch", async () => {
  const repo = await fixtureRepo();
  await run("git", ["-C", repo, "checkout", "-qb", "stacked"]);
  await writeFile(path.join(repo, "stacked.md"), "unmerged work\n");
  await run("git", ["-C", repo, "add", "-A"]);
  await run("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "stacked",
  ]);
  const { stdout: tip } = await run("git", ["-C", repo, "rev-parse", "main"]);

  const manager = new WorktreeManager(await scratchDir("bento-stacked-data-"));
  const [prepared] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-6", "feature/on-top");

  const { stdout: at } = await run("git", ["-C", prepared!.worktreePath, "rev-parse", "HEAD"]);
  assert.equal(at.trim(), tip.trim());
});

/**
 * A repository the card never landed anything in still holds commits, so its
 * new branch starts where the old one stood, not at the base branch.
 */
test("a repository with nothing merged carries its commits onto the new branch", async () => {
  const repo = await fixtureRepo();
  const manager = new WorktreeManager(await scratchDir("bento-unmerged-data-"));
  const [worked] = await manager.ensureAll([{ name: "app", localPath: repo }], "feat-7", "feature/two-repos");
  await writeFile(path.join(worked!.worktreePath, "unpublished.md"), "never opened a pull request\n");
  await run("git", ["-C", worked!.worktreePath, "add", "-A"]);
  await run("git", [
    "-C",
    worked!.worktreePath,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "work nobody published",
  ]);
  const { stdout: before } = await run("git", ["-C", worked!.worktreePath, "rev-parse", "HEAD"]);

  // Told to move, but not where to start.
  const [next] = await manager.ensureAll(
    [{ name: "app", localPath: repo }],
    "feat-7",
    "feature/two-repos-2",
    { branchChanged: true },
  );

  const { stdout: head } = await run("git", ["-C", next!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(head.trim(), "feature/two-repos-2");
  const { stdout: at } = await run("git", ["-C", next!.worktreePath, "rev-parse", "HEAD"]);
  assert.equal(at.trim(), before.trim(), "the unpublished commit came with the card");
});

/**
 * Agents check out branches of their own. Moving such a worktree would fail
 * the run over an uncommitted file or abandon an unpublished commit.
 */
test("an ordinary run leaves a worktree on whatever branch it found", async () => {
  const repo = await fixtureRepo();
  const manager = new WorktreeManager(await scratchDir("bento-drifted-data-"));
  const [worked] = await manager.ensureAll(
    [{ name: "app", localPath: repo }],
    "feat-8",
    "feature/agent-wandered",
  );
  await run("git", ["-C", worked!.worktreePath, "checkout", "-qb", "agent/side-quest"]);
  await writeFile(path.join(worked!.worktreePath, "scratch.txt"), "uncommitted\n");

  const [again] = await manager.ensureAll(
    [{ name: "app", localPath: repo }],
    "feat-8",
    "feature/agent-wandered",
  );

  const { stdout } = await run("git", ["-C", again!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(stdout.trim(), "agent/side-quest", "the run works where the agent was, as it always has");
});

test("a new card fetches its configured base while existing worktrees keep their commits and edits", async () => {
  const repo = await fixtureRepo();
  const remote = await scratchDir("bento-base-remote-");
  await run("git", ["clone", "--bare", repo, remote]);
  await run("git", ["-C", repo, "remote", "add", "origin", remote]);
  const upstream = await scratchDir("bento-base-upstream-");
  await run("git", ["clone", remote, upstream]);
  await run("git", ["-C", upstream, "checkout", "-b", "develop"]);
  await writeFile(path.join(upstream, "base.md"), "fresh upstream change");
  await run("git", ["-C", upstream, "add", "-A"]);
  await run("git", [
    "-C",
    upstream,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "base update",
  ]);
  await run("git", ["-C", upstream, "push", "origin", "develop"]);
  const { stdout: base } = await run("git", ["-C", upstream, "rev-parse", "HEAD"]);
  await run("git", ["-C", repo, "checkout", "-b", "unrelated"]);
  await writeFile(path.join(repo, "host-only.md"), "uncommitted host work");
  const manager = new WorktreeManager(await scratchDir("bento-base-data-"));
  const specs = [{ name: "app", localPath: repo, defaultBranch: "develop" }];
  const [work] = await manager.ensureAll(specs, "fresh", "feature/fresh");
  const { stdout: head } = await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"]);
  assert.equal(head.trim(), base.trim());
  assert.equal((await run("git", ["-C", work!.worktreePath, "status", "--porcelain"])).stdout, "");
  await writeFile(path.join(work!.worktreePath, "agent.md"), "agent work");
  await run("git", ["-C", work!.worktreePath, "add", "agent.md"]);
  await run("git", [
    "-C",
    work!.worktreePath,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "agent update",
  ]);
  const { stdout: worked } = await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"]);
  await writeFile(path.join(work!.worktreePath, "draft.md"), "unfinished");
  await manager.ensureAll(specs, "fresh", "feature/fresh");
  assert.equal((await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"])).stdout, worked);
  assert.match((await run("git", ["-C", work!.worktreePath, "status", "--porcelain"])).stdout, /draft.md/);
  await assert.rejects(
    manager.ensureAll([{ ...specs[0]!, defaultBranch: "missing" }], "bad", "feature/bad"),
    /Could not refresh origin\/missing/,
  );
});

/** A checkout whose base branch and origin's copy of it are both one commit behind its remote. */
async function behindItsRemote(base = "main"): Promise<{ repo: string; remote: string; latest: string }> {
  const repo = await fixtureRepo(base);
  const remote = await scratchDir("bento-behind-remote-");
  await run("git", ["clone", "-q", "--bare", repo, remote]);
  await run("git", ["-C", repo, "remote", "add", "origin", remote]);
  await run("git", ["-C", repo, "fetch", "-q", "origin"]);
  const upstream = await scratchDir("bento-behind-upstream-");
  await run("git", ["clone", "-q", remote, upstream]);
  await writeFile(path.join(upstream, "merged.md"), "merged on GitHub\n");
  await run("git", ["-C", upstream, "add", "-A"]);
  await run("git", ["-C", upstream, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "merged"]);
  await run("git", ["-C", upstream, "push", "-q", "origin", base]);
  const { stdout } = await run("git", ["-C", upstream, "rev-parse", "HEAD"]);
  return { repo, remote, latest: stdout.trim() };
}

test("a new branch starts from the remote's latest base even when the checkout has its own copy", async () => {
  const { repo, latest } = await behindItsRemote();
  const { stdout: localMain } = await run("git", ["-C", repo, "rev-parse", "main"]);
  const manager = new WorktreeManager(await scratchDir("bento-behind-data-"));
  const specs = [{ name: "app", localPath: repo, defaultBranch: "main" }];
  const started = await Promise.all(
    ["one", "two", "three"].map((key) => manager.ensureAll(specs, key, `feature/${key}`)),
  );
  for (const [work] of started) {
    assert.equal((await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"])).stdout.trim(), latest);
    assert.equal(work!.staleBase, undefined);
  }
  assert.equal((await run("git", ["-C", repo, "rev-parse", "main"])).stdout, localMain, "the person's own main is not moved");
});

test("a repository whose default branch is master starts from the remote's latest master", async () => {
  const { repo, latest } = await behindItsRemote("master");
  const manager = new WorktreeManager(await scratchDir("bento-master-data-"));
  const [work] = await manager.ensureAll([{ name: "app", localPath: repo, defaultBranch: "master" }], "master", "feature/master");
  assert.equal((await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"])).stdout.trim(), latest);
  assert.equal((await run("git", ["-C", repo, "rev-parse", "origin/master"])).stdout.trim(), latest);
});

test("a remote that cannot be reached leaves a new branch on the local copy, and says so", async () => {
  const { repo, remote } = await behindItsRemote();
  await rm(remote, { recursive: true, force: true });
  const { stdout: localMain } = await run("git", ["-C", repo, "rev-parse", "main"]);
  const manager = new WorktreeManager(await scratchDir("bento-offline-data-"));
  const [work] = await manager.ensureAll([{ name: "app", localPath: repo, defaultBranch: "main" }], "offline", "feature/offline");
  assert.equal((await run("git", ["-C", work!.worktreePath, "rev-parse", "HEAD"])).stdout, localMain);
  assert.equal(work!.staleBase, true);
});

test("a missing local base fails instead of silently inheriting HEAD", async () => {
  const repo = await fixtureRepo();
  const manager = new WorktreeManager(await scratchDir("bento-missing-base-"));
  await assert.rejects(
    manager.ensureAll(
      [{ name: "app", localPath: repo, defaultBranch: "missing" }],
      "missing",
      "feature/missing",
    ),
    /Base branch missing was not found/,
  );
});

/**
 * The worktrees are deregistered so a later add is not blocked, and the
 * workspace directory is removed. The branch stays in the origin repository.
 */
test("removeWorkspace deregisters the worktrees and deletes the workspace", async () => {
  const repo = await fixtureRepo();
  const dataDir = await scratchDir("bento-remove-ws-");
  const manager = new WorktreeManager(dataDir);
  const featureId = "feat-remove";
  const [prepared] = await manager.ensureAll(
    [{ name: "app", localPath: repo }],
    featureId,
    "feature/cleanup",
  );
  const listing = (await run("git", ["-C", repo, "worktree", "list", "--porcelain"])).stdout;
  assert.match(listing, /locked Bento workspace/, "an active worktree must survive pruning from another filesystem view");
  await writeFile(path.join(prepared!.worktreePath, "WIP.md"), "uncommitted\n");
  await mkdir(path.join(manager.workspacePath(featureId), "node_modules"), { recursive: true });

  await manager.removeWorkspace([{ name: "app", localPath: repo }], featureId);

  await assert.rejects(() => stat(manager.workspacePath(featureId)), { code: "ENOENT" });
  const { stdout } = await run("git", ["-C", repo, "worktree", "list", "--porcelain"]);
  assert.equal(stdout.includes(prepared!.worktreePath), false, "the origin no longer lists the worktree");
  const { stdout: branch } = await run("git", ["-C", repo, "branch", "--list", "feature/cleanup"]);
  assert.match(branch, /feature\/cleanup/, "the committed branch survives in the origin");

  await manager.removeWorkspace([{ name: "app", localPath: repo }], featureId);
});

test("a worktree reaped and then ensured again comes back with its commits", async () => {
  const repo = await fixtureRepo();
  const dataDir = await scratchDir("bento-reopen-ws-");
  const manager = new WorktreeManager(dataDir);
  const featureId = "feat-reopen";
  const branch = "feature/keep-me";
  const [worked] = await manager.ensureAll([{ name: "app", localPath: repo }], featureId, branch);
  await writeFile(path.join(worked!.worktreePath, "kept.md"), "committed work\n");
  await run("git", ["-C", worked!.worktreePath, "add", "-A"]);
  await run("git", [
    "-C",
    worked!.worktreePath,
    "-c",
    "user.email=t@t.test",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "keep this",
  ]);
  const { stdout: sha } = await run("git", ["-C", worked!.worktreePath, "rev-parse", "HEAD"]);

  await manager.removeWorkspace([{ name: "app", localPath: repo }], featureId);
  const [again] = await manager.ensureAll([{ name: "app", localPath: repo }], featureId, branch);

  const { stdout: head } = await run("git", ["-C", again!.worktreePath, "rev-parse", "HEAD"]);
  assert.equal(head.trim(), sha.trim(), "the branch's commits are still there after the workspace was removed");
});

test("a branch that lives only here is not asked of the remote", async () => {
  /**
   * A swarm's branch exists only in this repository until the swarm finishes,
   * so fetching it from origin fails with "couldn't find remote ref". Only a
   * branch already here skips the refresh: a base branch the remote owns is
   * still fetched.
   */
  const repo = await fixtureRepo();
  const remote = await scratchDir("bento-worktree-remote-");
  await run("git", ["-C", remote, "init", "-q", "--bare", "-b", "main"]);
  await run("git", ["-C", repo, "remote", "add", "origin", remote]);
  await run("git", ["-C", repo, "push", "-q", "origin", "main"]);

  const data = await scratchDir("bento-worktree-data-");
  const manager = new WorktreeManager(data);

  await manager.ensureAll([{ name: "app", localPath: repo, defaultBranch: "main" }], "swarm-1", "swarm/demo");
  await writeFile(path.join(manager.worktreePath("swarm-1", "app"), "landed.txt"), "landed\n");
  await run("git", ["-C", manager.worktreePath("swarm-1", "app"), "add", "-A"]);
  await run(
    "git",
    ["-C", manager.worktreePath("swarm-1", "app"), "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "landed"],
  );

  const [prepared] = await manager.ensureAll(
    [{ name: "app", localPath: repo, defaultBranch: "main", startFromBranch: "swarm/demo" }],
    "swarm-1-aaaaaaaa",
    "swarm/demo-aaaaaaaa",
  );
  const { stdout: head } = await run("git", ["-C", prepared!.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(head.trim(), "swarm/demo-aaaaaaaa");
  const { stdout: landed } = await run("git", ["-C", prepared!.worktreePath, "show", "HEAD:landed.txt"]);
  assert.equal(landed.trim(), "landed", "it started from the branch, with what had landed on it");
});

test("sessions started at the same moment in one repository all get a worktree", async () => {
  const { repo } = await behindItsRemote();
  const data = await scratchDir("bento-at-once-data-");
  const specs = [{ name: "app", localPath: repo, defaultBranch: "main" }];
  const keys = Array.from({ length: 12 }, (_, index) => `at-once-${index}`);
  // A manager each: the server and its swarm code hold their own.
  const started = await Promise.all(keys.map((key) => new WorktreeManager(data).ensureAll(specs, key, `feature/${key}`)));
  assert.equal(started.length, keys.length);
});
