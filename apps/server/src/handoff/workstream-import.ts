import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import {
  features,
  migrationStatus,
  projectCoordinators,
  projectFiles,
  projectSessions,
  projects,
  runArtifacts,
  runEvents,
  type Db,
} from "@bento/db";
import type { AppContext } from "../context.js";
import { artifactStorageKey } from "../orchestrator/capture-artifacts.js";
import { ensureCoordinator } from "../orchestrator/project-chat.js";
import { PROJECT_FILES_MAX, projectFileKey } from "../orchestrator/project-context.js";
import { HandoffRefused, WORKSTREAM_FORMAT, type WorkstreamCardRows } from "./archive.js";
import { agentCwd, ignoredSentence, sessionFile } from "./export.js";
import {
  checkAgent,
  checkDisk,
  checkMcp,
  checkVersions,
  clearCard,
  formatBytes,
  mapProfiles,
  pipelineStages,
  projectByKeys,
  stageFor,
  takesSessionRecords,
  writeCardHistory,
  type CheckItem,
  type CheckResult,
  type StagedWorkstream,
} from "./import.js";
import { usedSince } from "./lock.js";
import { branchHead, deleteBranch, dropRef, fetchBundleRefs, hasCommit, isAncestor, putBackIgnored, refreshFromRemote, restoreWork, setAsideIgnored, setBranch, verifyBundleRefs, workstreamRef } from "./repo-work.js";
import { contextHash } from "./workstream-export.js";

type Feature = typeof features.$inferSelect;
type Session = typeof projectSessions.$inferSelect;

const agent = z.object({ name: z.string().max(200), cli: z.string().max(40), model: z.string().max(200) });

export const workstreamCheckInput = z.object({
  plan: z.object({
    kind: z.literal("workstream"),
    sessionId: z.string().uuid(),
    featureId: z.string().uuid(),
    title: z.string().max(2000),
    refusal: z.string().max(2000).nullable().optional(),
    version: z.string().max(100).nullable(),
    migrations: z.number().int().min(0),
    format: z.number().int(),
    agent: agent.nullable(),
    profiles: z.array(z.object({ name: z.string().max(200), cli: z.string().max(40) })).max(200),
    stages: z.array(z.string().max(200)).max(200),
    mcpServers: z.array(z.string().max(200)).max(200),
    sessionRecord: z.boolean(),
    threads: z
      .array(
        z.object({
          featureId: z.string().uuid(),
          title: z.string().max(2000),
          finished: z.boolean(),
          agent: agent.nullable(),
          carriesBranch: z.boolean(),
        }),
      )
      .max(500),
    context: z.object({
      goal: z.string().max(64).nullable(),
      instructions: z.string().max(64).nullable(),
      memory: z.string().max(64).nullable(),
      links: z.number().int().min(0),
      files: z.array(z.object({ name: z.string().max(200), sizeBytes: z.number().min(0) })).max(100),
    }),
    repositories: z
      .array(
        z.object({
          name: z.string().max(64),
          key: z.string().max(500),
          bases: z.array(z.string().max(64)).max(500),
          cards: z.array(z.object({ featureId: z.string().uuid(), branch: z.string().max(200), head: z.string().max(64) })).max(500),
          bundleBytes: z.number().min(0),
          fullBundleBytes: z.number().min(0),
          dirtyFiles: z.number().int().min(0),
          ignored: z.array(z.string().max(200)).max(10).default([]),
        }),
      )
      .max(50),
  }),
  source: z.string().max(200).optional(),
  destination: z.string().max(200).optional(),
});
export type WorkstreamCheckInput = z.infer<typeof workstreamCheckInput>;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const blank = (s: string | null | undefined) => !s?.trim();

/** The project's shared context here, empty when nobody wrote any. */
function contextEmpty(row: typeof projectCoordinators.$inferSelect | null | undefined): boolean {
  return !row || (blank(row.goal) && blank(row.instructions) && blank(row.memory) && row.links.length === 0);
}

