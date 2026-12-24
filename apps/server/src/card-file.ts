import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AppContext } from "./context.js";
import { workBranch } from "./orchestrator/branch-rotation.js";
import { projectRepositories } from "./orchestrator/sandbox-provision.js";

const run = promisify(execFile);

/** A file past this is not source someone reads beside a conversation. */
export const CARD_FILE_MAX_BYTES = 1024 * 1024;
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

/** The file in the card's checkout, only when it resolves to a file inside that checkout. */
async function fromCheckout(checkout: string, relative: string): Promise<{ text: string; hostPath: string } | null> {
  try {
    const root = await realpath(checkout);
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep)) return null;
    const found = await stat(file);
    if (!found.isFile() || found.size > CARD_FILE_MAX_BYTES) return null;
    const text = textOf(await readFile(file));
    return text === null ? null : { text, hostPath: file };
  } catch {
    return null;
  }
}

/** The file as the card's branch has it, for a card whose checkout was given back. */
async function fromBranch(repoPath: string, branch: string, relative: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", repoPath, "cat-file", "blob", `${branch}:${relative}`], { encoding: "buffer", maxBuffer: CARD_FILE_MAX_BYTES });
    return textOf(stdout);
  } catch {
    return null;
  }
}

/**
 * A text file of a card's work, by the path an agent gave for it. Null for
 * anything else: a path outside the card's repositories, a link that leaves
 * them, a folder, a binary, a file that is too large.
 */
export async function readCardFile(
  ctx: AppContext,
  feature: { id: string; projectId: string; branchName: string | null; followUpBranch: string | null },
  asked: string,
): Promise<CardFile | null> {
  const repositories = await projectRepositories(ctx, feature.projectId);
  const places = candidates(asked, repositories);
  for (const { repository, relative } of places) {
    const found = await fromCheckout(ctx.worktrees.worktreePath(feature.id, repository.name), relative);
    if (found) return { repository: repository.name, path: relative, ...found };
  }
  for (const { repository, relative } of places) {
    const text = await fromBranch(repository.localPath, workBranch(feature), relative);
    if (text !== null) return { repository: repository.name, path: relative, text, hostPath: null };
  }
  return null;
}
