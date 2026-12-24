import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { and, asc, desc, eq } from "drizzle-orm";
import { agentRuns, runArtifacts, swarmTasks, swarms, type Db } from "@bento/db";
import { writeFileCommand } from "@bento/agents";
import { checkoutGitEnv, collectExec, repositoryPathIn, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";

const exec = promisify(execFile);

/**
 * A swarm whose deliverable is a document. Each leaf writes its own section
 * file, the server assembles them once at the end in tree order (not an agent
 * turn, which can fail), and nothing is built or tested.
 */

export const SECTION_DIR = "docs/sections";

export const DOCUMENT_ASSEMBLY_FLAG = "documentAssembly";

export function isDocumentAssembly(task: Pick<typeof swarmTasks.$inferSelect, "flags">): boolean {
  return task.flags?.[DOCUMENT_ASSEMBLY_FLAG] === true;
}

export function documentAssemblyPass(task: Pick<typeof swarmTasks.$inferSelect, "flags">): number | null {
  if (!isDocumentAssembly(task)) return null;
  const value = task.flags.reopenCount;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function isDocumentSwarm(swarm: Pick<typeof swarms.$inferSelect, "deliverable">): boolean {
  return swarm.deliverable === "document";
}

/** `docs/<slug>.md`: the slug is already safe in a path. */
export function documentPathFor(swarm: Pick<typeof swarms.$inferSelect, "slug">): string {
  return `docs/${swarm.slug}.md`;
}

export function sectionPathFor(task: Pick<typeof swarmTasks.$inferSelect, "id">): string {
  return `${SECTION_DIR}/${task.id}.md`;
}

export interface DocumentSection {
  title: string;
  depth: number;
  body: string | null;
  note?: string;
}

/**
 * Builds the document from the plan and the sections. Headings come from the
 * plan, so the outline is the one a person approved. A leaf with nothing to
 * show keeps its heading and a sentence saying so.
 */
export function assembleDocument(input: {
  title: string;
  goal: string;
  preamble: string | null;
  sections: DocumentSection[];
}): string {
  const lines: string[] = [`# ${input.title}`, ""];
  if (input.goal.trim()) lines.push(input.goal.trim(), "");
  if (input.preamble?.trim()) lines.push(shiftHeadings(input.preamble.trim(), 1), "");

  for (const section of input.sections) {
    // Markdown has six heading levels.
    const level = Math.min(6, section.depth + 2);
    lines.push(`${"#".repeat(level)} ${section.title}`, "");
    if (section.body?.trim()) {
      lines.push(shiftHeadings(section.body.trim(), level), "");
    } else {
      lines.push(section.note ?? "Nothing was written for this section.", "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Moves a fragment's headings below the one it sits under. Fenced code is
 * left alone: a leading "#" there is a comment.
 */
export function shiftHeadings(markdown: string, under: number): string {
  const lines = markdown.split("\n");
  let shallowest = 7;
  let fenced = false;
  for (const line of lines) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const match = /^(#{1,6})\s/.exec(line);
    if (match) shallowest = Math.min(shallowest, match[1]!.length);
  }
  if (shallowest > 6) return markdown;
  const by = Math.max(0, under + 1 - shallowest);
  if (by === 0) return markdown;

  fenced = false;
  return lines
    .map((line) => {
      if (/^\s{0,3}(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      const match = /^(#{1,6})(\s)/.exec(line);
      if (!match) return line;
      const level = Math.min(6, match[1]!.length + by);
      return `${"#".repeat(level)}${match[2]}${line.slice(match[0].length)}`;
    })
    .join("\n");
}

export interface AssembledDocument {
  path: string;
  content: string;
  written: number;
  sections: number;
  committed: boolean;
}

/**
 * Assembles a swarm's sections from its checkout, commits the document on the
 * swarm's branch, and records it as an artifact. A leaf with no section file
 * falls back to its report.
 */
export async function assembleSwarmDocument(
  db: Pick<Db, "select" | "insert" | "update">,
  input: {
    swarm: typeof swarms.$inferSelect;
    worktreePath: string;
    preamble?: string | null;
    runId?: string | null;
  },
): Promise<AssembledDocument | null> {
  if (!isDocumentSwarm(input.swarm)) return null;

  const tasks = await db
    .select()
    .from(swarmTasks)
    .where(eq(swarmTasks.swarmId, input.swarm.id))
    .orderBy(asc(swarmTasks.position), asc(swarmTasks.createdAt));

  const sections = await readSections(input.worktreePath, tasks);
  if (sections.length === 0) return null;

  const content = assembleDocument({
    title: input.swarm.title,
    goal: input.swarm.goal,
    preamble: input.preamble ?? null,
    sections,
  });

  const relative = documentPathFor(input.swarm);
  const absolute = path.join(input.worktreePath, relative);
  await mkdir(path.dirname(absolute), { recursive: true });
  const existing = await readFile(absolute, "utf8").catch(() => null);
  if (existing !== content) await writeFile(absolute, content, "utf8");

  const committed = await commitDocument(input.worktreePath, relative, input.swarm.title);

  /*
   * Filed under the swarm's newest run. Filing only: the artifact routes
   * authorize by swarm.
   */
  await recordDocumentArtifact(db, {
    swarmId: input.swarm.id,
    runId: input.runId ?? (await newestRunId(db, input.swarm.id)),
    path: relative,
    content,
  });

  return {
    path: relative,
    content,
    written: sections.filter((section) => section.body !== null).length,
    sections: sections.length,
    committed,
  };
}

/**
 * The same assembly inside a sandbox. Every git argument is server-owned and
 * no remote credential is needed.
 */
export async function assembleSwarmDocumentInSandbox(
  db: Pick<Db, "select" | "insert" | "update">,
  input: {
    swarm: typeof swarms.$inferSelect;
    driver: SandboxDriver;
    handle: SandboxHandle;
    repositoryName: string;
    branch: string;
    preamble?: string | null;
    runId?: string | null;
  },
): Promise<AssembledDocument | null> {
  if (!isDocumentSwarm(input.swarm)) return null;
  const tasks = await db
    .select()
    .from(swarmTasks)
    .where(eq(swarmTasks.swarmId, input.swarm.id))
    .orderBy(asc(swarmTasks.position), asc(swarmTasks.createdAt));
  const cwd = repositoryPathIn(input.handle.workdir, input.repositoryName);
  const sections = await sectionsFromTasks(tasks, async (task) => {
    const result = await collectExec(
      input.driver.exec(input.handle, ["cat", "--", sectionPathFor(task)], { cwd, timeoutMs: 60_000 }),
    );
    if (result.exitCode === 0 && result.stdout.trim()) return result.stdout;
    return task.report?.trim() ? task.report : null;
  });
  if (sections.length === 0) return null;

  const content = assembleDocument({
    title: input.swarm.title,
    goal: input.swarm.goal,
    preamble: input.preamble ?? null,
    sections,
  });
  const relative = documentPathFor(input.swarm);
  const current = await checkedSandbox(input.driver, input.handle, ["git", "symbolic-ref", "--short", "HEAD"], cwd);
  if (current.stdout.trim() !== input.branch) {
    throw new Error(`the swarm checkout is on ${current.stdout.trim() || "no branch"}, not ${input.branch}`);
  }
  await checkedSandbox(
    input.driver,
    input.handle,
    writeFileCommand({ path: `${cwd}/${relative}`, content }),
    cwd,
  );
  await checkedSandbox(input.driver, input.handle, ["git", "add", "--", relative], cwd);
  const changed = await collectExec(
    input.driver.exec(input.handle, ["git", "diff", "--cached", "--quiet", "--", relative], {
      cwd,
      timeoutMs: 60_000,
    }),
  );
  if (changed.exitCode !== 0 && changed.exitCode !== 1) {
    throw new Error(changed.stderr.trim() || changed.stdout.trim() || `git diff exited ${changed.exitCode}`);
  }
  const committed = changed.exitCode === 1;
  if (committed) {
    await checkedSandbox(
      input.driver,
      input.handle,
      [
        "git",
        "-c",
        "user.name=Bento",
        "-c",
        "user.email=no-reply@usebento.ai",
        "commit",
        "--only",
        "-m",
        `Assemble ${input.swarm.title}`,
        "--",
        relative,
      ],
      cwd,
    );
  }
  await recordDocumentArtifact(db, {
    swarmId: input.swarm.id,
    runId: input.runId ?? (await newestRunId(db, input.swarm.id)),
    path: relative,
    content,
  });
  return {
    path: relative,
    content,
    written: sections.filter((section) => section.body !== null).length,
    sections: sections.length,
    committed,
  };
}

/**
 * The plan as sections, in tree order. Cancelled nodes are left out; a plan
 * node contributes only its heading.
 */
async function readSections(
  worktreePath: string,
  tasks: (typeof swarmTasks.$inferSelect)[],
): Promise<DocumentSection[]> {
  const dir = path.join(worktreePath, SECTION_DIR);
  const present = new Set(await readdir(dir).catch(() => []));
  return sectionsFromTasks(tasks, (task) => readSection(dir, present, task));
}

async function sectionsFromTasks(
  tasks: (typeof swarmTasks.$inferSelect)[],
  readBody: (task: typeof swarmTasks.$inferSelect) => Promise<string | null>,
): Promise<DocumentSection[]> {
  const byParent = new Map<string | null, (typeof swarmTasks.$inferSelect)[]>();
  for (const task of tasks) {
    if (task.status === "cancelled" || isDocumentAssembly(task) || task.flags?.finalCheck === true) continue;
    const siblings = byParent.get(task.parentId) ?? [];
    siblings.push(task);
    byParent.set(task.parentId, siblings);
  }

  const sections: DocumentSection[] = [];
  const seen = new Set<string>();
  const walk = async (parentId: string | null, depth: number): Promise<void> => {
    for (const task of byParent.get(parentId) ?? []) {
      // The tree comes from an agent, so guard against a cycle.
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      if (task.nodeType === "leaf") {
        sections.push({
          title: task.title,
          depth,
          body: await readBody(task),
          note:
            task.status === "done" || task.status === "landed"
              ? "This section was finished, but nothing was written down for it."
              : `This section is ${task.status}, so nothing has been written for it yet.`,
        });
      } else {
        sections.push({ title: task.title, depth, body: null, note: "" });
      }
      await walk(task.id, depth + 1);
    }
  };
  await walk(null, 0);
  return sections;
}

async function readSection(
  dir: string,
  present: Set<string>,
  task: typeof swarmTasks.$inferSelect,
): Promise<string | null> {
  const named = `${task.id}.md`;
  if (present.has(named)) {
    const text = await readFile(path.join(dir, named), "utf8").catch(() => null);
    if (text?.trim()) return text;
  }
  return task.report?.trim() ? task.report : null;
}

async function newestRunId(db: Pick<Db, "select">, swarmId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.swarmId, swarmId), eq(agentRuns.type, "swarm")))
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  return row?.id ?? null;
}

async function recordDocumentArtifact(
  db: Pick<Db, "select" | "insert" | "update">,
  input: { swarmId: string; runId: string | null; path: string; content: string },
): Promise<void> {
  if (!input.runId) throw new Error("the document cannot be filed because this swarm has no run");
  const [existing] = await db
    .select({ id: runArtifacts.id })
    .from(runArtifacts)
    .where(
      and(
        eq(runArtifacts.swarmId, input.swarmId),
        eq(runArtifacts.stageSlug, "document"),
        eq(runArtifacts.path, input.path),
      ),
    )
    .limit(1);
  const values = {
    runId: input.runId,
    type: "swarm" as const,
    swarmId: input.swarmId,
    stageSlug: "document",
    stageName: "Document",
    path: input.path,
    kind: "markdown" as const,
    mime: "text/markdown",
    size: Buffer.byteLength(input.content, "utf8"),
    content: input.content,
  };
  if (existing) {
    await db.update(runArtifacts).set({ ...values, createdAt: new Date() }).where(eq(runArtifacts.id, existing.id));
  } else {
    await db.insert(runArtifacts).values(values);
  }
}

async function checkedSandbox(
  driver: SandboxDriver,
  handle: SandboxHandle,
  argv: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const result = await collectExec(driver.exec(handle, argv, { cwd, timeoutMs: 60_000 }));
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `${argv[0]} exited ${result.exitCode}`);
  }
  return result;
}

/** Commits the assembled document as Bento. False when nothing changed. */
async function commitDocument(worktreePath: string, relative: string, title: string): Promise<boolean> {
  const env = {
    ...(await checkoutGitEnv(worktreePath)),
    GIT_AUTHOR_NAME: "Bento",
    GIT_AUTHOR_EMAIL: "bento@localhost",
    GIT_COMMITTER_NAME: "Bento",
    GIT_COMMITTER_EMAIL: "bento@localhost",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
  };
  const git = (args: string[]) => exec("git", ["-C", worktreePath, ...args], { env, maxBuffer: 32 * 1024 * 1024 });
  await git(["add", "--", relative]);
  const { stdout } = await git(["status", "--porcelain", "--ignore-submodules=dirty", "--", relative]);
  if (!stdout.trim()) return false;
  await git(["commit", "--quiet", "-m", `Assemble ${title}`, "--", relative]);
  return true;
}
