import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  agentProfiles,
  agentRuns,
  featureEvents,
  featureMessages,
  featurePullRequests,
  features,
  gateChecks,
  mcpRunGrants,
  mcpServers,
  migrationStatus,
  pullRequestUpdates,
  repositories,
  runArtifacts,
  runEvents,
  runQuestions,
  stages,
} from "@bento/db";
import { getAdapter } from "@bento/agents";
import { agentCli } from "@bento/core";
import type { AppContext } from "../context.js";
import { firstRemoteUrl } from "../orchestrator/repo-remote.js";
import { latestConversationRun } from "../orchestrator/stage-agent.js";
import { isCoordinatorCard } from "../orchestrator/project-chat.js";
import { repositoryKey } from "../repository-identity.js";
import {
  HANDOFF_FORMAT,
  HANDOFF_MAGIC,
  SESSION_ID,
  headerLine,
  type EntryHeader,
  type HandoffRows,
  type Manifest,
} from "./archive.js";
import { MOVE_LOCK_MS } from "./lock.js";
import { branchBase, branchHead, bundleEstimate, createBundle, dropHandoffRef, snapshotWork } from "./repo-work.js";

type Feature = typeof features.$inferSelect;
type Repository = typeof repositories.$inferSelect;

/** What the destination's check needs to know, read without changing anything. */
export interface HandoffPlan {
  featureId: string;
  title: string;
  standalone: boolean;
  status: string;
  stage: string | null;
  /** Set when this card cannot move at all, with what to do. */
  refusal: string | null;
  agentWorking: boolean;
  version: string | null;
  migrations: number;
  format: number;
  /** The agent the next run continues with. */
  agent: { name: string; cli: string; model: string } | null;
  profiles: { name: string; cli: string }[];
  stages: string[];
  mcpServers: string[];
  /** The next run's session record can travel. */
  sessionRecord: boolean;
  /** Runs in the conversation, for the person's sake. */
  turns: number;
  repositories: {
    name: string;
    key: string;
    branch: string;
    head: string;
    base: string | null;
    bundleBytes: number;
    fullBundleBytes: number;
    dirtyFiles: number;
    /** Files and folders git ignores, which stay behind: a few names for the person. */
    ignored: string[];
  }[];
}

export const AGENT_WORKING = "AGENT_WORKING";

/** Why this card cannot go to another machine, or null. */
export function cardRefusal(ctx: AppContext, feature: Feature, project: { executor: string }): string | null {
  if (isCoordinatorCard(feature)) return "A workstream's chat moves with its workstream. Move the workstream from the Workstreams page.";
  if (feature.projectSessionId) return "A workstream's thread moves with its workstream. Move the workstream from the Workstreams page.";
  if (feature.movedTo) return `This card is already on ${feature.movedTo}.`;
  if (project.executor !== "server") return "This project's runs are held for a runner, so its cards cannot move.";
  if (ctx.drivers.default.workspace !== "host") {
    return "This server keeps its checkouts inside hosted sandboxes, so a card cannot be moved from here.";
  }
  return null;
}

export async function keyOf(repo: Repository): Promise<string | null> {
  const remote = (await firstRemoteUrl(repo.localPath)) ?? repo.repoUrl;
  return remote ? repositoryKey(remote) : null;
}

/** The directory the card's agent ran in on this machine: the workspace, or its one repository. */
export function agentCwd(ctx: AppContext, featureId: string, repos: { name: string }[]): string {
  return repos.length === 1 ? ctx.worktrees.worktreePath(featureId, repos[0]!.name) : ctx.worktrees.workspacePath(featureId);
}

export async function exists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false,
  );
}

/** The host file holding a session's record, when this driver and this tool leave it on the host. */
export function sessionFile(ctx: AppContext, cli: string, sessionId: string, cwd: string): string | null {
  if (ctx.drivers.default.provider !== "local-process") return null;
  const parsed = agentCli.safeParse(cli);
  if (!parsed.success || !SESSION_ID.test(sessionId)) return null;
  const recovery = getAdapter(parsed.data).sessionRecovery;
  return recovery?.hostLogPath ? recovery.hostLogPath(sessionId, cwd, os.homedir()) : null;
}

export async function cardRepositories(ctx: AppContext, projectId: string): Promise<Repository[]> {
  return ctx.db.select().from(repositories).where(eq(repositories.projectId, projectId)).orderBy(asc(repositories.position));
}

