import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import {
  agentProfiles,
  agentRuns,
  featureMessages,
  features,
  mcpRunGrants,
  mcpServers,
  migrationStatus,
  projectCoordinators,
  projectFiles,
  projectSessions,
  runArtifacts,
  runEvents,
  type Db,
} from "@bento/db";
import type { AppContext } from "../context.js";
import { latestConversationRun } from "../orchestrator/stage-agent.js";
import {
  WORKSTREAM_FORMAT,
  type WorkstreamCardRows,
  type WorkstreamManifest,
  type WorkstreamRows,
} from "./archive.js";
import {
  agentCwd,
  archiveStream,
  cardRepositories,
  cardRows,
  dirtyCount,
  IGNORED_NAMES_SHOWN,
  ignoredNames,
  exists,
  keyOf,
  referencedStages,
  sessionFile,
  type Entry,
  type HandoffPlan,
} from "./export.js";
import { branchBase, branchHead, bundleEstimate, createBundleOf, dropRef, snapshotWorkAt, workstreamRef } from "./repo-work.js";

type Feature = typeof features.$inferSelect;
type Session = typeof projectSessions.$inferSelect;

export interface WorkstreamThread {
  featureId: string;
  title: string;
  status: string;
  finished: boolean;
  working: boolean;
  agent: { name: string; cli: string; model: string } | null;
  /** Its branch and uncommitted files travel; a finished thread with no worktree travels as history only. */
  carriesBranch: boolean;
}

/**
 * What the destination's check needs about a workstream. Shaped as a card's
 * plan too, with the chat's card in the card's place, so a server that knows
 * only cards reads it and refuses it by its format.
 */
export interface WorkstreamPlan extends Omit<HandoffPlan, "repositories"> {
  kind: "workstream";
  sessionId: string;
  /** The first card whose agent is mid turn, by its title. */
  workingThread: string | null;
  threads: WorkstreamThread[];
  /** The project's shared context, as hashes: enough to say whether the destination's differs. */
  context: { goal: string | null; instructions: string | null; memory: string | null; links: number; files: { name: string; sizeBytes: number }[] };
  repositories: (HandoffPlan["repositories"][number] & {
    bases: string[];
    cards: { featureId: string; branch: string; head: string }[];
  })[];
}

const finished = (f: Pick<Feature, "status">) => f.status === "done" || f.status === "cancelled";

export function contextHash(text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed ? createHash("sha256").update(trimmed).digest("hex").slice(0, 16) : null;
}

/** The chat's card first, then its threads oldest first. Pointers included: the caller decides. */
export async function workstreamCards(db: Db, session: Pick<Session, "id" | "featureId">): Promise<Feature[]> {
  const [coordinator] = await db.select().from(features).where(eq(features.id, session.featureId));
  const threads = await db.select().from(features).where(eq(features.projectSessionId, session.id)).orderBy(asc(features.createdAt), asc(features.id));
  return [...(coordinator ? [coordinator] : []), ...threads.filter((t) => t.id !== session.featureId)];
}

/** Why this workstream cannot go to another machine, or null. */
export function workstreamRefusal(ctx: AppContext, session: Session, cards: Feature[], project: { executor: string }): string | null {
  if (session.movedTo) return `This workstream is already on ${session.movedTo}.`;
  if (cards[0]?.id !== session.featureId) return "This workstream's chat is missing, so it cannot move.";
  const moved = cards.find((c) => c.movedTo);
  if (moved) return `${moved.title} is already on ${moved.movedTo}, so this workstream cannot move as a whole.`;
  if (project.executor !== "server") return "This project's runs are held for a runner, so its workstreams cannot move.";
  if (ctx.drivers.default.workspace !== "host") {
    return "This server keeps its checkouts inside hosted sandboxes, so a workstream cannot be moved from here.";
  }
  return null;
}

/** Cards whose branch travels: every unfinished one, and a finished one whose worktree is still here. */
async function carriesBranch(ctx: AppContext, card: Feature): Promise<boolean> {
  if (!card.branchName) return false;
  if (!finished(card)) return true;
  return exists(ctx.worktrees.workspacePath(card.id));
}