/** What this machine thinks of taking the workstream. Nothing is changed or locked. */
export async function checkWorkstream(ctx: AppContext, input: WorkstreamCheckInput): Promise<CheckResult> {
  const { plan } = input;
  const source = input.source?.trim() || "the other machine";
  const here = input.destination?.trim() || "this machine";
  const items: CheckItem[] = [];
  const refuse = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "refused", message });
  const warn = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "warning", message });
  const ok = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "ok", message });
  const result: CheckResult = { ok: false, projectId: null, projectMissing: false, fullBundle: [], bytes: 0, alreadyHere: false, replacesPointer: false, items };

  if (plan.refusal) refuse("card", plan.refusal);
  if (plan.format !== WORKSTREAM_FORMAT) {
    refuse("version", `Bento on ${here} reads moves in another format. Update Bento on ${plan.format > WORKSTREAM_FORMAT ? here : source}.`);
  }
  await checkVersions(ctx, plan, source, here, refuse);

  const [existing] = await ctx.db.select().from(projectSessions).where(eq(projectSessions.id, plan.sessionId)).limit(1);
  const cardIds = [plan.featureId, ...plan.threads.map((t) => t.featureId)];
  const existingCards = await ctx.db.select().from(features).where(inArray(features.id, cardIds));
  if (existing && !existing.movedTo) {
    refuse("card", `This workstream is already on ${here} and was never moved away, so it is left as it is.`);
  } else if (existing) {
    result.replacesPointer = true;
  }
  const settled = existingCards.find((c) => !c.movedTo);
  if (settled && !(existing && !existing.movedTo)) refuse("card", `${settled.title} is already on ${here} and was never moved away.`);

  const project = plan.repositories.length ? await projectByKeys(ctx, plan.repositories.map((r) => r.key)) : null;
  if (!project) {
    if (plan.repositories.length) {
      result.projectMissing = true;
      warn("project", `The project is not on ${here} yet, so it is cloned there first.`);
    } else {
      refuse("project", "The workstream has no repository to move.");
    }
  } else {
    result.projectId = project.projectId;
    ok("project", `The project is on ${here}.`);
    if ((existing && existing.projectId !== project.projectId) || existingCards.some((c) => c.projectId !== project.projectId)) {
      refuse("card", `This workstream's id belongs to another project on ${here}.`);
    }
    let dirty = 0;
    const ignored: string[] = [];
    for (const repo of plan.repositories) {
      const row = project.byKey.get(repo.key)!;
      let bytes = repo.bundleBytes;
      let missing = false;
      for (const base of repo.bases) {
        if (!(await hasCommit(row.localPath, base))) await refreshFromRemote(row.localPath);
        if (!(await hasCommit(row.localPath, base))) missing = true;
      }
      if (missing) {
        result.fullBundle.push(repo.name);
        bytes = repo.fullBundleBytes;
        warn("repository", `${row.name} on ${here} lacks a commit the branches start from, so its whole history travels (${formatBytes(bytes)}).`);
      } else {
        ok("repository", `${row.name} is on ${here}.`);
      }
      result.bytes += bytes;
      dirty += repo.dirtyFiles;
      for (const name of repo.ignored) if (!ignored.includes(name)) ignored.push(name);
      for (const card of repo.cards) {
        const there = await branchHead(row.localPath, card.branch);
        const pointer = existingCards.find((c) => c.id === card.featureId && c.movedTo && c.branchName === card.branch);
        if (there && there !== card.head && !pointer && !((await hasCommit(row.localPath, card.head)) && (await isAncestor(row.localPath, there, card.head)))) {
          refuse("branch", `${row.name} on ${here} has a branch named ${card.branch} with other commits. Rename or delete it there, then try again.`);
        }
      }
    }
    if (dirty > 0) ok("branch", `${plural(dirty, "uncommitted file travels", "uncommitted files travel")} as ${dirty === 1 ? "it is" : "they are"}.`);
    const left = ignoredSentence(ignored, source);
    if (left) warn("branch", left);
    const pipeline = await pipelineStages(ctx.db, project.projectId);
    const missing = plan.stages.filter((name) => !pipeline || !stageFor(pipeline.stages, { name }));
    if (missing.length) refuse("stage", `The pipeline on ${here} has no stage named ${missing.join(", ")}. Add it in Settings, Pipeline there, then try again.`);

    const [shared] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, project.projectId)).limit(1);
    const carried = plan.context.goal || plan.context.instructions || plan.context.memory || plan.context.links > 0;
    if (contextEmpty(shared)) {
      if (carried) ok("context", `The project's goal, instructions and memory come along, since ${here} has none yet.`);
    } else {
      const differ = [
        plan.context.goal !== contextHash(shared!.goal) ? "goal" : null,
        plan.context.instructions !== contextHash(shared!.instructions) ? "instructions" : null,
        plan.context.memory !== contextHash(shared!.memory) ? "memory" : null,
      ].filter((d): d is string => d !== null);
      if (differ.length) {
        const list = differ.length === 1 ? differ[0] : `${differ.slice(0, -1).join(", ")} and ${differ.at(-1)}`;
        warn("context", `${here} has its own project ${list}, which this workstream will use there.`);
      }
    }
    const names = new Set((await ctx.db.select({ name: projectFiles.name }).from(projectFiles).where(eq(projectFiles.projectId, project.projectId))).map((f) => f.name));
    const lacking = plan.context.files.filter((f) => !names.has(f.name));
    const room = Math.max(0, PROJECT_FILES_MAX - names.size);
    if (lacking.length > room) warn("context", `${here} has room for ${plural(room, "more project file", "more project files")}, so ${lacking.length - room} of this workstream's stay behind.`);
    else if (lacking.length) ok("context", `${plural(lacking.length, "project file is", "project files are")} copied to ${here}.`);
  }

  const working = plan.threads.filter((t) => !t.finished);
  const done = plan.threads.length - working.length;
  if (plan.threads.length) {
    ok("threads", `${plural(plan.threads.length, "thread moves", "threads move")} with the chat${done ? `, ${done} of them finished` : ""}.`);
  }
  const harnesses = new Set([...(plan.agent ? [plan.agent.cli] : []), ...working.flatMap((t) => (t.agent ? [t.agent.cli] : []))]);
  for (const cli of harnesses) await checkAgent(ctx, cli, here, { refuse, ok });
  if (plan.agent) {
    if (plan.sessionRecord && takesSessionRecords(ctx, plan.agent.cli)) ok("session", "The chat's agent session moves too, so it remembers the conversation.");
    else warn("session", `The chat's agent starts a new session on ${here}, given the conversation so far.`);
  }
  await checkMcp(ctx, plan.mcpServers, here, warn);
  await checkDisk(ctx, result.bytes, here, refuse);

  result.ok = !items.some((i) => i.status === "refused");
  return result;
}

