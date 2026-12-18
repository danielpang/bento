import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  branchBase,
  branchHead,
  createBundle,
  dropHandoffRef,
  fetchBundle,
  handoffRef,
  restoreWork,
  setBranch,
  snapshotWork,
  verifyBundle,
} from "./repo-work.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", ["-C", cwd, "-c", "user.email=t@t.test", "-c", "user.name=t", ...args])).stdout.trim();
const exists = (p: string) => stat(p).then(() => true, () => false);

async function source() {
  const repo = await mkdtemp(path.join(tmpdir(), "handoff-src-"));
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(path.join(repo, "README.md"), "one\n");
  await writeFile(path.join(repo, "gone.txt"), "delete me\n");
  await writeFile(path.join(repo, ".gitignore"), "ignored.log\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "base");
  const worktree = path.join(await mkdtemp(path.join(tmpdir(), "handoff-wt-")), "app");
  await git(repo, "worktree", "add", "-q", "-b", "bento/card", worktree);
  await writeFile(path.join(worktree, "feature.txt"), "committed\n");
  await git(worktree, "add", "-A");
  await git(worktree, "commit", "-qm", "work");
  await writeFile(path.join(worktree, "README.md"), "one\nchanged\n");
  await unlink(path.join(worktree, "gone.txt"));
  await writeFile(path.join(worktree, "new.txt"), "untracked\n");
  await writeFile(path.join(worktree, "ignored.log"), "never travels\n");
  await git(worktree, "add", "README.md");
  return { repo, worktree };
}

async function porcelain(worktree: string): Promise<string[]> {
  const { stdout } = await run("git", ["-C", worktree, "status", "--porcelain=v1", "--untracked-files=all"]);
  return stdout.split("\n").filter(Boolean).sort();
}

for (const full of [false, true]) {
  test(`work moves as uncommitted files, ${full ? "with the whole history" : "from the shared base"}`, async () => {
    const { repo, worktree } = await source();
    const id = "6f1d2c34-6c9e-4a3c-9b1e-0a6e5c1d2f3a";
    const indexBefore = await git(worktree, "diff", "--cached", "--name-only");
    const snap = await snapshotWork(worktree, id);
    assert.equal(snap.dirtyFiles, 3, "modified, deleted and untracked; the ignored file is not counted");
    assert.equal(await git(worktree, "rev-parse", "HEAD"), snap.head, "the branch did not move");
    assert.equal(await git(worktree, "diff", "--cached", "--name-only"), indexBefore, "the person's index is as it was");
    assert.ok(await exists(path.join(worktree, "new.txt")));

    const base = full ? null : await branchBase(worktree, "main");
    if (!full) assert.equal(base, await git(repo, "rev-parse", "main"));
    const bundle = path.join(await mkdtemp(path.join(tmpdir(), "handoff-b-")), "app.bundle");
    await createBundle(worktree, bundle, "bento/card", id, base);
    await dropHandoffRef(repo, id);
    assert.equal(await git(repo, "for-each-ref", "refs/bento"), "", "the temporary ref is gone");

    // The other machine: a clone of main when the base is shared, an empty repository otherwise.
    const dest = await mkdtemp(path.join(tmpdir(), "handoff-dst-"));
    if (full) await git(dest, "init", "-q", "-b", "main");
    else await run("git", ["clone", "-q", repo, dest]);
    await verifyBundle(dest, bundle, { branch: "bento/card", handoffId: id, head: snap.head, work: snap.work });
    await fetchBundle(dest, bundle, id, snap.head, snap.work);
    await setBranch(dest, "bento/card", snap.head, await branchHead(dest, "bento/card"));
    const wt = path.join(await mkdtemp(path.join(tmpdir(), "handoff-dwt-")), "app");
    await git(dest, "worktree", "add", "-q", wt, "bento/card");
    await restoreWork(wt, snap.work);
    await dropHandoffRef(dest, id);

    assert.equal(await git(wt, "rev-parse", "HEAD"), snap.head);
    assert.deepEqual(await porcelain(wt), [" D gone.txt", " M README.md", "?? new.txt"]);
    assert.equal(await readFile(path.join(wt, "README.md"), "utf8"), "one\nchanged\n");
    assert.equal(await readFile(path.join(wt, "feature.txt"), "utf8"), "committed\n");
    assert.ok(!(await exists(path.join(wt, "ignored.log"))), "ignored files stay behind");
  });
}

test("a bundle with a ref the move did not make is refused", async () => {
  const { repo, worktree } = await source();
  const id = "0d8a3b52-1f6e-4d7a-8c2b-5e4f3a2b1c0d";
  const snap = await snapshotWork(worktree, id);
  const bundle = path.join(await mkdtemp(path.join(tmpdir(), "handoff-b-")), "app.bundle");
  await git(worktree, "bundle", "create", "-q", bundle, "refs/heads/bento/card", handoffRef(id), "refs/heads/main");
  await assert.rejects(
    verifyBundle(repo, bundle, { branch: "bento/card", handoffId: id, head: snap.head, work: snap.work }),
    /carries refs\/heads\/main/,
  );
  await assert.rejects(
    verifyBundle(repo, bundle, { branch: "bento/card", handoffId: id, head: snap.head, work: snap.head }),
    /carries|does not match/,
  );
});

test("a branch still at its base travels through the work commit alone", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "handoff-src-"));
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(path.join(repo, "a.txt"), "a\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "base");
  const worktree = path.join(await mkdtemp(path.join(tmpdir(), "handoff-wt-")), "app");
  await git(repo, "worktree", "add", "-q", "-b", "bento/fresh", worktree);
  await writeFile(path.join(worktree, "b.txt"), "b\n");
  const id = "9a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d";
  const snap = await snapshotWork(worktree, id);
  const base = await branchBase(worktree, "main");
  assert.equal(base, snap.head);
  const bundle = path.join(await mkdtemp(path.join(tmpdir(), "handoff-b-")), "app.bundle");
  await createBundle(worktree, bundle, "bento/fresh", id, base);
  const dest = await mkdtemp(path.join(tmpdir(), "handoff-dst-"));
  await run("git", ["clone", "-q", repo, dest]);
  await verifyBundle(dest, bundle, { branch: "bento/fresh", handoffId: id, head: snap.head, work: snap.work });
  await fetchBundle(dest, bundle, id, snap.head, snap.work);
  await setBranch(dest, "bento/fresh", snap.head, null);
  const wt = path.join(await mkdtemp(path.join(tmpdir(), "handoff-dwt-")), "app");
  await git(dest, "worktree", "add", "-q", wt, "bento/fresh");
  await restoreWork(wt, snap.work);
  assert.deepEqual(await porcelain(wt), ["?? b.txt"]);
});