export async function workstreamPlan(
  ctx: AppContext,
  session: Session,
  cards: Feature[],
  project: { executor: string; id: string },
  working: (featureId: string) => Promise<boolean>,
): Promise<WorkstreamPlan> {
  const coordinator = cards[0]!;
  const ids = cards.map((c) => c.id);
  const runs = await ctx.db.select().from(agentRuns).where(inArray(agentRuns.featureId, ids));
  const profileIds = [...new Set([...runs.map((r) => r.agentProfileId), ...(session.coordinatorProfileId ? [session.coordinatorProfileId] : [])])];
  const profiles = profileIds.length ? await ctx.db.select().from(agentProfiles).where(inArray(agentProfiles.id, profileIds)) : [];
  const stageRows = new Map<string, { id: string; name: string; slug: string }>();
  for (const card of cards) {
    for (const s of await referencedStages(ctx, card, runs.filter((r) => r.featureId === card.id))) stageRows.set(s.id, s);
  }
  const grants = runs.length
    ? await ctx.db.select({ serverIds: mcpRunGrants.serverIds }).from(mcpRunGrants).where(inArray(mcpRunGrants.runId, runs.map((r) => r.id)))
    : [];
  const serverIds = [...new Set(grants.flatMap((g) => g.serverIds))];
  const servers = serverIds.length ? await ctx.db.select({ name: mcpServers.name }).from(mcpServers).where(inArray(mcpServers.id, serverIds)) : [];
  const migrations = await migrationStatus(ctx.pool).then((m) => m.applied, () => 0);
  const repos = await cardRepositories(ctx, project.id);

  const agentOf = async (card: Feature) => {
    const latest = await latestConversationRun(ctx.db, card.id);
    const profile = latest ? profiles.find((p) => p.id === latest.agentProfileId) : undefined;
    return { latest, profile };
  };

  let refusal = workstreamRefusal(ctx, session, cards, project);
  const threads: WorkstreamThread[] = [];
  let workingThread: string | null = null;
  const carrying: Feature[] = [];
  for (const card of cards) {
    const busy = await working(card.id);
    if (busy && !workingThread) workingThread = card.id === coordinator.id ? "the chat" : card.title;
    if (await carriesBranch(ctx, card)) carrying.push(card);
    if (card.id === coordinator.id) continue;
    const { profile } = await agentOf(card);
    threads.push({
      featureId: card.id,
      title: card.title,
      status: card.status,
      finished: finished(card),
      working: busy,
      agent: profile ? { name: profile.name, cli: profile.cli, model: profile.model } : null,
      carriesBranch: carrying.includes(card),
    });
  }

  const planned: WorkstreamPlan["repositories"] = [];
  if (!refusal) {
    for (const repo of repos) {
      const key = await keyOf(repo);
      if (!key) {
        refusal = `${repo.name} has no git remote, so the machine cannot tell which repository it is. Add a remote, then try again.`;
        break;
      }
      const entry: WorkstreamPlan["repositories"][number] = {
        name: repo.name,
        key,
        branch: coordinator.branchName ?? "",
        head: "",
        base: null,
        bundleBytes: 0,
        fullBundleBytes: 0,
        dirtyFiles: 0,
        ignored: [] as string[],
        bases: [],
        cards: [],
      };
      for (const card of carrying) {
        const branch = card.branchName!;
        const worktree = ctx.worktrees.worktreePath(card.id, repo.name);
        const checkedOut = await exists(worktree);
        const head = checkedOut
          ? ((await branchHead(worktree, branch)) ?? (await branchHead(repo.localPath, branch)))
          : await branchHead(repo.localPath, branch);
        const tip = head ?? (await branchHead(repo.localPath, repo.defaultBranch));
        if (!tip) {
          refusal = `${repo.name} has neither the branch of ${card.title} nor ${repo.defaultBranch}.`;
          break;
        }
        const base = checkedOut ? await branchBase(worktree, repo.defaultBranch) : tip;
        if (base && !entry.bases.includes(base)) entry.bases.push(base);
        entry.cards.push({ featureId: card.id, branch, head: tip });
        if (checkedOut) {
          entry.bundleBytes += await bundleEstimate(worktree, base);
          entry.fullBundleBytes = Math.max(entry.fullBundleBytes, await bundleEstimate(worktree, null));
          entry.dirtyFiles += await dirtyCount(worktree);
          for (const name of await ignoredNames(worktree)) {
            if (!entry.ignored.includes(name) && entry.ignored.length <= IGNORED_NAMES_SHOWN) entry.ignored.push(name);
          }
        }
        if (card.id === coordinator.id) {
          entry.head = tip;
          entry.base = base;
        }
      }
      if (refusal) break;
      entry.head ||= entry.cards[0]?.head ?? "";
      entry.base ??= entry.bases[0] ?? null;
      planned.push(entry);
    }
  }

  const { latest, profile } = await agentOf(coordinator);
  const cwd = agentCwd(ctx, coordinator.id, repos);
  const file = latest?.cliSessionId && profile ? sessionFile(ctx, profile.cli, latest.cliSessionId, cwd) : null;
  const [shared] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, project.id)).limit(1);
  const files = await ctx.db.select({ name: projectFiles.name, sizeBytes: projectFiles.sizeBytes }).from(projectFiles).where(eq(projectFiles.projectId, project.id));
  return {
    kind: "workstream",
    sessionId: session.id,
    featureId: coordinator.id,
    title: coordinator.title,
    standalone: true,
    status: coordinator.status,
    stage: null,
    refusal,
    agentWorking: workingThread !== null,
    workingThread,
    version: ctx.version ?? null,
    migrations,
    format: WORKSTREAM_FORMAT,
    agent: profile ? { name: profile.name, cli: profile.cli, model: profile.model } : null,
    profiles: profiles.map((p) => ({ name: p.name, cli: p.cli })),
    stages: [...stageRows.values()].map((s) => s.name),
    mcpServers: servers.map((s) => s.name),
    sessionRecord: file ? await exists(file) : false,
    turns: runs.filter((r) => r.featureId === coordinator.id && r.role !== "judge").length,
    threads,
    context: {
      goal: contextHash(shared?.goal),
      instructions: contextHash(shared?.instructions),
      memory: contextHash(shared?.memory),
      links: shared?.links.length ?? 0,
      files,
    },
    repositories: planned,
  };
}