export interface WorkstreamImportResult {
  kind: "workstream";
  sessionId: string;
  featureId: string;
  projectId: string;
  threads: number;
  alreadyHere: boolean;
  sessionMoved: boolean;
}

/**
 * Takes a workstream from another machine. Branches and worktrees go in first,
 * rows last in one transaction; a failure anywhere undoes what was done. A
 * workstream that left this machine and comes back replaces its pointers.
 */
export async function applyWorkstream(ctx: AppContext, staged: StagedWorkstream): Promise<WorkstreamImportResult> {
  const { manifest, rows } = staged;
  const migrations = await migrationStatus(ctx.pool).then((m) => m.applied, () => 0);
  if (migrations !== manifest.source.migrations) {
    throw new HandoffRefused("Bento's database differs between the two machines. Update the older one, then try again.", "VERSION_MISMATCH");
  }
  const threadCount = manifest.cards.length - 1;
  const [existing] = await ctx.db.select().from(projectSessions).where(eq(projectSessions.id, manifest.sessionId)).limit(1);
  if (existing && existing.handoffId === manifest.handoffId && !existing.movedTo) {
    return { kind: "workstream", sessionId: existing.id, featureId: existing.featureId, projectId: existing.projectId, threads: threadCount, alreadyHere: true, sessionMoved: false };
  }
  if (existing && !existing.movedTo) throw new HandoffRefused("This workstream is already on this machine.", "CARD_EXISTS");
  const existingCards = await ctx.db.select().from(features).where(inArray(features.id, manifest.cards));
  if (existingCards.some((c) => !c.movedTo)) throw new HandoffRefused("A card of this workstream is already on this machine.", "CARD_EXISTS");
  if (existing && existing.featureId !== manifest.featureId) throw new HandoffRefused("This workstream's chat is another card here.", "CARD_EXISTS");

  if (!manifest.repositories.length) throw new HandoffRefused("The workstream has no repository to move.", "PROJECT_MISSING");
  const project = await projectByKeys(ctx, manifest.repositories.map((r) => r.key));
  if (!project) throw new HandoffRefused("The project is not on this machine.", "PROJECT_MISSING");
  if ((existing && existing.projectId !== project.projectId) || existingCards.some((c) => c.projectId !== project.projectId)) {
    throw new HandoffRefused("This workstream's id belongs to another project here.", "CARD_EXISTS");
  }
  const [projectRow] = await ctx.db.select().from(projects).where(eq(projects.id, project.projectId));
  const pipeline = await pipelineStages(ctx.db, project.projectId);
  if (!pipeline || !projectRow) throw new HandoffRefused("The project here has no pipeline.", "PROJECT_MISSING");
  const stageMap = new Map<string, string>();
  for (const s of manifest.stages) {
    const found = stageFor(pipeline.stages, s);
    if (!found) throw new HandoffRefused(`The pipeline here has no stage named ${s.name}.`, "STAGE_MISSING");
    stageMap.set(s.id, found.id);
  }
  const repoRows = manifest.repositories.map((r) => ({ spec: r, row: project.byKey.get(r.key)! }));
  const workspaceRepos = repoRows.map(({ row }) => ({ name: row.name, localPath: row.localPath, defaultBranch: row.defaultBranch }));
  const byCard = new Map(rows.cards.map((c) => [c.feature.id, c]));
  const carried = repoRows[0]!.spec.branches.map((b) => b.featureId);

  const undo: (() => Promise<void>)[] = [];
  try {
    // What git ignores never left this machine, so it outlives a pointer's worktree.
    const kept = new Map<string, { keep: string; moved: string[] }>();
    for (const card of existingCards) {
      for (const repo of workspaceRepos) {
        const keep = `${ctx.worktrees.workspacePath(card.id)}.kept-${manifest.handoffId}-${repo.name}`;
        kept.set(`${card.id}/${repo.name}`, { keep, moved: await setAsideIgnored(ctx.worktrees.worktreePath(card.id, repo.name), keep) });
      }
      await ctx.worktrees.removeWorkspace(workspaceRepos, card.id);
    }
    for (const { spec, row } of repoRows) {
      const refs = spec.branches.map((b) => ({ branch: b.branch, head: b.head, workRef: workstreamRef(manifest.handoffId, b.featureId), work: b.work }));
      for (const ref of refs) {
        if (ref.branch === row.defaultBranch) throw new HandoffRefused(`A card cannot arrive on ${row.name}'s default branch.`, "HANDOFF_INVALID");
      }
      const file = staged.bundles.get(spec.name)!;
      await verifyBundleRefs(row.localPath, file, refs);
      await fetchBundleRefs(row.localPath, file, refs);
      for (const ref of refs) undo.push(() => dropRef(row.localPath, ref.workRef));
      for (const ref of refs) {
        const previous = await branchHead(row.localPath, ref.branch);
        const pointer = existingCards.some((c) => c.branchName === ref.branch);
        if (previous && previous !== ref.head && !pointer && !(await isAncestor(row.localPath, previous, ref.head))) {
          throw new HandoffRefused(`${row.name} here has a branch named ${ref.branch} with other commits.`, "BRANCH_DIVERGED");
        }
        if (previous !== ref.head) {
          await setBranch(row.localPath, ref.branch, ref.head, previous);
          undo.push(() => (previous ? setBranch(row.localPath, ref.branch, previous, ref.head) : deleteBranch(row.localPath, ref.branch)));
        }
      }
    }
    for (const featureId of carried) {
      undo.push(() => ctx.worktrees.removeWorkspace(workspaceRepos, featureId));
      const prepared = await ctx.worktrees.ensureAll(workspaceRepos, featureId, byCard.get(featureId)!.feature.branchName!);
      for (const { spec, row } of repoRows) {
        const branch = spec.branches.find((b) => b.featureId === featureId)!;
        const worktree = prepared.find((p) => p.name === row.name)!.worktreePath;
        await restoreWork(worktree, branch.work);
        const aside = kept.get(`${featureId}/${row.name}`);
        if (aside) await putBackIgnored(worktree, aside.keep, aside.moved);
        await dropRef(row.localPath, workstreamRef(manifest.handoffId, featureId));
      }
    }

    const placed = new Set<string>();
    for (const session of manifest.sessions) {
      const target = sessionFile(ctx, session.cli, session.sessionId, agentCwd(ctx, session.featureId, repoRows.map(({ row }) => row)));
      if (!target) continue;
      const before = await readFile(target).catch(() => null);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, staged.sessions.get(session.sessionId)!, { mode: 0o600 });
      undo.push(() => (before ? writeFile(target, before, { mode: 0o600 }) : rm(target, { force: true })));
      placed.add(session.sessionId);
    }

    const keys: string[] = [];
    undo.push(async () => {
      if (ctx.artifacts) await ctx.artifacts.remove(keys.filter((k) => !stale.includes(k)));
    });
    const stale: string[] = [];
    for (const card of rows.cards) {
      for (const artifact of card.artifacts.filter((a) => a.stored)) {
        if (!ctx.artifacts) throw new HandoffRefused("This machine has no artifact storage for the workstream's files.", "NO_ARTIFACT_STORE");
        const key = artifactStorageKey(projectRow.organizationId, { featureId: card.feature.id }, artifact.runId, artifact.id);
        await ctx.artifacts.put(key, staged.artifacts.get(artifact.id)!, artifact.mime);
        keys.push(key);
      }
    }

    // Copied only where this project lacks a file of the name, up to its limit.
    const haveNames = new Set((await ctx.db.select({ name: projectFiles.name }).from(projectFiles).where(eq(projectFiles.projectId, project.projectId))).map((f) => f.name));
    const newFiles: { id: string; name: string; mime: string; sizeBytes: number; storageKey: string }[] = [];
    for (const file of manifest.files) {
      if (haveNames.has(file.name) || haveNames.size + newFiles.length >= PROJECT_FILES_MAX || !ctx.artifacts) continue;
      const id = randomUUID();
      const storageKey = projectFileKey(projectRow.organizationId, project.projectId, id);
      await ctx.artifacts.put(storageKey, staged.files.get(file.id)!, file.mime);
      keys.push(storageKey);
      newFiles.push({ id, name: file.name, mime: file.mime, sizeBytes: file.size, storageKey });
    }

    await ctx.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      if (existing) {
        const [locked] = await db.select().from(projectSessions).where(eq(projectSessions.id, existing.id)).for("update");
        if (!locked?.movedTo) throw new HandoffRefused("This workstream changed here while it was arriving.", "CARD_EXISTS");
      }
      if (existingCards.length) {
        const locked = await db.select().from(features).where(inArray(features.id, existingCards.map((c) => c.id))).orderBy(asc(features.id)).for("update");
        if (locked.some((c) => !c.movedTo)) throw new HandoffRefused("This workstream changed here while it was arriving.", "CARD_EXISTS");
        const old = await db.select({ key: runArtifacts.storageKey }).from(runArtifacts).where(inArray(runArtifacts.featureId, existingCards.map((c) => c.id)));
        for (const row of old) if (row.key && !keys.includes(row.key)) stale.push(row.key);
        for (const card of existingCards) await clearCard(db, card.id);
      }
      const profileMap = await mapProfiles(ctx, db, manifest.profiles, projectRow.organizationId);
      const shared = await ensureCoordinator(db, project.projectId);
      if (contextEmpty(shared)) {
        const p = rows.project;
        await db
          .update(projectCoordinators)
          .set({ goal: p.goal, links: p.links, instructions: p.instructions, memory: p.memory, updatedAt: new Date() })
          .where(eq(projectCoordinators.id, shared.id));
      }
      if (!shared.threadProfileId && rows.project.threadProfileId) {
        await db.update(projectCoordinators).set({ threadProfileId: profileMap.get(rows.project.threadProfileId)! }).where(eq(projectCoordinators.id, shared.id));
      }

      const cardValues = (card: WorkstreamCardRows) => {
        const f = card.feature;
        return {
          projectId: project.projectId,
          pipelineId: pipeline.pipeline.id,
          title: f.title,
          description: f.description,
          status: f.status,
          currentStageId: f.currentStageId ? stageMap.get(f.currentStageId)! : null,
          boardPosition: f.boardPosition,
          branchName: f.branchName,
          prNumber: f.prNumber,
          pushedHeads: f.pushedHeads,
          parentId: null,
          standalone: f.standalone,
          kind: f.kind,
          coordinatorId: f.thread ? shared.id : null,
          coordinatorTold: {},
          movingSince: null,
          movedTo: null,
          movedAt: null,
          handoffId: manifest.handoffId,
          createdAt: new Date(f.createdAt),
          updatedAt: new Date(f.updatedAt),
        };
      };
      const writeCard = async (card: WorkstreamCardRows, projectSessionId: string | null) => {
        const values = { ...cardValues(card), projectSessionId };
        if (existingCards.some((c) => c.id === card.feature.id)) await db.update(features).set(values).where(eq(features.id, card.feature.id));
        else await db.insert(features).values({ id: card.feature.id, ...values });
      };

      const coordinatorCard = byCard.get(manifest.featureId)!;
      await writeCard(coordinatorCard, null);
      const s = rows.session;
      // A session record that did not come is replaced the way a rollover replaces it: the next run starts fresh, and the summary is used only if it was written for the session it replaces.
      const sessionValues = {
        projectId: project.projectId,
        featureId: s.featureId,
        coordinatorProfileId: s.coordinatorProfileId ? profileMap.get(s.coordinatorProfileId)! : null,
        unattendedTurns: s.unattendedTurns,
        sessionSince: s.sessionSince ? new Date(s.sessionSince) : null,
        summary: s.summary,
        summaryAt: s.summaryAt ? new Date(s.summaryAt) : null,
        movedTo: null,
        movedAt: null,
        handoffId: manifest.handoffId,
        arrivedAt: new Date(),
        createdAt: new Date(s.createdAt),
        updatedAt: new Date(s.updatedAt),
      };
      if (existing) await db.update(projectSessions).set(sessionValues).where(eq(projectSessions.id, s.id));
      else await db.insert(projectSessions).values({ id: s.id, ...sessionValues });
      for (const card of rows.cards) if (card.feature.id !== manifest.featureId) await writeCard(card, s.id);

      for (const card of rows.cards) {
        await writeCardHistory(ctx, db, card, { stageMap, profileMap, placed, organizationId: projectRow.organizationId, repoIds: new Map(repoRows.map(({ spec, row }) => [spec.name, row.id])) });
        const told = card.feature.coordinatorTold;
        const [line] = told.event
          ? await db
              .select({ id: runEvents.id })
              .from(runEvents)
              .where(and(eq(runEvents.runId, told.event.runId), eq(runEvents.seq, told.event.seq)))
              .limit(1)
          : [];
        const coordinatorTold = {
          ...(line ? { eventId: line.id } : {}),
          ...(told.runId ? { runId: told.runId } : {}),
          ...(told.questionId ? { questionId: told.questionId } : {}),
        };
        if (Object.keys(coordinatorTold).length) await db.update(features).set({ coordinatorTold }).where(eq(features.id, card.feature.id));
      }
      if (newFiles.length) {
        await db.insert(projectFiles).values(newFiles.map((f) => ({ ...f, projectId: project.projectId })));
      }
    });
    if (stale.length && ctx.artifacts) await ctx.artifacts.remove(stale).catch(() => {});
    const coordinatorRuns = byCard.get(manifest.featureId)!.runs;
    const latestSession = [...coordinatorRuns].reverse().find((r) => r.cliSessionId)?.cliSessionId;
    return {
      kind: "workstream",
      sessionId: manifest.sessionId,
      featureId: manifest.featureId,
      projectId: project.projectId,
      threads: threadCount,
      alreadyHere: false,
      sessionMoved: Boolean(latestSession && placed.has(latestSession)),
    };
  } catch (err) {
    for (const step of undo.reverse()) await step().catch((e: unknown) => console.warn("could not undo part of a failed move:", e));
    throw err;
  }
}

