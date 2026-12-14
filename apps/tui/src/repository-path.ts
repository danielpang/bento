import os from "node:os";
import path from "node:path";
import type { Mode } from "./cli-options.js";

/**
 * The machine that will consume a repository path. A thin client must not
 * interpret a server path with its own cwd, home, or path rules.
 */
export type RepositoryPathOwner = "client" | "server";

export function repositoryPathOwnerForMode(mode: Mode): RepositoryPathOwner {
  return mode === "client" ? "server" : "client";
}

export function prepareRepositoryPath(input: string, owner: RepositoryPathOwner): string {
  const trimmed = input.trim();
  if (owner === "server" || !trimmed) return trimmed;

  if (trimmed === "~") return os.homedir();
  const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  return path.resolve(expanded);
}

/** A prompt default only. The server's repository is the source of truth. */
export function repositoryNameHint(repositoryPath: string): string {
  const withoutTrailingSeparators = repositoryPath.replace(/[\\/]+$/, "");
  return withoutTrailingSeparators.split(/[\\/]/).pop() || "repository";
}