/** The newest line a thread's coordinator was told about, by run and line, since event ids are each server's own. */
async function toldEvent(db: Db, featureId: string, eventId: number | undefined): Promise<{ runId: string; seq: number } | null> {
  if (!eventId) return null;
  const [row] = await db
    .select({ runId: runEvents.runId, seq: runEvents.seq })
    .from(runEvents)
    .innerJoin(agentRuns, eq(agentRuns.id, runEvents.runId))
    .where(and(eq(agentRuns.featureId, featureId), lte(runEvents.id, eventId)))
    .orderBy(desc(runEvents.id))
    .limit(1);
  return row ?? null;
}

async function workstreamCardRows(ctx: AppContext, card: Feature): Promise<WorkstreamCardRows> {
  const base = await cardRows(ctx, card);
  const sources = await ctx.db
    .select({ id: featureMessages.id, source: featureMessages.sourceFeatureId })
    .from(featureMessages)
    .where(and(eq(featureMessages.featureId, card.id), isNotNull(featureMessages.sourceFeatureId)));
  const sourceOf = new Map(sources.map((m) => [m.id, m.source]));
  const told = card.coordinatorTold ?? {};
  return {
    ...base,
    feature: {
      ...base.feature,
      kind: card.kind,
      thread: card.coordinatorId !== null,
      projectSessionId: card.projectSessionId,
      coordinatorTold: {
        event: await toldEvent(ctx.db, card.id, told.eventId),
        ...(told.runId ? { runId: told.runId } : {}),
        ...(told.questionId ? { questionId: told.questionId } : {}),
      },
    },
    messages: base.messages.map((m) => ({ ...m, sourceFeatureId: sourceOf.get(m.id) ?? null })),
  };
}

export interface PreparedWorkstreamExport {
  manifest: WorkstreamManifest;
  stream: ReadableStream<Uint8Array>;
}

/**
 * Builds the archive for a workstream whose cards are all locked for this
 * move: one bundle per repository with every travelling card's branch and its
 * own work ref, every card's rows, the files Bento stored for them, and the
 * project's reference files.
 */
