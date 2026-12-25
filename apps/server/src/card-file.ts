import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AppContext } from "./context.js";
import { workBranch } from "./orchestrator/branch-rotation.js";
import { projectRepositories } from "./orchestrator/sandbox-provision.js";

const run = promisify(execFile);

/** A file past this is not source someone reads beside a conversation. */
export const CARD_FILE_MAX_BYTES = 1024 * 1024;
/** A picture past this is not one a conversation shows. */
export const CARD_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_PATH_CHARS = 1024;

export interface CardFile {
  repository: string;
  /** Inside the repository. */
  path: string;
  text: string;
  /** Where the file is on this machine, while the card has a checkout. */
  hostPath: string | null;
}

interface Candidate {
  repository: { name: string; localPath: string };
  relative: string;
}

/**
 * Where in the card's repositories a path an agent wrote could be. An agent
 * names a file from its repository's root, from its workspace, or in full,
 * and a full path is a different one inside a container than on this machine.
 */
export function candidates(asked: string, repositories: Candidate["repository"][]): Candidate[] {
  if (asked.length === 0 || asked.length > MAX_PATH_CHARS || asked.includes("\0")) return [];
  const segments = asked.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.includes("..")) return [];
  const found: Candidate[] = [];
  for (const repository of repositories) {
    segments.forEach((segment, i) => {
      if (segment === repository.name && i + 1 < segments.length) found.push({ repository, relative: segments.slice(i + 1).join("/") });
    });
  }
  if (!asked.startsWith("/")) for (const repository of repositories) found.push({ repository, relative: segments.join("/") });
  return found;
}

function textOf(bytes: Buffer): string | null {
  return bytes.subarray(0, 8000).includes(0) ? null : bytes.toString("utf8");
}

/** Whether both stats are of one file. */
function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * The card's checkout of a repository, or null when there is none. A sandbox
 * can write inside its workspace, so a checkout that is a link is not one.
 */
async function checkoutRoot(workspace: string, repository: string): Promise<string | "gone" | null> {
  try {
    const root = path.join(await realpath(workspace), repository);
    const found = await lstat(root);
    return found.isDirectory() ? root : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : null;
  }
}

/** The file in a checkout, only when it resolves to a file inside that checkout. */
async function fromCheckout(root: string, relative: string, maxBytes: number): Promise<{ bytes: Buffer; hostPath: string } | null> {
  let handle: FileHandle | null = null;
  try {
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep)) return null;
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) return null;
    // The sandbox can move things while this reads, so what was opened has to
    // still be what the path inside the checkout names.
    if ((await realpath(path.join(root, relative))) !== file || !sameFile(opened, await lstat(file))) return null;
    return { bytes: await handle.readFile(), hostPath: file };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const GIT_FILE_MODES = new Set(["100644", "100755"]);

/** The file as the card's branch has it. A committed link is not a file. */
async function fromBranch(repoPath: string, branch: string, relative: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const listed = await run("git", ["-C", repoPath, "ls-tree", "-z", branch, "--", relative], { maxBuffer: 64 * 1024 });
    const [entry, name] = (listed.stdout.split("\0")[0] ?? "").split("\t");
    const [mode, kind, blob] = (entry ?? "").split(" ");
    if (name !== relative || kind !== "blob" || !blob || !GIT_FILE_MODES.has(mode ?? "")) return null;
    const { stdout } = await run("git", ["-C", repoPath, "cat-file", "blob", blob], { encoding: "buffer", maxBuffer: maxBytes });
    return stdout;
  } catch {
    return null;
  }
}

type Card = { id: string; projectId: string; branchName: string | null; followUpBranch: string | null };

interface Found<T> {
  repository: string;
  path: string;
  hostPath: string | null;
  read: T;
}

/**
 * The first file a path an agent gave names, among the card's repositories,
 * that `read` makes something of. Null for anything else: a path outside the
 * repositories, a link that leaves them, a checkout that is itself a link, a
 * folder, a file that is too large.
 */
async function findCardFile<T>(ctx: AppContext, feature: Card, asked: string, maxBytes: number, read: (bytes: Buffer) => T | null): Promise<Found<T> | null> {
  const repositories = await projectRepositories(ctx, feature.projectId);
  const workspace = ctx.worktrees.workspacePath(feature.id);
  const roots = new Map<string, string | "gone" | null>();
  for (const repository of repositories) roots.set(repository.name, await checkoutRoot(workspace, repository.name));
  const places = candidates(asked, repositories);
  for (const { repository, relative } of places) {
    const root = roots.get(repository.name);
    if (!root || root === "gone") continue;
    const found = await fromCheckout(root, relative, maxBytes);
    const made = found && read(found.bytes);
    if (found && made !== null) return { repository: repository.name, path: relative, hostPath: found.hostPath, read: made };
  }
  // The branch stands in only for a checkout that was given back: a file the
  // checkout refused or no longer has is not shown as it once was.
  for (const { repository, relative } of places) {
    if (roots.get(repository.name) !== "gone") continue;
    const bytes = await fromBranch(repository.localPath, workBranch(feature), relative, maxBytes);
    const made = bytes && read(bytes);
    if (made !== null && made !== undefined) return { repository: repository.name, path: relative, hostPath: null, read: made };
  }
  return null;
}

/** A text file of a card's work, by the path an agent gave for it. */
export async function readCardFile(ctx: AppContext, feature: Card, asked: string): Promise<CardFile | null> {
  const found = await findCardFile(ctx, feature, asked, CARD_FILE_MAX_BYTES, textOf);
  return found && { repository: found.repository, path: found.path, text: found.read, hostPath: found.hostPath };
}

/**
 * The picture formats a conversation draws, by how their bytes open. SVG is
 * left out: it is a document that can carry script.
 */
export function pictureMime(bytes: Buffer): string | null {
  const opens = (at: number, ...with_: number[]) => with_.every((byte, i) => bytes[at + i] === byte);
  if (opens(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (opens(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (opens(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (opens(0, 0x52, 0x49, 0x46, 0x46) && opens(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** A picture in a card's work, by the path an agent gave for it. */
export async function readCardImage(ctx: AppContext, feature: Card, asked: string): Promise<{ mime: string; bytes: Buffer } | null> {
  const found = await findCardFile(ctx, feature, asked, CARD_IMAGE_MAX_BYTES, (bytes) => {
    const mime = pictureMime(bytes);
    return mime ? { mime, bytes } : null;
  });
  return found?.read ?? null;
}