export async function referencedStages(ctx: AppContext, feature: Feature, runs: { stageId: string | null }[]) {
  const ids = new Set<string>();
  if (feature.currentStageId) ids.add(feature.currentStageId);
  for (const run of runs) if (run.stageId) ids.add(run.stageId);
  const events = await ctx.db
    .select({ from: featureEvents.fromStageId, to: featureEvents.toStageId })
    .from(featureEvents)
    .where(eq(featureEvents.featureId, feature.id));
  for (const event of events) for (const id of [event.from, event.to]) if (id) ids.add(id);
  const checks = await ctx.db.select({ stageId: gateChecks.stageId }).from(gateChecks).where(eq(gateChecks.featureId, feature.id));
  for (const check of checks) ids.add(check.stageId);
  if (ids.size === 0) return [];
  return ctx.db.select({ id: stages.id, name: stages.name, slug: stages.slug }).from(stages).where(inArray(stages.id, [...ids]));
}

export async function handoffPlan(ctx: AppContext, feature: Feature, project: { executor: string }, agentWorking: boolean): Promise<HandoffPlan> {
  const runs = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, feature.id));
  const profileIds = [...new Set(runs.map((r) => r.agentProfileId))];
  const profiles = profileIds.length
    ? await ctx.db.select().from(agentProfiles).where(inArray(agentProfiles.id, profileIds))
    : [];
  const stageRows = await referencedStages(ctx, feature, runs);
  const current = stageRows.find((s) => s.id === feature.currentStageId);
  const latest = await latestConversationRun(ctx.db, feature.id);
  const latestProfile = latest ? profiles.find((p) => p.id === latest.agentProfileId) : undefined;
  const grants = runs.length
    ? await ctx.db.select({ serverIds: mcpRunGrants.serverIds }).from(mcpRunGrants).where(inArray(mcpRunGrants.runId, runs.map((r) => r.id)))
    : [];
  const serverIds = [...new Set(grants.flatMap((g) => g.serverIds))];
  const servers = serverIds.length
    ? await ctx.db.select({ name: mcpServers.name }).from(mcpServers).where(inArray(mcpServers.id, serverIds))
    : [];
  const migrations = await migrationStatus(ctx.pool).then((m) => m.applied, () => 0);

  let refusal = cardRefusal(ctx, feature, project);
  const repos = await cardRepositories(ctx, feature.projectId);
  const planned: HandoffPlan["repositories"] = [];
  if (!refusal && feature.branchName) {
    for (const repo of repos) {
      const key = await keyOf(repo);
      if (!key) {
        refusal = `${repo.name} has no git remote, so the machine cannot tell which repository it is. Add a remote, then try again.`;
        break;
      }
      const worktree = ctx.worktrees.worktreePath(feature.id, repo.name);
      const checkedOut = await exists(worktree);
      const at = checkedOut ? worktree : repo.localPath;
      const head = checkedOut
        ? await branchHead(worktree, feature.branchName).then((h) => h ?? branchHead(repo.localPath, feature.branchName!))
        : await branchHead(repo.localPath, feature.branchName);
      const tip = head ?? (await branchHead(repo.localPath, repo.defaultBranch));
      if (!tip) {
        refusal = `${repo.name} has neither the card's branch nor ${repo.defaultBranch}.`;
        break;
      }
      const base = checkedOut ? await branchBase(worktree, repo.defaultBranch) : tip;
      planned.push({
        name: repo.name,
        key,
        branch: feature.branchName,
        head: tip,
        base,
        bundleBytes: checkedOut ? await bundleEstimate(at, base) : 0,
        fullBundleBytes: checkedOut ? await bundleEstimate(at, null) : 0,
        dirtyFiles: checkedOut ? await dirtyCount(worktree) : 0,
        ignored: checkedOut ? await ignoredNames(worktree) : [],
      });
    }
  }
  const cwd = agentCwd(ctx, feature.id, repos);
  const file = latest?.cliSessionId && latestProfile ? sessionFile(ctx, latestProfile.cli, latest.cliSessionId, cwd) : null;
  return {
    featureId: feature.id,
    title: feature.title,
    standalone: feature.standalone,
    status: feature.status,
    stage: current?.name ?? null,
    refusal,
    agentWorking,
    version: ctx.version ?? null,
    migrations,
    format: HANDOFF_FORMAT,
    agent: latestProfile ? { name: latestProfile.name, cli: latestProfile.cli, model: latestProfile.model } : null,
    profiles: profiles.map((p) => ({ name: p.name, cli: p.cli })),
    stages: stageRows.map((s) => s.name),
    mcpServers: servers.map((s) => s.name),
    sessionRecord: file ? await exists(file) : false,
    turns: runs.filter((r) => r.role !== "judge").length,
    repositories: planned,
  };
}

