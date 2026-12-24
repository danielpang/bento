import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isMap, parseDocument, stringify } from "yaml";
import { z } from "zod";

/**
 * The person's own agent skills: folders holding a SKILL.md, in their home
 * directory, which each coding agent finds by itself. Codex and pi read
 * ~/.agents/skills and Claude Code reads ~/.claude/skills, so a new skill is
 * written to the first and linked from the second. The files are the only
 * record: agents and terminals edit them too.
 */

export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
export const SKILL_INSTRUCTIONS_MAX = 100_000;

/** What a skill may be, whoever writes it: a person in the app or an agent suggesting one. */
export const skillInput = z.object({
  name: z.string().max(SKILL_NAME_MAX).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "use lowercase letters, numbers and single hyphens"),
  description: z
    .string()
    .transform((value) => value.replace(/\s+/g, " ").trim())
    .pipe(z.string().min(1, "say when an agent should use it").max(SKILL_DESCRIPTION_MAX)),
  instructions: z.string().trim().min(1, "say what the agent should do").max(SKILL_INSTRUCTIONS_MAX),
});

/** Which of the two skill folders: ~/.agents/skills or ~/.claude/skills. */
export const skillFolder = z.enum(["agents", "claude"]);
export type SkillFolder = z.infer<typeof skillFolder>;

/** A name alone is not enough: the two folders can hold different skills under one name. */
export interface SkillRef {
  name: string;
  folder: SkillFolder;
}

export interface SkillSummary {
  name: string;
  description: string;
  /** Whether ~/.agents/skills has it, where every tool but Claude Code looks. */
  shared: boolean;
  /** Whether ~/.claude/skills has it. */
  claude: boolean;
  /** An agent may not start it by itself, only a person's slash command. */
  manualOnly: boolean;
}

export interface Skill extends SkillSummary {
  instructions: string;
  /** The SKILL.md, with the home directory as ~. */
  path: string;
  /** Names what was read, so a save does not undo an edit made meanwhile. */
  version: string;
}

export type SkillResult<T> = { data: T } | { error: string; status: 404 | 409 | 422 };

export interface SkillStore {
  list(): Promise<SkillSummary[]>;
  read(ref: SkillRef): Promise<Skill | null>;
  /** Every skill under a name: two when each folder has its own. */
  named(name: string): Promise<Skill[]>;
  create(input: { name: string; description: string; instructions: string }): Promise<SkillResult<Skill>>;
  update(ref: SkillRef, input: { description: string; instructions: string; version: string }): Promise<SkillResult<Skill>>;
  remove(ref: SkillRef): Promise<boolean>;
}

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

function split(text: string): { header: string | null; body: string } {
  const found = FRONTMATTER.exec(text);
  return found ? { header: found[1]!, body: text.slice(found[0].length) } : { header: null, body: text };
}

/** Tolerant: agents load skills whose header is not strict YAML, so the list shows them. */
export function readHeader(header: string | null): { description: string; manualOnly: boolean } {
  if (header === null) return { description: "", manualOnly: false };
  const doc = parseDocument(header);
  if (doc.errors.length === 0 && isMap(doc.contents)) {
    const description = doc.get("description");
    return {
      description: typeof description === "string" ? description.trim() : "",
      manualOnly: doc.get("disable-model-invocation") === true,
    };
  }
  return {
    description: /^description:[ \t]*(.+)$/m.exec(header)?.[1]?.trim() ?? "",
    manualOnly: /^disable-model-invocation:[ \t]*true[ \t]*$/m.test(header),
  };
}

/** Changes the description and the body, and keeps every other header field. */
export function rewriteSkill(text: string, description: string, instructions: string): string | null {
  const { header } = split(text);
  if (header === null) return renderSkill({ description }, instructions);
  const doc = parseDocument(header);
  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) return null;
  doc.set("description", description);
  return withBody(doc.toString({ lineWidth: 0 }), instructions);
}

function renderSkill(header: Record<string, string>, instructions: string): string {
  return withBody(stringify(header, { lineWidth: 0 }), instructions);
}

function withBody(header: string, instructions: string): string {
  return `---\n${header.trimEnd()}\n---\n\n${instructions.trim()}\n`;
}

function versionOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function orNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Beside the target and renamed over it, so an agent never reads half a skill. */
async function writeWhole(file: string, text: string): Promise<void> {
  const draft = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(draft, text, { flag: "wx" });
    await rename(draft, file);
  } catch (err) {
    await rm(draft, { force: true });
    throw err;
  }
}

interface Found {
  name: string;
  file: string;
  /** The file itself, links followed. */
  real: string;
  text: string;
  folders: SkillFolder[];
}