/**
 * Gives a workstream that just arrived back to the machine it came from, when
 * that machine kept it after all: the copy here turns into pointers, which a
 * later move replaces. Refused once anything here used it.
 */
export async function discardWorkstream(
  ctx: AppContext,
  input: { sessionId: string; handoffId: string; source: string },
): Promise<"discarded" | "unknown" | "used"> {
  return ctx.db.transaction(async (tx) => {
    const db = tx as unknown as Db;
    const [session] = await db.select().from(projectSessions).where(eq(projectSessions.id, input.sessionId)).for("update");
    if (!session || session.handoffId !== input.handoffId || session.movedTo || !session.arrivedAt) return "unknown";
    const cards = await workstreamRowsFor(db, session);
    for (const card of cards) if (await usedSince(db, card.id, session.arrivedAt)) return "used";
    const now = new Date();
    await db.update(projectSessions).set({ movedTo: input.source, movedAt: now }).where(eq(projectSessions.id, session.id));
    if (cards.length) await db.update(features).set({ movedTo: input.source, movedAt: now, movingSince: null }).where(inArray(features.id, cards.map((c) => c.id)));
    return "discarded";
  });
}

async function workstreamRowsFor(db: Db, session: Session): Promise<Feature[]> {
  return db
    .select()
    .from(features)
    .where(or(eq(features.projectSessionId, session.id), eq(features.id, session.featureId)))
    .orderBy(asc(features.id))
    .for("update");
}