export async function dirtyCount(worktree: string): Promise<number> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("git", ["-C", worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? 0 : stdout.split("\0").filter((entry) => /^.. /.test(entry)).length);
    });
  });
}

export const IGNORED_NAMES_SHOWN = 3;

/** The first few paths git ignores in the worktree, folders as one entry. */
export async function ignoredNames(worktree: string): Promise<string[]> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", worktree, "status", "--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal"],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        const names = stdout.split("\0").filter((entry) => entry.startsWith("!! ")).map((entry) => entry.slice(3).replace(/\/$/, "").slice(0, 200));
        resolve(names.slice(0, IGNORED_NAMES_SHOWN + 1));
      },
    );
  });
}

/** What the destination's check says about files that do not travel, or null. */
export function ignoredSentence(names: string[], source: string): string | null {
  if (names.length === 0) return null;
  const shown = names.slice(0, IGNORED_NAMES_SHOWN).join(", ");
  const more = names.length > IGNORED_NAMES_SHOWN ? " and more" : "";
  return `Files git ignores (${shown}${more}) stay on ${source}.`;
}

/** Every row the card's conversation and history hang off, ready for the archive. */
export async function cardRows(ctx: AppContext, feature: Feature): Promise<HandoffRows> {
  const runs = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, feature.id)).orderBy(asc(agentRuns.queuedAt));
  const runIds = runs.map((r) => r.id);
  const byRun = <T>(load: () => Promise<T[]>) => (runIds.length ? load() : Promise.resolve([] as T[]));
  const [events, messages, questions, artifacts, history, pulls, updates, checks, repos] = await Promise.all([
    // In the order they were written, so the destination numbers them in the same order.
    byRun(() => ctx.db.select().from(runEvents).where(inArray(runEvents.runId, runIds)).orderBy(asc(runEvents.id))),
    ctx.db.select().from(featureMessages).where(eq(featureMessages.featureId, feature.id)).orderBy(asc(featureMessages.createdAt)),
    byRun(() => ctx.db.select().from(runQuestions).where(inArray(runQuestions.runId, runIds))),
    ctx.db.select().from(runArtifacts).where(eq(runArtifacts.featureId, feature.id)),
    ctx.db.select().from(featureEvents).where(eq(featureEvents.featureId, feature.id)),
    ctx.db.select().from(featurePullRequests).where(eq(featurePullRequests.featureId, feature.id)),
    ctx.db.select().from(pullRequestUpdates).where(eq(pullRequestUpdates.featureId, feature.id)),
    ctx.db.select().from(gateChecks).where(eq(gateChecks.featureId, feature.id)),
    cardRepositories(ctx, feature.projectId),
  ]);
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    feature: {
      id: feature.id,
      title: feature.title,
      description: feature.description,
      status: feature.status,
      currentStageId: feature.currentStageId,
      boardPosition: feature.boardPosition,
      branchName: feature.branchName,
      prNumber: feature.prNumber,
      pushedHeads: feature.pushedHeads,
      parentId: feature.parentId,
      standalone: feature.standalone,
      kind: "card",
      createdAt: feature.createdAt.toISOString(),
      updatedAt: feature.updatedAt.toISOString(),
    },
    runs: runs.map((r) => ({
      id: r.id,
      featureId: r.featureId!,
      stageId: r.stageId!,
      agentProfileId: r.agentProfileId,
      sandboxProvider: r.sandboxProvider,
      startedBy: r.startedBy,
      status: r.status as "succeeded" | "failed" | "cancelled",
      prompt: r.prompt,
      type: "pipeline",
      role: r.role as "stage" | "judge" | "rebase",
      executor: "server",
      cliSessionId: r.cliSessionId,
      liveSession: r.liveSession,
      exitCode: r.exitCode,
      costUsd: r.costUsd,
      costTier: r.costTier,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      pricePerMtok: r.pricePerMtok,
      sharedAgentAuth: r.sharedAgentAuth,
      numTurns: r.numTurns,
      error: r.error,
      queuedAt: r.queuedAt.toISOString(),
      startedAt: iso(r.startedAt),
      agentStartedAt: iso(r.agentStartedAt),
      endedAt: iso(r.endedAt),
      billable: r.billable,
    })),
    runEvents: events.map((e) => ({ runId: e.runId, seq: e.seq, ts: e.ts.toISOString(), type: e.type, payload: e.payload })),
    messages: messages.map((m) => ({
      id: m.id,
      featureId: m.featureId,
      text: m.text,
      userId: m.userId,
      source: m.source,
      status: m.status,
      runId: m.runId,
      createdAt: m.createdAt.toISOString(),
      sentAt: iso(m.sentAt),
      deliveredAt: iso(m.deliveredAt),
    })),
    questions: questions.map((q) => ({
      id: q.id,
      runId: q.runId,
      requestId: q.requestId,
      questions: q.questions,
      input: q.input,
      status: q.status,
      answers: q.answers,
      answeredBy: q.answeredBy,
      createdAt: q.createdAt.toISOString(),
      answeredAt: iso(q.answeredAt),
      deliveredAt: iso(q.deliveredAt),
    })),
    artifacts: artifacts.map((a) => ({
      id: a.id,
      runId: a.runId,
      type: "pipeline",
      featureId: a.featureId!,
      stageSlug: a.stageSlug,
      stageName: a.stageName,
      path: a.path,
      kind: a.kind,
      mime: a.mime,
      size: a.size,
      content: a.content,
      stored: a.storageKey !== null,
      createdAt: a.createdAt.toISOString(),
    })),
    featureEvents: history.map((e) => ({
      id: e.id,
      featureId: e.featureId,
      kind: e.kind,
      fromStageId: e.fromStageId,
      toStageId: e.toStageId,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      trigger: e.trigger,
      actorUserId: e.actorUserId,
      runId: e.runId,
      detail: e.detail,
      at: e.at.toISOString(),
    })),
    pullRequests: pulls.map((p) => ({
      id: p.id,
      featureId: p.featureId,
      repository: repos.find((r) => r.id === p.repositoryId)?.name ?? null,
      repoUrl: p.repoUrl,
      branch: p.branch,
      number: p.number,
      url: p.url,
      headSha: p.headSha,
      state: p.state,
      checks: p.checks,
      mergeable: p.mergeable,
      title: p.title,
      stateCheckedAt: iso(p.stateCheckedAt),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    })),
    pullRequestUpdates: updates.map((u) => ({
      id: u.id,
      runId: u.runId,
      featureId: u.featureId,
      repository: u.repository,
      branch: u.branch,
      kind: u.kind,
      title: u.title,
      body: u.body,
      appliedAt: iso(u.appliedAt),
      createdAt: u.createdAt.toISOString(),
      updatedAt: u.updatedAt.toISOString(),
    })),
    gateChecks: checks.map((g) => ({
      id: g.id,
      featureId: g.featureId,
      stageId: g.stageId,
      criterion: g.criterion,
      status: g.status,
      detail: g.detail,
      lastEvaluatedAt: iso(g.lastEvaluatedAt),
      createdAt: g.createdAt.toISOString(),
      updatedAt: g.updatedAt.toISOString(),
    })),
  };
}