export async function prepareWorkstreamExport(
  ctx: AppContext,
  session: Session,
  cards: Feature[],
  options: { handoffId: string; fullBundle: ReadonlySet<string>; label: string | null },
): Promise<PreparedWorkstreamExport> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bento-handoff-out-"));
  const coordinator = cards[0]!;
  const repos = await cardRepositories(ctx, coordinator.projectId);
  const refs: { repo: string; ref: string }[] = [];
  const cleanup = async () => {
    for (const { repo, ref } of refs) await dropRef(repo, ref);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const entries: Entry[] = [];
    const carrying: Feature[] = [];
    for (const card of cards) if (await carriesBranch(ctx, card)) carrying.push(card);
    const manifestRepos: WorkstreamManifest["repositories"] = repos.map(() => ({ name: "", key: "", bases: [], branches: [] }));
    const keys = await Promise.all(repos.map((r) => keyOf(r)));
    repos.forEach((repo, i) => {
      if (!keys[i]) throw new Error(`${repo.name} has no git remote.`);
      manifestRepos[i]!.name = repo.name;
      manifestRepos[i]!.key = keys[i]!;
    });
    const wholeHistory = new Set<string>();
    for (const card of carrying) {
      const prepared = await ctx.worktrees.ensureAll(
        repos.map((r) => ({ name: r.name, localPath: r.localPath, defaultBranch: r.defaultBranch })),
        card.id,
        card.branchName!,
      );
      for (const [i, repo] of repos.entries()) {
        const worktree = prepared.find((p) => p.name === repo.name)!.worktreePath;
        const ref = workstreamRef(options.handoffId, card.id);
        refs.push({ repo: repo.localPath, ref });
        const snapshot = await snapshotWorkAt(worktree, ref);
        const base = await branchBase(worktree, repo.defaultBranch);
        const entry = manifestRepos[i]!;
        if (!base || options.fullBundle.has(repo.name)) wholeHistory.add(repo.name);
        else if (!entry.bases.includes(base)) entry.bases.push(base);
        entry.branches.push({ featureId: card.id, branch: card.branchName!, head: snapshot.head, work: snapshot.work, dirtyFiles: snapshot.dirtyFiles });
      }
    }
    for (const [i, repo] of repos.entries()) {
      const entry = manifestRepos[i]!;
      if (entry.branches.length === 0) continue;
      if (wholeHistory.has(repo.name)) entry.bases = [];
      const file = path.join(dir, `${i}.bundle`);
      await createBundleOf(
        repo.localPath,
        file,
        entry.branches.flatMap((b) => [`refs/heads/${b.branch}`, workstreamRef(options.handoffId, b.featureId)]),
        entry.bases,
      );
      entries.push({ header: { name: "bundle", repository: repo.name, size: (await stat(file)).size }, file });
    }

    const cardRowList: WorkstreamCardRows[] = [];
    for (const card of cards) cardRowList.push(await workstreamCardRows(ctx, card));
    const allRuns = cardRowList.flatMap((c) => c.runs);
    const [shared] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, coordinator.projectId)).limit(1);
    const profileIds = [
      ...new Set([
        ...allRuns.map((r) => r.agentProfileId),
        ...(session.coordinatorProfileId ? [session.coordinatorProfileId] : []),
        ...(shared?.threadProfileId ? [shared.threadProfileId] : []),
      ]),
    ];
    const profiles = profileIds.length ? await ctx.db.select().from(agentProfiles).where(inArray(agentProfiles.id, profileIds)) : [];
    const stageRows = new Map<string, { id: string; name: string; slug: string }>();
    for (const card of cards) {
      for (const s of await referencedStages(ctx, card, allRuns.filter((r) => r.featureId === card.id))) stageRows.set(s.id, s);
    }

    const artifactIds: string[] = [];
    for (const card of cardRowList) {
      for (const row of card.artifacts) {
        if (!row.stored) continue;
        const [stored] = await ctx.db.select({ key: runArtifacts.storageKey }).from(runArtifacts).where(eq(runArtifacts.id, row.id));
        const bytes = stored?.key && ctx.artifacts ? await ctx.artifacts.get(stored.key) : null;
        if (!bytes) {
          row.stored = false;
          row.content = "This file was no longer in the artifact store when the workstream moved.";
          row.kind = "file";
          continue;
        }
        artifactIds.push(row.id);
        entries.push({ header: { name: "artifact", id: row.id, size: bytes.byteLength }, bytes });
      }
    }

    const sessions: WorkstreamManifest["sessions"] = [];
    const seen = new Set<string>();
    for (const card of cardRowList) {
      const cwd = agentCwd(ctx, card.feature.id, repos);
      for (const run of [...card.runs].reverse()) {
        if (!run.cliSessionId || seen.has(run.cliSessionId)) continue;
        seen.add(run.cliSessionId);
        const profile = profiles.find((p) => p.id === run.agentProfileId);
        const file = profile ? sessionFile(ctx, profile.cli, run.cliSessionId, cwd) : null;
        if (!file || !(await exists(file))) continue;
        const bytes = await readFile(file);
        if (bytes.byteLength === 0) continue;
        sessions.push({ featureId: card.feature.id, sessionId: run.cliSessionId, cli: profile!.cli, cwd });
        entries.push({ header: { name: "session", sessionId: run.cliSessionId, size: bytes.byteLength }, bytes });
      }
    }

    const files: WorkstreamManifest["files"] = [];
    for (const file of await ctx.db.select().from(projectFiles).where(eq(projectFiles.projectId, coordinator.projectId)).orderBy(asc(projectFiles.createdAt))) {
      const bytes = ctx.artifacts ? await ctx.artifacts.get(file.storageKey) : null;
      if (!bytes) continue;
      files.push({ id: file.id, name: file.name, mime: file.mime, size: bytes.byteLength });
      entries.push({ header: { name: "file", id: file.id, size: bytes.byteLength }, bytes });
    }

    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const rows: WorkstreamRows = {
      session: {
        id: session.id,
        featureId: session.featureId,
        coordinatorProfileId: session.coordinatorProfileId,
        unattendedTurns: session.unattendedTurns,
        sessionSince: iso(session.sessionSince),
        summary: session.summary,
        summaryAt: iso(session.summaryAt),
        createdAt: session.createdAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
      },
      project: {
        goal: shared?.goal ?? null,
        links: shared?.links ?? [],
        instructions: shared?.instructions ?? null,
        memory: shared?.memory ?? null,
        threadProfileId: shared?.threadProfileId ?? null,
        maxThreads: shared?.maxThreads ?? 10,
      },
      cards: cardRowList,
    };
    const manifest: WorkstreamManifest = {
      format: WORKSTREAM_FORMAT,
      kind: "workstream",
      handoffId: options.handoffId,
      sessionId: session.id,
      featureId: coordinator.id,
      cards: cards.map((c) => c.id),
      createdAt: new Date().toISOString(),
      source: {
        version: ctx.version ?? null,
        migrations: await migrationStatus(ctx.pool).then((m) => m.applied, () => 0),
        label: options.label,
      },
      repositories: manifestRepos.filter((r) => r.branches.length > 0),
      profiles: profiles.map((p) => ({
        id: p.id,
        name: p.name,
        cli: p.cli,
        model: p.model,
        skill: p.skill,
        permissionPreset: p.permissionPreset,
        extraArgs: p.extraArgs,
      })),
      stages: [...stageRows.values()],
      sessions,
      artifacts: artifactIds,
      files,
    };

    const encoder = new TextEncoder();
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    const rowBytes = encoder.encode(JSON.stringify(rows));
    const all: Entry[] = [
      { header: { name: "manifest", size: manifestBytes.byteLength }, bytes: manifestBytes },
      { header: { name: "rows", size: rowBytes.byteLength }, bytes: rowBytes },
      ...entries,
      { header: { name: "end" }, bytes: new Uint8Array(0) },
    ];
    const ids = cards.map((c) => c.id);
    const renew = async () => {
      await ctx.db
        .update(features)
        .set({ movingSince: new Date() })
        .where(and(inArray(features.id, ids), eq(features.handoffId, options.handoffId), isNotNull(features.movingSince), isNull(features.movedTo)));
    };
    return { manifest, stream: archiveStream(renew, all, cleanup) };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
