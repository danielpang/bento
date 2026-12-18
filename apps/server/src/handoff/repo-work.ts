import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** No prompt, no pager, no hooks a checkout might carry. */
function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes", ...extra };
}

async function git(cwd: string, args: string[], options: { env?: Record<string, string>; timeout?: number } = {}): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
    env: gitEnv(options.env),
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout ?? 10 * 60_000,
  });
  return stdout;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  return git(cwd, args).then(
    () => true,
    () => false,
  );
}

export function handoffRef(handoffId: string): string {
  return `refs/bento/handoff/${handoffId}`;
}

/** One card's work in a workstream's move. Never beside a card move's ref: git cannot hold a ref and a folder of one name. */
export function workstreamRef(handoffId: string, featureId: string): string {
  return `refs/bento/workstream/${handoffId}/${featureId}`;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "Bento",
  GIT_AUTHOR_EMAIL: "bento@localhost",
  GIT_COMMITTER_NAME: "Bento",
  GIT_COMMITTER_EMAIL: "bento@localhost",
};

export const HANDOFF_WORK_MESSAGE = "Uncommitted work carried to another machine by Bento";

export interface WorkSnapshot {
  head: string;
  /** A commit on head whose tree is the worktree as it is, untracked files included. */
  work: string;
  dirtyFiles: number;
}

/**
 * Records the worktree's uncommitted and untracked files (not ignored ones)
 * as a commit under a temporary ref. A throwaway index keeps the person's
 * branch, index and files exactly as they were, whatever fails.
 */
export async function snapshotWork(worktree: string, handoffId: string): Promise<WorkSnapshot> {
  return snapshotWorkAt(worktree, handoffRef(handoffId));
}

