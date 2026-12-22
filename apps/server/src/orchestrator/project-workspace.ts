import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const NEW_REPOSITORY_BRANCH = "main";

/**
 * A new, empty git repository for a project started without one, under the
 * data directory so a Docker sandbox, which mounts that directory, can reach
 * it. It holds one empty commit: a worktree needs a base to branch from.
 */
export async function createProjectRepository(dataDir: string, projectName: string): Promise<string> {
  const root = path.join(dataDir, "repositories");
  await mkdir(root, { recursive: true });
  const base = folderName(projectName);
  for (let n = 1; ; n++) {
    const dir = path.join(root, n === 1 ? base : `${base}-${n}`);
    try {
      await mkdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    try {
      await git(dir, ["init", "--quiet", "--template=", `--initial-branch=${NEW_REPOSITORY_BRANCH}`]);
      await git(dir, [
        "-c", "user.name=Bento",
        "-c", "user.email=bento@localhost",
        "-c", "commit.gpgsign=false",
        "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Start the project",
      ]);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    return dir;
  }
}

function folderName(projectName: string): string {
  const slug = projectName
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 60)
    .replace(/^-|-$/g, "");
  return slug || "project";
}

async function git(dir: string, args: string[]): Promise<void> {
  await run("git", ["-C", dir, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}