export type Entry =
  | { header: EntryHeader; bytes: Uint8Array }
  | { header: EntryHeader; file: string };

export interface PreparedExport {
  manifest: Manifest;
  stream: ReadableStream<Uint8Array>;
}

/**
 * Builds the archive for a card already locked for this move: commits the
 * leftover work under a temporary ref, bundles each repository (the whole
 * history for those named in `fullBundle`), and streams the result. The
 * lock is renewed while the stream runs; the temporary refs and files go
 * when it ends, however it ends.
 */
export async function prepareExport(
  ctx: AppContext,
  feature: Feature,
  options: { handoffId: string; fullBundle: ReadonlySet<string>; label: string | null },
): Promise<PreparedExport> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bento-handoff-out-"));
  const repos = await cardRepositories(ctx, feature.projectId);
  const touched: string[] = [];
  const cleanup = async () => {
    for (const repo of touched) await dropHandoffRef(repo, options.handoffId);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const entries: Entry[] = [];
    const manifestRepos: Manifest["repositories"] = [];
    if (feature.branchName) {
      const prepared = await ctx.worktrees.ensureAll(
        repos.map((r) => ({ name: r.name, localPath: r.localPath, defaultBranch: r.defaultBranch })),
        feature.id,
        feature.branchName,
      );
      for (const repo of repos) {
        const worktree = prepared.find((p) => p.name === repo.name)!.worktreePath;
        const key = await keyOf(repo);
        if (!key) throw new Error(`${repo.name} has no git remote.`);
        touched.push(repo.localPath);
        const snapshot = await snapshotWork(worktree, options.handoffId);
        const base = options.fullBundle.has(repo.name) ? null : await branchBase(worktree, repo.defaultBranch);
        const file = path.join(dir, `${repo.name}.bundle`);
        await createBundle(worktree, file, feature.branchName, options.handoffId, base);
        const size = (await stat(file)).size;
        entries.push({ header: { name: "bundle", repository: repo.name, size }, file });
        manifestRepos.push({ name: repo.name, key, branch: feature.branchName, head: snapshot.head, work: snapshot.work, base, dirtyFiles: snapshot.dirtyFiles });
      }
    }

    const rows = await cardRows(ctx, feature);
    const runProfileIds = [...new Set(rows.runs.map((r) => r.agentProfileId))];
    const profiles = runProfileIds.length ? await ctx.db.select().from(agentProfiles).where(inArray(agentProfiles.id, runProfileIds)) : [];
    const stageRows = await referencedStages(ctx, feature, rows.runs);

    const artifactIds: string[] = [];
    for (const artifact of await ctx.db.select().from(runArtifacts).where(and(eq(runArtifacts.featureId, feature.id)))) {
      if (!artifact.storageKey) continue;
      const bytes = ctx.artifacts ? await ctx.artifacts.get(artifact.storageKey) : null;
      if (!bytes) {
        // Gone from the store already: it travels as a row whose bytes say so.
        const row = rows.artifacts.find((a) => a.id === artifact.id)!;
        row.stored = false;
        row.content = "This file was no longer in the artifact store when the card moved.";
        row.kind = "file";
        continue;
      }
      artifactIds.push(artifact.id);
      entries.push({ header: { name: "artifact", id: artifact.id, size: bytes.byteLength }, bytes });
    }

    const sessions: Manifest["sessions"] = [];
    const cwd = agentCwd(ctx, feature.id, repos);
    const seen = new Set<string>();
    for (const run of [...rows.runs].reverse()) {
      if (!run.cliSessionId || seen.has(run.cliSessionId)) continue;
      seen.add(run.cliSessionId);
      const profile = profiles.find((p) => p.id === run.agentProfileId);
      const file = profile ? sessionFile(ctx, profile.cli, run.cliSessionId, cwd) : null;
      if (!file || !(await exists(file))) continue;
      const bytes = await readFile(file);
      if (bytes.byteLength === 0) continue;
      sessions.push({ sessionId: run.cliSessionId, cli: profile!.cli, cwd });
      entries.push({ header: { name: "session", sessionId: run.cliSessionId, size: bytes.byteLength }, bytes });
      if (sessions.length >= 100) break;
    }

    const manifest: Manifest = {
      format: HANDOFF_FORMAT,
      handoffId: options.handoffId,
      featureId: feature.id,
      createdAt: new Date().toISOString(),
      source: {
        version: ctx.version ?? null,
        migrations: await migrationStatus(ctx.pool).then((m) => m.applied, () => 0),
        label: options.label,
      },
      repositories: manifestRepos,
      profiles: profiles.map((p) => ({
        id: p.id,
        name: p.name,
        cli: p.cli,
        model: p.model,
        skill: p.skill,
        permissionPreset: p.permissionPreset,
        extraArgs: p.extraArgs,
      })),
      stages: stageRows,
      sessions,
      artifacts: artifactIds,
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
    const renew = async () => {
      await ctx.db
        .update(features)
        .set({ movingSince: new Date() })
        .where(and(eq(features.id, feature.id), eq(features.handoffId, options.handoffId), isNotNull(features.movingSince), isNull(features.movedTo)));
    };
    return { manifest, stream: archiveStream(renew, all, cleanup) };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** The archive's bytes, renewing the source's lock while they stream; `cleanup` runs once however it ends. */
export function archiveStream(renewLock: () => Promise<void>, entries: Entry[], cleanup: () => Promise<void>): ReadableStream<Uint8Array> {
  const timer = setInterval(() => void renewLock().catch(() => {}), Math.min(60_000, MOVE_LOCK_MS / 4));
  timer.unref?.();
  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    await cleanup();
  };
  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield new TextEncoder().encode(HANDOFF_MAGIC);
    for (const entry of entries) {
      yield headerLine(entry.header);
      if ("file" in entry) {
        for await (const chunk of createReadStream(entry.file, { highWaterMark: 1024 * 1024 })) yield chunk as Buffer;
      } else if (entry.bytes.byteLength > 0) {
        yield entry.bytes;
      }
    }
  }
  const iterator = chunks();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.close();
          await finish();
        } else {
          controller.enqueue(next.value);
        }
      } catch (err) {
        controller.error(err);
        await finish();
      }
    },
    async cancel() {
      await iterator.return(undefined);
      await finish();
    },
  });
}
