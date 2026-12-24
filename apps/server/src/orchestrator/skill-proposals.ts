import { and, asc, count, eq, ne } from "drizzle-orm";
import { skillProposals, type Db } from "@bento/db";
import type { Skill, SkillResult, SkillStore } from "../skills.js";

/**
 * Skills an agent suggested. A skill steers every later session of every
 * agent, and an agent reads untrusted text, so a suggestion is a row until the
 * person saves it, and what is saved is the text they reviewed.
 */

const MAX_PENDING = 5;

export interface SkillProposal {
  id: string;
  name: string;
  description: string;
  instructions: string;
  /** Whether it replaces a skill the person already has. */
  replaces: boolean;
}

interface SkillText {
  name: string;
  description: string;
  instructions: string;
}

/** A second suggestion of the same name takes the place of the first. */
export async function proposeSkill(db: Db, store: SkillStore, featureId: string, skill: SkillText): Promise<{ id: string } | { refused: string }> {
  const [others] = await db
    .select({ n: count() })
    .from(skillProposals)
    .where(and(eq(skillProposals.featureId, featureId), eq(skillProposals.status, "pending"), ne(skillProposals.name, skill.name)));
  if (others!.n >= MAX_PENDING) return { refused: `${MAX_PENDING} suggested skills already wait for the person. Ask them to review those first.` };
  const existing = await store.named(skill.name);
  if (existing.length > 1) {
    return { refused: `The person has two different skills called ${skill.name}, one in ~/.agents/skills and one in ~/.claude/skills. Suggest it under another name.` };
  }
  const baseVersion = existing[0]?.version ?? null;
  const { name, description, instructions } = skill;
  const [row] = await db
    .insert(skillProposals)
    .values({ featureId, name, description, instructions, baseVersion })
    .onConflictDoUpdate({
      target: [skillProposals.featureId, skillProposals.name],
      targetWhere: eq(skillProposals.status, "pending"),
      set: { description, instructions, baseVersion, createdAt: new Date() },
    })
    .returning({ id: skillProposals.id });
  return row!;
}

export async function pendingSkills(db: Db, featureId: string): Promise<SkillProposal[]> {
  const rows = await db
    .select()
    .from(skillProposals)
    .where(and(eq(skillProposals.featureId, featureId), eq(skillProposals.status, "pending")))
    .orderBy(asc(skillProposals.createdAt));
  return rows.map(({ id, name, description, instructions, baseVersion }) => ({ id, name, description, instructions, replaces: baseVersion !== null }));
}

const pending = (featureId: string, id: string) =>
  and(eq(skillProposals.id, id), eq(skillProposals.featureId, featureId), eq(skillProposals.status, "pending"));

async function replace(store: SkillStore, name: string, text: SkillText, version: string): Promise<SkillResult<Skill>> {
  const [skill, other] = await store.named(name);
  if (!skill || other) return { error: "not found", status: 404 };
  return store.update({ name, folder: skill.shared ? "agents" : "claude" }, { ...text, version });
}

/** Writes the text the person reviewed. A replacement keeps its name. */
export async function saveProposedSkill(db: Db, store: SkillStore, featureId: string, id: string, reviewed: SkillText): Promise<SkillResult<Skill>> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(skillProposals).where(pending(featureId, id)).for("update");
    if (!row) return { error: "not found", status: 404 };
    const saved = row.baseVersion === null ? await store.create(reviewed) : await replace(store, row.name, reviewed, row.baseVersion);
    if ("error" in saved) {
      if (row.baseVersion === null || saved.status === 422) return saved;
      return { error: `${row.name} changed or was removed after this was suggested. Ask the agent to suggest it again.`, status: 409 };
    }
    await tx.update(skillProposals).set({ status: "saved" }).where(eq(skillProposals.id, id));
    return saved;
  });
}

export async function dismissProposedSkill(db: Db, featureId: string, id: string): Promise<boolean> {
  const rows = await db.update(skillProposals).set({ status: "dismissed" }).where(pending(featureId, id)).returning({ id: skillProposals.id });
  return rows.length > 0;
}