export async function snapshotWorkAt(worktree: string, ref: string): Promise<WorkSnapshot> {
  const head = (await git(worktree, ["rev-parse", "HEAD"])).trim();
  const index = path.join(tmpdir(), `bento-handoff-index-${randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    await git(worktree, ["read-tree", "HEAD"], { env });
    await git(worktree, ["add", "-A", "--", "."], { env });
    const tree = (await git(worktree, ["write-tree"], { env })).trim();
    const work = (await git(worktree, ["commit-tree", tree, "-p", head, "-m", HANDOFF_WORK_MESSAGE], { env: IDENTITY })).trim();
    await git(worktree, ["update-ref", ref, work]);
    const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const dirtyFiles = status.split("\0").filter((entry) => /^.. /.test(entry)).length;
    return { head, work, dirtyFiles };
  } finally {
    await rm(index, { force: true });
  }
}

/**
 * Moves what git ignores in `worktree` (a .env, node_modules) into `keep`,
 * so a worktree about to be made again does not take them with it. Returns
 * the paths moved, relative to the worktree.
 */
export async function setAsideIgnored(worktree: string, keep: string): Promise<string[]> {
  const listed = await git(worktree, ["status", "--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal"]).catch(() => "");
  const moved: string[] = [];
  for (const entry of listed.split("\0")) {
    if (!entry.startsWith("!! ")) continue;
    const relative = path.normalize(entry.slice(3).replace(/\/$/, ""));
    if (!relative || path.isAbsolute(relative) || relative.startsWith("..")) continue;
    const to = path.join(keep, relative);
    try {
      await mkdir(path.dirname(to), { recursive: true });
      await rename(path.join(worktree, relative), to);
      moved.push(relative);
    } catch {
      // Left where it was; the worktree's removal decides.
    }
  }
  return moved;
}

/** Puts back what setAsideIgnored moved, never over a file the new worktree has. */
export async function putBackIgnored(worktree: string, keep: string, moved: string[]): Promise<void> {
  for (const relative of moved) {
    const to = path.join(worktree, relative);
    if (await stat(to).then(() => true, () => false)) continue;
    await mkdir(path.dirname(to), { recursive: true }).catch(() => {});
    await rename(path.join(keep, relative), to).catch(() => {});
  }
  await rm(keep, { recursive: true, force: true });
}

export async function dropHandoffRef(repo: string, handoffId: string): Promise<void> {
  await dropRef(repo, handoffRef(handoffId));
}

export async function dropRef(repo: string, ref: string): Promise<void> {
  await git(repo, ["update-ref", "-d", ref]).catch(() => {});
}

/** Where the branch left the base branch, or null when the base is not here. */
export async function branchBase(worktree: string, defaultBranch: string): Promise<string | null> {
  for (const ref of [`refs/remotes/origin/${defaultBranch}`, `refs/heads/${defaultBranch}`]) {
    if (!(await gitOk(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))) continue;
    const base = await git(worktree, ["merge-base", "HEAD", ref]).then((out) => out.trim(), () => "");
    if (base) return base;
  }
  return null;
}

/** About what the bundle will weigh, from git's own count of the objects. */
export async function bundleEstimate(worktree: string, base: string | null): Promise<number> {
  const args = ["rev-list", "--objects", "--disk-usage", "HEAD", ...(base ? [`^${base}`] : [])];
  return git(worktree, args).then((out) => Number(out.trim()) || 0, () => 0);
}

/**
 * The branch and the work commit, from `base` (excluded) or, with no base,
 * the whole history. A branch still at its base is left out by git; the
 * work commit names it as its parent.
 */
export async function createBundle(worktree: string, file: string, branch: string, handoffId: string, base: string | null): Promise<void> {
  await git(worktree, ["bundle", "create", "-q", file, `refs/heads/${branch}`, handoffRef(handoffId), ...(base ? [`^${base}`] : [])]);
}

/** Several branches and work refs in one bundle, from the given bases (excluded) or the whole history. */
export async function createBundleOf(repo: string, file: string, refs: string[], bases: string[]): Promise<void> {
  await git(repo, ["bundle", "create", "-q", file, ...refs, ...bases.map((b) => `^${b}`)]);
}

export async function hasCommit(repo: string, sha: string): Promise<boolean> {
  return gitOk(repo, ["cat-file", "-e", `${sha}^{commit}`]);
}

/** Fetches what the remote has, so a base commit pushed there is found. Best effort. */
export async function refreshFromRemote(repo: string): Promise<void> {
  const remotes = await git(repo, ["remote"]).catch(() => "");
  if (!remotes.split("\n").includes("origin")) return;
  await git(repo, ["fetch", "--no-tags", "--quiet", "origin"], { timeout: 60_000 }).catch(() => {});
}

export async function branchHead(repo: string, branch: string): Promise<string | null> {
  return git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).then((out) => out.trim() || null, () => null);
}

export async function isAncestor(repo: string, older: string, newer: string): Promise<boolean> {
  return gitOk(repo, ["merge-base", "--is-ancestor", older, newer]);
}

/**
 * The bundle's heads, which must be the card's branch and this move's work
 * ref and nothing else, with the work ref at the commit the manifest names.
 */
export async function verifyBundle(repo: string, file: string, expected: { branch: string; handoffId: string; head: string; work: string }): Promise<void> {
  await verifyBundleRefs(repo, file, [{ branch: expected.branch, head: expected.head, workRef: handoffRef(expected.handoffId), work: expected.work }]);
}

/**
 * The bundle's heads are exactly these branches and work refs: every work ref
 * at its commit, a branch at its head or absent (still at its base).
 */
export async function verifyBundleRefs(repo: string, file: string, expected: { branch: string; head: string; workRef: string; work: string }[]): Promise<void> {
  const listed = await git(repo, ["bundle", "list-heads", file]).catch(() => {
    throw new Error("The repository bundle is not readable.");
  });
  const heads = new Map<string, string>();
  for (const line of listed.split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(" ");
    if (!sha || !ref) throw new Error("The repository bundle lists a head this machine does not accept.");
    heads.set(ref, sha);
  }
  const allowed = new Set(expected.flatMap((e) => [`refs/heads/${e.branch}`, e.workRef]));
  for (const ref of heads.keys()) {
    if (!allowed.has(ref)) throw new Error(`The repository bundle carries ${ref}, which this move does not.`);
  }
  for (const e of expected) {
    if (heads.get(e.workRef) !== e.work) throw new Error("The repository bundle's work does not match its manifest.");
    const branchSha = heads.get(`refs/heads/${e.branch}`);
    if (branchSha && branchSha !== e.head) throw new Error("The repository bundle's branch does not match its manifest.");
  }
  await git(repo, ["bundle", "verify", "-q", file]).catch((err: unknown) => {
    throw new Error(`This machine lacks the commit the bundle starts from: ${String((err as { stderr?: string }).stderr ?? err).trim().split("\n").pop()}`);
  });
}

/** Takes the work commit in under the move's ref, and checks its parent is the head. */
export async function fetchBundle(repo: string, file: string, handoffId: string, head: string, work: string): Promise<void> {
  await fetchBundleRefs(repo, file, [{ workRef: handoffRef(handoffId), head, work }]);
}

export async function fetchBundleRefs(repo: string, file: string, refs: { workRef: string; head: string; work: string }[]): Promise<void> {
  if (refs.length === 0) return;
  await git(repo, ["fetch", "--no-tags", "--quiet", file, ...refs.map((r) => `+${r.workRef}:${r.workRef}`)]);
  for (const r of refs) {
    const parent = (await git(repo, ["rev-parse", `${r.work}^`])).trim();
    if (parent !== r.head) throw new Error("The carried work is not on the branch's head.");
  }
}

export async function setBranch(repo: string, branch: string, head: string, previous: string | null): Promise<void> {
  await git(repo, ["update-ref", `refs/heads/${branch}`, head, ...(previous ? [previous] : ["0000000000000000000000000000000000000000"])]);
}

export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ["update-ref", "-d", `refs/heads/${branch}`]).catch(() => {});
}

/**
 * Puts the work commit's files in the worktree and leaves them uncommitted:
 * tracked changes modified, new files untracked, deletions deleted. The
 * branch stays at head.
 */
export async function restoreWork(worktree: string, work: string): Promise<void> {
  await git(worktree, ["read-tree", "-u", "--reset", work]);
  await git(worktree, ["reset", "-q"]);
}
