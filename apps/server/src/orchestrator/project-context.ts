import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { asc, eq } from "drizzle-orm";
import { projectCoordinators, projectFiles, type Db } from "@bento/db";
import { collectExec, sandboxFileExists, streamSandboxFile, writeSandboxFiles, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";

/**
 * What a person gave a project for its agents to work toward and read: a
 * goal, links, and files. The coordinator and every thread it starts get it.
 */
export const PROJECT_GOAL_MAX = 4000;
export const PROJECT_LINKS_MAX = 20;
export const PROJECT_FILES_MAX = 20;
/** A hosted server's limit on one file. A local server has none: the bytes stay on the person's own disk. */
export const HOSTED_PROJECT_FILE_MAX_BYTES = 5 * 1024 * 1024;

export function projectFileMaxBytes(env: Pick<AppContext["env"], "BENTO_MODE">): number | null {
  return env.BENTO_MODE === "multi" ? HOSTED_PROJECT_FILE_MAX_BYTES : null;
}

/** Two minutes, plus a second for every megabyte. */
function copyTimeoutMs(bytes: number): number {
  return 120_000 + Math.ceil(bytes / (1024 * 1024)) * 1000;
}
/** Beside the checkouts, never inside one, so an agent cannot commit it. */
const FILES_DIR = ".bento-project";

export interface ProjectLink {
  title: string;
  url: string;
}
type FileRow = typeof projectFiles.$inferSelect;

export interface ProjectContext {
  goal: string | null;
  links: ProjectLink[];
  files: FileRow[];
  memory: string | null;
}

export async function projectContext(db: Db, projectId: string): Promise<ProjectContext> {
  const [row] = await db
    .select({ goal: projectCoordinators.goal, links: projectCoordinators.links, memory: projectCoordinators.memory })
    .from(projectCoordinators)
    .where(eq(projectCoordinators.projectId, projectId))
    .limit(1);
  const files = await db.select().from(projectFiles).where(eq(projectFiles.projectId, projectId)).orderBy(asc(projectFiles.createdAt));
  return { goal: row?.goal?.trim() || null, links: row?.links ?? [], files, memory: row?.memory?.trim() || null };
}

export function projectFileName(name: string): string {
  return path.basename(name).replace(/[^\p{L}\p{N}._-]/gu, "_").replace(/^\.+/, "") || "file";
}

export function projectFileKey(organizationId: string | null, projectId: string, fileId: string): string {
  return `org/${organizationId ?? "local"}/project/${projectId}/file/${fileId}`;
}

function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The block of a prompt that states the project's context. Empty when there
 * is none. `memory` is for a thread: the coordinator has it in its own prompt.
 */
export function projectContextPrompt(context: ProjectContext, filesDir: string | null, memory = false): string {
  const lines: string[] = [];
  if (context.goal) lines.push("The project's goal, written by the person:", context.goal);
  if (context.links.length > 0) {
    lines.push(
      "",
      "Links the person gave this project as reference. Open one when it bears on the task:",
      ...context.links.map((link) => (link.title && link.title !== link.url ? `- ${link.title}: ${link.url}` : `- ${link.url}`)),
    );
  }
  if (context.files.length > 0 && filesDir) {
    lines.push(
      "",
      `Files the person gave this project as reference, in ${filesDir}. Read one when it bears on the task, and do not edit or commit them:`,
      ...context.files.map((file) => `- ${file.name} (${file.mime}, ${size(file.sizeBytes)})`),
    );
  }
  if (memory && context.memory) lines.push("", "Notes the project's coordinator and the person keep about this project:", context.memory);
  if (lines.length === 0) return "";
  return ["Project context from Bento:", ...lines].join("\n").replace(/\n\n\n+/g, "\n\n");
}

export const PROJECT_FILES_NOT_COPIED = "The project's reference files could not be copied into this workspace, so the agent works without them.";

/**
 * Copies the project's files into the workspace and answers where they are,
 * or null when there are none or they could not be copied. A marker named
 * for the set skips the copy when the workspace already holds it. A changed
 * set replaces the folder, so a file the person removed is not left behind.
 */
export async function placeProjectFiles(
  ctx: Pick<AppContext, "artifacts">,
  driver: SandboxDriver,
  handle: SandboxHandle,
  files: FileRow[],
): Promise<string | null> {
  const directory = path.posix.join(handle.workdir, FILES_DIR);
  if (files.length === 0) {
    await clear(driver, handle, directory).catch((err) => console.warn("could not remove a project's old reference files:", err));
    return null;
  }
  const marker = `.set-${createHash("sha256").update(files.map((f) => `${f.id}:${f.name}`).join("|")).digest("hex").slice(0, 16)}`;
  if (await sandboxFileExists(driver, handle, path.posix.join(directory, marker))) return directory;
  if (!ctx.artifacts) throw new Error("no file storage is configured");
  await clear(driver, handle, directory);
  for (const file of files) {
    const body = await ctx.artifacts.getStream(file.storageKey);
    if (!body) throw new Error(`${file.name} is missing from file storage`);
    if (handle.provider === "local-process") await copyOnHost(body, directory, file.name);
    else await streamSandboxFile(driver, handle, directory, file.name, body, { timeoutMs: copyTimeoutMs(file.sizeBytes) });
  }
  await writeSandboxFiles(driver, handle, directory, [{ name: marker, data: "eA==" }], { overwrite: true });
  return directory;
}

/** The local process driver's workspace is on this machine, so the bytes go straight to disk. */
async function copyOnHost(body: NodeJS.ReadableStream, directory: string, name: string): Promise<void> {
  if (!name || name.includes("/") || name === "." || name === "..") throw new Error(`"${name}" is not a file name.`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await pipeline(body, createWriteStream(path.join(directory, name), { mode: 0o600 }));
}

async function clear(driver: SandboxDriver, handle: SandboxHandle, directory: string): Promise<void> {
  const result = await collectExec(driver.exec(handle, ["rm", "-rf", "--", directory], { cwd: handle.workdir, timeoutMs: 30_000 }));
  if (result.exitCode !== 0) throw new Error(`the old reference files could not be removed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
}
