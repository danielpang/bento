import path from "node:path";
import { parseRepoUrl } from "@bento/github";

export interface RepositoryLocation {
  localPath: string;
  githubRepoId: string | null;
}

function normalizedPath(localPath: string): string {
  return path.posix.normalize(localPath).replace(/\/+$/, "") || "/";
}

export function sameRepositoryLocation(a: RepositoryLocation, b: RepositoryLocation): boolean {
  return (
    (a.githubRepoId !== null && b.githubRepoId !== null && a.githubRepoId === b.githubRepoId) ||
    normalizedPath(a.localPath) === normalizedPath(b.localPath)
  );
}

export function duplicateRepositoryLocation<T extends RepositoryLocation>(rows: readonly T[]): [T, T] | null {
  for (let i = 0; i < rows.length; i++) {
    const first = rows[i]!;
    const second = rows.slice(i + 1).find((row) => sameRepositoryLocation(first, row));
    if (second) return [first, second];
  }
  return null;
}

/**
 * One repository's name across machines: host and path, lower case, without
 * the user, port, scheme or `.git`, so the ssh and https forms of a remote
 * agree and a fork (another owner) does not. Null for what is not a remote.
 */
export function repositoryKey(remote: string): string | null {
  const github = parseRepoUrl(remote.trim());
  if (github && /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?(?:www\.)?github\.com[/:]/i.test(remote.trim())) {
    return `github.com/${github.owner}/${github.repo}`.toLowerCase();
  }
  const parsed = remoteParts(remote.trim());
  if (!parsed) return null;
  const repoPath = parsed.path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!repoPath || !parsed.host) return null;
  return `${parsed.host}/${repoPath}`.toLowerCase();
}

/** The host and path of a URL or scp-like remote. */
export function remoteParts(remote: string): { scheme: string; user: string | null; host: string; port: string | null; path: string } | null {
  const url = remote.match(/^([a-z][a-z0-9+.-]*):\/\/(?:([^@/]*)@)?([^/:]+)(?::(\d*))?(\/.*)?$/i);
  if (url) {
    return { scheme: url[1]!.toLowerCase(), user: url[2] ?? null, host: url[3]!.toLowerCase(), port: url[4] || null, path: url[5] ?? "" };
  }
  if (remote.includes("://")) return null;
  // scp-like: a colon before any slash, and no "::" transport.
  const scp = remote.match(/^(?:([^@/:]+)@)?([^/:]+):(?!:)(.*)$/);
  if (scp) return { scheme: "ssh", user: scp[1] ?? null, host: scp[2]!.toLowerCase(), port: null, path: scp[3] ?? "" };
  return null;
}

/**
 * A remote as it may be shown or sent: an https user (often a token) and any
 * password are dropped. An ssh user stays, since ssh needs it.
 */
export function withoutCredentials(remote: string): string {
  const trimmed = remote.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/^(https?:\/\/)[^@/]*@/i, "$1");
  return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/[^@/:]*):[^@/]*@/i, "$1@");
}