export function skillStore(options: { dataDir: string; home?: string }): SkillStore {
  const home = options.home ?? homedir();
  const shared = path.join(home, ".agents", "skills");
  const claude = path.join(home, ".claude", "skills");

  /** Names come from the folders themselves, so no caller's text becomes a path. */
  async function names(root: string): Promise<string[]> {
    return ((await orNull(readdir(root))) ?? []).filter((name) => !name.startsWith("."));
  }

  const roots: Record<SkillFolder, string> = { agents: shared, claude };

  /** The skills under a name: one when both folders reach the same file, two when each has its own. */
  async function find(name: string): Promise<Found[]> {
    const found: Found[] = [];
    for (const folder of skillFolder.options) {
      if (!(await names(roots[folder])).includes(name)) continue;
      const file = path.join(roots[folder], name, "SKILL.md");
      const text = await orNull(readFile(file, "utf8"));
      if (text === null) continue;
      const real = await realpath(file);
      const same = found.find((skill) => skill.real === real);
      if (same) same.folders.push(folder);
      else found.push({ name, file, real, text, folders: [folder] });
    }
    return found;
  }

  const load = async ({ name, folder }: SkillRef) => (await find(name)).find((skill) => skill.folders.includes(folder)) ?? null;

  function skillOf({ name, file, text, folders }: Found): Skill {
    const { header, body } = split(text);
    return {
      name,
      ...readHeader(header),
      shared: folders.includes("agents"),
      claude: folders.includes("claude"),
      instructions: body.trim(),
      path: `~/${path.relative(home, file)}`,
      version: versionOf(text),
    };
  }

  async function read(ref: SkillRef): Promise<Skill | null> {
    const found = await load(ref);
    return found && skillOf(found);
  }

  return {
    read,
    named: async (name) => (await find(name)).map(skillOf),

    async list() {
      const all = [...new Set([...(await names(shared)), ...(await names(claude))])].sort();
      // One unreadable skill must not hide the rest.
      const skills = await Promise.all(all.map((name) => find(name).catch(() => [])));
      return skills
        .flat()
        .map(skillOf)
        .map(({ name, description, shared, claude, manualOnly }) => ({ name, description, shared, claude, manualOnly }));
    },

    async create({ name, description, instructions }) {
      const taken = { error: `You already have a skill called ${name}.`, status: 409 as const };
      const dir = path.join(shared, name);
      const link = path.join(claude, name);
      if ((await orNull(lstat(dir))) || (await orNull(lstat(link)))) return taken;
      await mkdir(shared, { recursive: true });
      try {
        await mkdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return taken;
        throw err;
      }
      try {
        await writeWhole(path.join(dir, "SKILL.md"), renderSkill({ name, description }, instructions));
        await mkdir(claude, { recursive: true });
        // One folder may already be a link to the other.
        if ((await realpath(claude)) !== (await realpath(shared))) await symlink(dir, link, "junction");
      } catch (err) {
        await rm(dir, { recursive: true, force: true });
        throw err;
      }
      return { data: (await read({ name, folder: "agents" }))! };
    },

    async update(ref, { description, instructions, version }) {
      const found = await load(ref);
      if (!found) return { error: "not found", status: 404 };
      if (versionOf(found.text) !== version) {
        return { error: "This skill changed on disk since you opened it. Close it and open it again to see the new text.", status: 409 };
      }
      const text = rewriteSkill(found.text, description, instructions);
      if (text === null) {
        return { error: `The header of ~/${path.relative(home, found.file)} is not valid YAML. Fix it in the file, then edit it here.`, status: 422 };
      }
      await writeWhole(found.real, text);
      return { data: (await read(ref))! };
    },

    /** A folder is moved aside, never deleted: it can hold scripts Bento did not write. */
    async remove(ref) {
      const found = await load(ref);
      if (!found) return false;
      // Links first, so none is left pointing at a folder that moved.
      const entries = await Promise.all(
        found.folders.map(async (folder) => {
          const entry = path.join(roots[folder], ref.name);
          return { entry, stat: await orNull(lstat(entry)) };
        }),
      );
      const sameFolder = (await orNull(realpath(shared))) === (await orNull(realpath(claude)));
      for (const { entry, stat } of entries) if (stat?.isSymbolicLink()) await orNull(unlink(entry));
      for (const { entry, stat } of sameFolder ? entries.slice(0, 1) : entries) {
        if (!stat?.isDirectory()) continue;
        const kept = path.join(options.dataDir, "removed-skills", `${ref.name}-${randomUUID().slice(0, 8)}`);
        await mkdir(path.dirname(kept), { recursive: true });
        try {
          await rename(entry, kept);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
          await cp(entry, kept, { recursive: true, verbatimSymlinks: true });
          await rm(entry, { recursive: true });
        }
      }
      return true;
    },
  };
}
