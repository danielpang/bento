import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  agentProfiles,
  agentRuns,
  featureEvents,
  featureMessages,
  featurePullRequests,
  features,
  gateChecks,
  mcpServers,
  migrationStatus,
  pipelines,
  projects,
  pullRequestUpdates,
  repositories,
  runArtifacts,
  runEvents,
  runQuestions,
  stages,
  type Db,
} from "@bento/db";
import { agentCli, modelGuidanceFor } from "@bento/core";
import type { AppContext } from "../context.js";
import { readHostFree } from "../disk-space.js";
import { artifactStorageKey } from "../orchestrator/capture-artifacts.js";
import { firstRemoteUrl } from "../orchestrator/repo-remote.js";
import { repositoryKey } from "../repository-identity.js";
import { localLoginStatus } from "../routes/settings.js";
import { toolAvailability } from "../tool-availability.js";
import {
  ArchiveReader,
  HANDOFF_FORMAT,
  HandoffRefused,
  LIMITS,
  manifest as manifestSchema,
  parseJsonEntry,
  rows as rowsSchema,
  validateArchive,
  validateWorkstream,
  WORKSTREAM_FORMAT,
  workstreamManifest as workstreamManifestSchema,
  workstreamRows as workstreamRowsSchema,
  type HandoffRows,
  type Manifest,
  type WorkstreamManifest,
  type WorkstreamRows,
} from "./archive.js";
import { agentCwd, ignoredSentence, sessionFile } from "./export.js";
import {
  branchHead,
  deleteBranch,
  dropHandoffRef,
  fetchBundle,
  hasCommit,
  isAncestor,
  refreshFromRemote,
  restoreWork,
  setBranch,
  verifyBundle,
  putBackIgnored,
  setAsideIgnored,
} from "./repo-work.js";

type Repository = typeof repositories.$inferSelect;
type Feature = typeof features.$inferSelect;

export const checkInput = z.object({
  plan: z.object({
    featureId: z.string().uuid(),
    title: z.string().max(2000),
    stage: z.string().max(200).nullable(),
    refusal: z.string().max(2000).nullable().optional(),
    version: z.string().max(100).nullable(),
    migrations: z.number().int().min(0),
    format: z.number().int(),
    agent: z.object({ name: z.string().max(200), cli: z.string().max(40), model: z.string().max(200) }).nullable(),
    profiles: z.array(z.object({ name: z.string().max(200), cli: z.string().max(40) })).max(200),
    stages: z.array(z.string().max(200)).max(200),
    mcpServers: z.array(z.string().max(200)).max(200),
    sessionRecord: z.boolean(),
    repositories: z
      .array(
        z.object({
          name: z.string().max(64),
          key: z.string().max(500),
          branch: z.string().max(200),
          head: z.string().max(64),
          base: z.string().max(64).nullable(),
          bundleBytes: z.number().min(0),
          fullBundleBytes: z.number().min(0),
          dirtyFiles: z.number().int().min(0),
          ignored: z.array(z.string().max(200)).max(10).default([]),
        }),
      )
      .max(50),
  }),
  /** The two machines as the client names them, for sentences. */
  source: z.string().max(200).optional(),
  destination: z.string().max(200).optional(),
});
export type CheckInput = z.infer<typeof checkInput>;

export type CheckStatus = "ok" | "warning" | "refused";
export interface CheckItem {
  kind: "card" | "version" | "project" | "repository" | "branch" | "stage" | "agent" | "session" | "mcp" | "disk" | "context" | "threads";
  status: CheckStatus;
  message: string;
}
export interface CheckResult {
  ok: boolean;
  projectId: string | null;
  /** The project is not here: the client clones it before it sends anything. */
  projectMissing: boolean;
  /** Repositories whose bundle must carry the whole history. */
  fullBundle: string[];
  /** Bytes the move will send, with fullBundle applied. */
  bytes: number;
  alreadyHere: boolean;
  replacesPointer: boolean;
  items: CheckItem[];
}

async function keyOf(repo: Repository): Promise<string | null> {
  const remote = (await firstRemoteUrl(repo.localPath)) ?? repo.repoUrl;
  return remote ? repositoryKey(remote) : null;
}

/** This machine's project with exactly these repositories, by key, and each repository's row. */
export async function projectByKeys(ctx: AppContext, keys: string[]): Promise<{ projectId: string; byKey: Map<string, Repository> } | null> {
  const wanted = [...new Set(keys)].sort();
  const all = await ctx.db.select().from(repositories).orderBy(asc(repositories.position));
  const byProject = new Map<string, Repository[]>();
  for (const repo of all) byProject.set(repo.projectId, [...(byProject.get(repo.projectId) ?? []), repo]);
  for (const [projectId, repos] of byProject) {
    const keyed = await Promise.all(repos.map(async (repo) => [await keyOf(repo), repo] as const));
    const have = keyed.map(([k]) => k);
    if (have.some((k) => !k)) continue;
    if (JSON.stringify([...new Set(have as string[])].sort()) !== JSON.stringify(wanted)) continue;
    return { projectId, byKey: new Map(keyed.map(([k, r]) => [k!, r])) };
  }
  return null;
}

export async function pipelineStages(db: Db, projectId: string) {
  const [pipeline] = await db
    .select()
    .from(pipelines)
    .where(eq(pipelines.projectId, projectId))
    .orderBy(asc(pipelines.createdAt));
  const defaultPipeline = (await db.select().from(pipelines).where(eq(pipelines.projectId, projectId))).find((p) => p.isDefault) ?? pipeline;
  if (!defaultPipeline) return null;
  const rows = await db.select().from(stages).where(eq(stages.pipelineId, defaultPipeline.id)).orderBy(asc(stages.position));
  return { pipeline: defaultPipeline, stages: rows };
}

export function stageFor<T extends { name: string; slug: string }>(rows: T[], wanted: { name: string; slug?: string }): T | undefined {
  const name = wanted.name.trim().toLowerCase();
  return rows.find((s) => s.name.trim().toLowerCase() === name) ?? (wanted.slug ? rows.find((s) => s.slug === wanted.slug) : undefined);
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * What this machine thinks of taking the card: nothing is changed or
 * locked, though a missing base commit is looked for on the remote first.
 */
export async function checkHandoff(ctx: AppContext, input: CheckInput): Promise<CheckResult> {
  const { plan } = input;
  const source = input.source?.trim() || "the other machine";
  const here = input.destination?.trim() || "this machine";
  const items: CheckItem[] = [];
  const refuse = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "refused", message });
  const warn = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "warning", message });
  const ok = (kind: CheckItem["kind"], message: string) => items.push({ kind, status: "ok", message });
  const result: CheckResult = { ok: false, projectId: null, projectMissing: false, fullBundle: [], bytes: 0, alreadyHere: false, replacesPointer: false, items };

  if (plan.refusal) refuse("card", plan.refusal);
  if (plan.format !== HANDOFF_FORMAT) {
    refuse("version", `Bento on ${here} reads moves in another format. Update Bento on ${plan.format > HANDOFF_FORMAT ? here : source}.`);
  }
  await checkVersions(ctx, plan, source, here, refuse);

  const [existing] = await ctx.db.select().from(features).where(eq(features.id, plan.featureId)).limit(1);
  if (existing) {
    if (existing.movedTo) {
      result.replacesPointer = true;
    } else {
      refuse("card", `This card is already on ${here} and was never moved away, so it is left as it is.`);
    }
  }

  const project = plan.repositories.length ? await projectByKeys(ctx, plan.repositories.map((r) => r.key)) : null;
  if (!project) {
    if (plan.repositories.length) {
      result.projectMissing = true;
      warn("project", `The project is not on ${here} yet, so it is cloned there first.`);
    } else {
      refuse("project", "The card has no repository to move.");
    }
  } else {
    result.projectId = project.projectId;
    ok("project", `The project is on ${here}.`);
    if (existing && existing.projectId !== project.projectId) refuse("card", `This card's id belongs to another project on ${here}.`);
    for (const repo of plan.repositories) {
      const row = project.byKey.get(repo.key)!;
      let bytes = repo.bundleBytes;
      if (repo.base && !(await hasCommit(row.localPath, repo.base))) await refreshFromRemote(row.localPath);
      if (repo.base && !(await hasCommit(row.localPath, repo.base))) {
        result.fullBundle.push(repo.name);
        bytes = repo.fullBundleBytes;
        warn("repository", `${row.name} on ${here} lacks the commit the branch starts from, so its whole history travels (${formatBytes(bytes)}).`);
      } else {
        ok("repository", `${row.name} is on ${here}.`);
      }
      result.bytes += bytes;
      const there = await branchHead(row.localPath, repo.branch);
      const ownPointer = Boolean(existing?.movedTo && existing.branchName === repo.branch);
      if (there && there !== repo.head && !ownPointer && !((await hasCommit(row.localPath, repo.head)) && (await isAncestor(row.localPath, there, repo.head)))) {
        refuse("branch", `${row.name} on ${here} has a branch named ${repo.branch} with other commits. Rename or delete it there, then try again.`);
      }
      if (repo.dirtyFiles > 0) ok("branch", repo.dirtyFiles === 1
        ? `1 uncommitted file in ${row.name} travels as it is.`
        : `${repo.dirtyFiles} uncommitted files in ${row.name} travel as they are.`);
      const ignored = ignoredSentence(repo.ignored, source);
      if (ignored) warn("branch", ignored);
    }
    const pipeline = await pipelineStages(ctx.db, project.projectId);
    const missing = plan.stages.filter((name) => !pipeline || !stageFor(pipeline.stages, { name }));
    if (missing.length) {
      refuse("stage", `The pipeline on ${here} has no stage named ${missing.join(", ")}. Add it in Settings, Pipeline there, then try again.`);
    }
  }

  const agent = plan.agent;
  if (agent) await checkAgent(ctx, agent.cli, here, { refuse, ok });
  if (agent) {
    const record = plan.sessionRecord && takesSessionRecords(ctx, agent.cli);
    if (record) ok("session", "The agent's own session moves too, so it remembers the conversation.");
    else warn("session", `The agent starts a new session on ${here}, given the conversation so far.`);
  }
  await checkMcp(ctx, plan.mcpServers, here, warn);
  await checkDisk(ctx, result.bytes, here, refuse);

  result.ok = !items.some((i) => i.status === "refused");
  return result;
}

type Say = (kind: CheckItem["kind"], message: string) => void;

export async function checkVersions(ctx: AppContext, plan: { migrations: number; version: string | null }, source: string, here: string, refuse: Say): Promise<void> {
  const migrations = await migrationStatus(ctx.pool).then((m) => m.applied, () => 0);
  if (migrations !== plan.migrations) {
    refuse("version", `Bento's database differs between the two machines. Update Bento on ${migrations < plan.migrations ? here : source}.`);
  } else if (plan.version && ctx.version && plan.version !== ctx.version) {
    refuse("version", `Bento ${plan.version} on ${source} and ${ctx.version} on ${here}. Update the older one so both match.`);
  }
}

/** Whether this machine can run the harness: installed, and signed in. */
export async function checkAgent(ctx: AppContext, harness: string, here: string, say: { refuse: Say; ok: Say }): Promise<void> {
  if (harness === "fake") return;
  const cli = agentCli.safeParse(harness);
  const guidance = modelGuidanceFor(harness);
  if (!cli.success || !guidance) return say.refuse("agent", `${harness} is not a harness ${here} knows.`);
  const found = await toolAvailability(ctx, ctx.drivers.default, [guidance.binary]);
  const login = await localLoginStatus(cli.data, os.homedir()).catch(() => null);
  if (found && found[guidance.binary] === false) say.refuse("agent", `${guidance.label} is not installed on ${here}. Install it there, sign in, then try again.`);
  else if (!login?.signedIn) say.refuse("agent", `${guidance.label} is not signed in on ${here}. Sign in there, then try again.`);
  else say.ok("agent", `${guidance.label} is installed and signed in on ${here}.`);
}

export async function checkMcp(ctx: AppContext, names: string[], here: string, warn: Say): Promise<void> {
  const servers = new Set((await ctx.db.select({ name: mcpServers.name }).from(mcpServers)).map((s) => s.name));
  const lacking = names.filter((name) => !servers.has(name));
  if (lacking.length) warn("mcp", `${lacking.join(", ")} ${lacking.length === 1 ? "is" : "are"} not set up on ${here}, so the agent works without ${lacking.length === 1 ? "it" : "them"}.`);
}

export async function checkDisk(ctx: AppContext, bytes: number, here: string, refuse: Say): Promise<void> {
  const free = await readHostFree(ctx.env.BENTO_DATA_DIR).catch(() => null);
  if (free !== null && free < bytes * 3 + 256 * 1024 * 1024) {
    refuse("disk", `Only ${formatBytes(free)} is free on ${here}, too little for ${formatBytes(bytes)} of work. Free some space, then try again.`);
  }
}

export function takesSessionRecords(ctx: AppContext, cli: string): boolean {
  return sessionFile(ctx, cli, "probe", "/") !== null;
}

export interface ImportResult {
  featureId: string;
  projectId: string;
  alreadyHere: boolean;
  sessionMoved: boolean;
}

export interface Staged {
  manifest: Manifest;
  rows: HandoffRows;
  dir: string;
  bundles: Map<string, string>;
  artifacts: Map<string, Buffer>;
  sessions: Map<string, Buffer>;
}

/** Reads and checks the whole archive before anything here changes. */
export async function readArchive(body: ReadableStream<Uint8Array>): Promise<Staged> {
  const read = await readAnyArchive(body);
  if (read.kind !== "card") {
    await rm(read.staged.dir, { recursive: true, force: true });
    throw new HandoffRefused("This archive holds a workstream, not a card.");
  }
  return read.staged;
}

export interface StagedWorkstream {
  manifest: WorkstreamManifest;
  rows: WorkstreamRows;
  dir: string;
  bundles: Map<string, string>;
  artifacts: Map<string, Buffer>;
  sessions: Map<string, Buffer>;
  files: Map<string, Buffer>;
}

export type StagedArchive = { kind: "card"; staged: Staged } | { kind: "workstream"; staged: StagedWorkstream };

/** A card's archive or a workstream's, by the manifest's format, read and checked whole before anything here changes. */
export async function readAnyArchive(body: ReadableStream<Uint8Array>): Promise<StagedArchive> {
  const reader = new ArchiveReader(body);
  const dir = await mkdtemp(path.join(os.tmpdir(), "bento-handoff-in-"));
  try {
    await reader.magic();
    const first = await reader.header();
    if (first.name !== "manifest") throw new HandoffRefused("The archive does not start with its manifest.");
    const manifestBytes = await reader.bytes(first.size);
    const format = parseJsonEntry(z.object({ format: z.number().int() }).passthrough(), manifestBytes, "manifest").format;
    const second = async () => {
      const header = await reader.header();
      if (header.name !== "rows") throw new HandoffRefused("The archive's rows are missing.");
      return reader.bytes(header.size);
    };
    if (format === WORKSTREAM_FORMAT) {
      const manifest = parseJsonEntry(workstreamManifestSchema, manifestBytes, "manifest");
      const rows = parseJsonEntry(workstreamRowsSchema, await second(), "rows");
      validateWorkstream(manifest, rows);
      const entries = await readEntries(reader, dir, {
        repos: manifest.repositories.map((r) => r.name),
        artifacts: manifest.artifacts,
        sessions: manifest.sessions.map((s) => s.sessionId),
        files: manifest.files.map((f) => f.id),
      });
      for (const file of manifest.files) {
        if (entries.files.get(file.id)!.byteLength !== file.size) throw new HandoffRefused("A project file's size does not match the manifest.");
      }
      return { kind: "workstream", staged: { manifest, rows, dir, ...entries } };
    }
    if (format !== HANDOFF_FORMAT) throw new HandoffRefused("This archive is in a format this machine does not read. Update Bento here.");
    const manifest = parseJsonEntry(manifestSchema, manifestBytes, "manifest");
    const rows = parseJsonEntry(rowsSchema, await second(), "rows");
    validateArchive(manifest, rows);
    const entries = await readEntries(reader, dir, {
      repos: manifest.repositories.map((r) => r.name),
      artifacts: manifest.artifacts,
      sessions: manifest.sessions.map((s) => s.sessionId),
      files: [],
    });
    return { kind: "card", staged: { manifest, rows, dir, bundles: entries.bundles, artifacts: entries.artifacts, sessions: entries.sessions } };
  } catch (err) {
    await reader.cancel();
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

/** Every entry after the rows, each one the manifest names and each exactly once, up to `end`. */
async function readEntries(
  reader: ArchiveReader,
  dir: string,
  wanted: { repos: string[]; artifacts: string[]; sessions: string[]; files: string[] },
): Promise<Pick<StagedWorkstream, "bundles" | "artifacts" | "sessions" | "files">> {
  const repos = new Set(wanted.repos);
  const artifacts = new Set(wanted.artifacts);
  const sessions = new Set(wanted.sessions);
  const files = new Set(wanted.files);
  const out = { bundles: new Map<string, string>(), artifacts: new Map<string, Buffer>(), sessions: new Map<string, Buffer>(), files: new Map<string, Buffer>() };
  for (let i = 0; ; i++) {
    if (i > LIMITS.entries) throw new HandoffRefused("The archive has too many entries.");
    const header = await reader.header();
    if (header.name === "end") break;
    if (header.name === "manifest" || header.name === "rows") throw new HandoffRefused("The archive repeats its manifest or rows.");
    if (header.name === "bundle") {
      if (!repos.has(header.repository) || out.bundles.has(header.repository)) throw new HandoffRefused("The archive has a repository its manifest does not list.");
      const file = path.join(dir, `${out.bundles.size}.bundle`);
      await reader.toFile(header.size, file);
      out.bundles.set(header.repository, file);
    } else if (header.name === "artifact") {
      if (!artifacts.has(header.id) || out.artifacts.has(header.id)) throw new HandoffRefused("The archive has an artifact its manifest does not list.");
      out.artifacts.set(header.id, await reader.bytes(header.size));
    } else if (header.name === "session") {
      if (!sessions.has(header.sessionId) || out.sessions.has(header.sessionId)) throw new HandoffRefused("The archive has a session its manifest does not list.");
      out.sessions.set(header.sessionId, await reader.bytes(header.size));
    } else if (header.name === "file") {
      if (!files.has(header.id) || out.files.has(header.id)) throw new HandoffRefused("The archive has a project file its manifest does not list.");
      out.files.set(header.id, await reader.bytes(header.size));
    }
  }
  await reader.finish();
  if (out.bundles.size !== repos.size) throw new HandoffRefused("A repository the manifest lists is missing from the archive.");
  if (out.artifacts.size !== artifacts.size) throw new HandoffRefused("An artifact the manifest lists is missing from the archive.");
  if (out.sessions.size !== sessions.size) throw new HandoffRefused("A session the manifest lists is missing from the archive.");
  if (out.files.size !== files.size) throw new HandoffRefused("A project file the manifest lists is missing from the archive.");
  return out;
}

/**
 * Takes a card from another machine. The work goes in first, rows last in one
 * transaction, so a failure anywhere leaves no card here that looks moved but
 * has no work; whatever was done is undone. A card that left this machine
 * and comes back replaces its pointer.
 */
export async function importHandoff(ctx: AppContext, body: ReadableStream<Uint8Array>): Promise<ImportResult> {
  const staged = await readArchive(body);
  try {
    return await applyCard(ctx, staged);
  } finally {
    await rm(staged.dir, { recursive: true, force: true });
  }
}

export async function applyCard(ctx: AppContext, staged: Staged): Promise<ImportResult> {
  const { manifest, rows } = staged;
  const migrations = await migrationStatus(ctx.pool).then((m) => m.applied, () => 0);
  if (migrations !== manifest.source.migrations) {
    throw new HandoffRefused("Bento's database differs between the two machines. Update the older one, then try again.", "VERSION_MISMATCH");
  }
  const [existing] = await ctx.db.select().from(features).where(eq(features.id, manifest.featureId)).limit(1);
  if (existing && existing.handoffId === manifest.handoffId && !existing.movedTo) {
    return { featureId: existing.id, projectId: existing.projectId, alreadyHere: true, sessionMoved: false };
  }
  if (existing && !existing.movedTo) throw new HandoffRefused("This card is already on this machine.", "CARD_EXISTS");

  const project = manifest.repositories.length ? await projectByKeys(ctx, manifest.repositories.map((r) => r.key)) : null;
  if (!project) throw new HandoffRefused("The project is not on this machine.", "PROJECT_MISSING");
  if (existing && existing.projectId !== project.projectId) throw new HandoffRefused("This card's id belongs to another project here.", "CARD_EXISTS");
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
  const branch = rows.feature.branchName;

  const undo: (() => Promise<void>)[] = [];
  try {
    // What git ignores never left this machine, so it outlives the pointer's worktree.
    const kept = new Map<string, { keep: string; moved: string[] }>();
    if (existing) {
      for (const { row } of repoRows) {
        const keep = `${ctx.worktrees.workspacePath(existing.id)}.kept-${manifest.handoffId}-${row.name}`;
        kept.set(row.name, { keep, moved: await setAsideIgnored(ctx.worktrees.worktreePath(existing.id, row.name), keep) });
      }
      // The pointer's worktree is the card as it left; the archive is newer.
      await ctx.worktrees.removeWorkspace(repoRows.map(({ row }) => ({ name: row.name, localPath: row.localPath })), existing.id);
    }
    for (const { spec, row } of repoRows) {
      if (spec.branch === row.defaultBranch) throw new HandoffRefused(`A card cannot arrive on ${row.name}'s default branch.`, "HANDOFF_INVALID");
      const file = staged.bundles.get(spec.name)!;
      await verifyBundle(row.localPath, file, { branch: spec.branch, handoffId: manifest.handoffId, head: spec.head, work: spec.work });
      await fetchBundle(row.localPath, file, manifest.handoffId, spec.head, spec.work);
      undo.push(() => dropHandoffRef(row.localPath, manifest.handoffId));
      const previous = await branchHead(row.localPath, spec.branch);
      const ownPointer = Boolean(existing?.movedTo && existing.branchName === spec.branch);
      if (previous && previous !== spec.head && !ownPointer && !(await isAncestor(row.localPath, previous, spec.head))) {
        throw new HandoffRefused(`${row.name} here has a branch named ${spec.branch} with other commits.`, "BRANCH_DIVERGED");
      }
      if (previous !== spec.head) {
        await setBranch(row.localPath, spec.branch, spec.head, previous);
        undo.push(() => (previous ? setBranch(row.localPath, spec.branch, previous, spec.head) : deleteBranch(row.localPath, spec.branch)));
      }
    }
    if (branch && repoRows.length) {
      undo.push(() => ctx.worktrees.removeWorkspace(repoRows.map(({ row }) => ({ name: row.name, localPath: row.localPath })), manifest.featureId));
      const prepared = await ctx.worktrees.ensureAll(
        repoRows.map(({ row }) => ({ name: row.name, localPath: row.localPath, defaultBranch: row.defaultBranch })),
        manifest.featureId,
        branch,
      );
      for (const { spec, row } of repoRows) {
        const worktree = prepared.find((p) => p.name === row.name)!.worktreePath;
        await restoreWork(worktree, spec.work);
        const aside = kept.get(row.name);
        if (aside) await putBackIgnored(worktree, aside.keep, aside.moved);
        await dropHandoffRef(row.localPath, manifest.handoffId);
      }
    }

    const placed = new Set<string>();
    const cwd = agentCwd(ctx, manifest.featureId, repoRows.map(({ row }) => row));
    for (const session of manifest.sessions) {
      const target = sessionFile(ctx, session.cli, session.sessionId, cwd);
      if (!target) continue;
      const before = await readFile(target).catch(() => null);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, staged.sessions.get(session.sessionId)!, { mode: 0o600 });
      undo.push(() => (before ? writeFile(target, before, { mode: 0o600 }) : rm(target, { force: true })));
      placed.add(session.sessionId);
    }

    const keys: string[] = [];
    for (const artifact of rows.artifacts.filter((a) => a.stored)) {
      if (!ctx.artifacts) throw new HandoffRefused("This machine has no artifact storage for the card's files.", "NO_ARTIFACT_STORE");
      const key = artifactStorageKey(projectRow.organizationId, { featureId: manifest.featureId }, artifact.runId, artifact.id);
      await ctx.artifacts.put(key, staged.artifacts.get(artifact.id)!, artifact.mime);
      keys.push(key);
    }
    const stale: string[] = [];
    undo.push(async () => {
      if (ctx.artifacts) await ctx.artifacts.remove(keys.filter((k) => !stale.includes(k)));
    });

    await ctx.db.transaction(async (tx) => {
      const db = tx as unknown as Db;
      if (existing) {
        const locked = await db.select().from(features).where(eq(features.id, existing.id)).for("update");
        if (!locked[0]?.movedTo) throw new HandoffRefused("This card changed here while it was arriving.", "CARD_EXISTS");
        const old = await db.select({ key: runArtifacts.storageKey }).from(runArtifacts).where(eq(runArtifacts.featureId, existing.id));
        for (const row of old) if (row.key && !keys.includes(row.key)) stale.push(row.key);
        await clearCard(db, existing.id);
      }
      await writeRows(ctx, db, staged, {
        projectId: project.projectId,
        pipelineId: pipeline.pipeline.id,
        stageMap,
        repoIds: new Map(repoRows.map(({ spec, row }) => [spec.name, row.id])),
        placed,
        organizationId: projectRow.organizationId,
        existing: existing ?? null,
      });
    });
    if (stale.length && ctx.artifacts) await ctx.artifacts.remove(stale).catch(() => {});
    return { featureId: manifest.featureId, projectId: project.projectId, alreadyHere: false, sessionMoved: placed.size > 0 };
  } catch (err) {
    for (const step of undo.reverse()) await step().catch((e: unknown) => console.warn("could not undo part of a failed move:", e));
    throw err;
  }
}

/** Everything hanging off a pointer card, before the card that came back is written in its place. */
export async function clearCard(db: Db, featureId: string): Promise<void> {
  await db.delete(featureMessages).where(eq(featureMessages.featureId, featureId));
  await db.delete(runArtifacts).where(eq(runArtifacts.featureId, featureId));
  await db.delete(pullRequestUpdates).where(eq(pullRequestUpdates.featureId, featureId));
  await db.delete(gateChecks).where(eq(gateChecks.featureId, featureId));
  await db.delete(featureEvents).where(eq(featureEvents.featureId, featureId));
  await db.delete(featurePullRequests).where(eq(featurePullRequests.featureId, featureId));
  await db.delete(agentRuns).where(eq(agentRuns.featureId, featureId));
}

const date = (s: string) => new Date(s);
const maybeDate = (s: string | null) => (s ? new Date(s) : null);

async function writeRows(
  ctx: AppContext,
  db: Db,
  staged: Staged,
  map: {
    projectId: string;
    pipelineId: string;
    stageMap: Map<string, string>;
    repoIds: Map<string, string>;
    placed: Set<string>;
    organizationId: string | null;
    existing: Feature | null;
  },
): Promise<void> {
  const { manifest, rows } = staged;
  const stageOrNull = (id: string | null) => (id ? map.stageMap.get(id)! : null);

  const profileMap = await mapProfiles(ctx, db, manifest.profiles, map.organizationId);

  const f = rows.feature;
  let parentId: string | null = null;
  if (f.parentId) {
    const [parent] = await db.select({ id: features.id, projectId: features.projectId }).from(features).where(eq(features.id, f.parentId));
    parentId = parent?.projectId === map.projectId ? parent.id : null;
  }
  const card = {
    projectId: map.projectId,
    pipelineId: map.pipelineId,
    title: f.title,
    description: f.description,
    status: f.status,
    currentStageId: stageOrNull(f.currentStageId),
    boardPosition: f.boardPosition,
    branchName: f.branchName,
    prNumber: f.prNumber,
    pushedHeads: f.pushedHeads,
    parentId,
    standalone: f.standalone,
    kind: "card" as const,
    coordinatorTold: {},
    movingSince: null,
    movedTo: null,
    movedAt: null,
    handoffId: manifest.handoffId,
    createdAt: date(f.createdAt),
    updatedAt: date(f.updatedAt),
  };
  if (map.existing) await db.update(features).set(card).where(eq(features.id, f.id));
  else await db.insert(features).values({ id: f.id, ...card });
  await writeCardHistory(ctx, db, rows, { stageMap: map.stageMap, profileMap, placed: map.placed, organizationId: map.organizationId, repoIds: map.repoIds });
}

/** Agents by name and harness: this machine's own when it has one, else made from the archive's. */
export async function mapProfiles(ctx: AppContext, db: Db, profiles: Manifest["profiles"], organizationId: string | null): Promise<Map<string, string>> {
  const profileMap = new Map<string, string>();
  for (const p of profiles) {
    const cli = agentCli.safeParse(p.cli);
    if (!cli.success) throw new HandoffRefused(`${p.cli} is not a harness this machine knows.`, "AGENT_MISSING");
    const found = (await db.select().from(agentProfiles).where(eq(agentProfiles.name, p.name))).find((r) => r.cli === cli.data);
    if (found) {
      profileMap.set(p.id, found.id);
      continue;
    }
    const [made] = await db
      .insert(agentProfiles)
      .values({
        ownerId: ctx.userId,
        organizationId,
        name: p.name,
        cli: cli.data,
        model: p.model,
        skill: p.skill,
        permissionPreset: p.permissionPreset,
        extraArgs: p.extraArgs,
      })
      .returning({ id: agentProfiles.id });
    profileMap.set(p.id, made!.id);
  }
  return profileMap;
}

/** A card's runs and everything hanging off it, after the card's own row is written. */
export async function writeCardHistory(
  ctx: AppContext,
  db: Db,
  rows: Omit<HandoffRows, "feature" | "messages"> & { feature: { id: string }; messages: (HandoffRows["messages"][number] & { sourceFeatureId?: string | null })[] },
  map: { stageMap: Map<string, string>; profileMap: Map<string, string>; placed: Set<string>; organizationId: string | null; repoIds: Map<string, string> },
): Promise<void> {
  const f = rows.feature;
  const profileMap = map.profileMap;
  const stage = (id: string) => map.stageMap.get(id)!;
  const stageOrNull = (id: string | null) => (id ? stage(id) : null);
  // Each server has its own user ids; local mode has the one.
  const person = (id: string | null) => (id ? ctx.userId : null);
  if (rows.runs.length) {
    await db.insert(agentRuns).values(
      rows.runs.map((r) => ({
        id: r.id,
        featureId: f.id,
        stageId: stage(r.stageId),
        agentProfileId: profileMap.get(r.agentProfileId)!,
        sandboxProvider: r.sandboxProvider,
        startedBy: person(r.startedBy),
        status: r.status,
        prompt: r.prompt,
        type: "pipeline" as const,
        role: r.role,
        executor: "server" as const,
        // A session whose record did not come is not resumed: the next run starts fresh with the transcript's tail.
        cliSessionId: r.cliSessionId && map.placed.has(r.cliSessionId) ? r.cliSessionId : null,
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
        queuedAt: date(r.queuedAt),
        startedAt: maybeDate(r.startedAt),
        agentStartedAt: maybeDate(r.agentStartedAt),
        endedAt: maybeDate(r.endedAt),
        billable: r.billable,
      })),
    );
  }
  for (let i = 0; i < rows.runEvents.length; i += 1000) {
    await db.insert(runEvents).values(
      rows.runEvents.slice(i, i + 1000).map((e) => ({ runId: e.runId, seq: e.seq, ts: date(e.ts), type: e.type, payload: e.payload as object })),
    );
  }
  if (rows.messages.length) {
    await db.insert(featureMessages).values(
      rows.messages.map((m) => ({
        id: m.id,
        featureId: f.id,
        text: m.text,
        userId: person(m.userId),
        source: m.source,
        status: m.status,
        runId: m.runId,
        sourceFeatureId: m.sourceFeatureId ?? null,
        createdAt: date(m.createdAt),
        sentAt: maybeDate(m.sentAt),
        deliveredAt: maybeDate(m.deliveredAt),
      })),
    );
  }
  if (rows.questions.length) {
    await db.insert(runQuestions).values(
      rows.questions.map((q) => ({
        id: q.id,
        runId: q.runId,
        requestId: q.requestId,
        questions: q.questions as never,
        input: q.input as object,
        status: q.status,
        answers: q.answers,
        answeredBy: person(q.answeredBy),
        createdAt: date(q.createdAt),
        answeredAt: maybeDate(q.answeredAt),
        deliveredAt: maybeDate(q.deliveredAt),
      })),
    );
  }
  if (rows.artifacts.length) {
    await db.insert(runArtifacts).values(
      rows.artifacts.map((a) => ({
        id: a.id,
        runId: a.runId,
        type: "pipeline" as const,
        featureId: f.id,
        stageSlug: a.stageSlug,
        stageName: a.stageName,
        path: a.path,
        kind: a.kind,
        mime: a.mime,
        size: a.size,
        content: a.stored ? null : a.content,
        storageKey: a.stored ? artifactStorageKey(map.organizationId, { featureId: f.id }, a.runId, a.id) : null,
        createdAt: date(a.createdAt),
      })),
    );
  }
  if (rows.featureEvents.length) {
    await db.insert(featureEvents).values(
      rows.featureEvents.map((e) => ({
        id: e.id,
        featureId: f.id,
        kind: e.kind,
        fromStageId: stageOrNull(e.fromStageId),
        toStageId: stageOrNull(e.toStageId),
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        trigger: e.trigger,
        actorUserId: person(e.actorUserId),
        runId: e.runId,
        detail: e.detail as object,
        at: date(e.at),
      })),
    );
  }
  if (rows.pullRequests.length) {
    await db.insert(featurePullRequests).values(
      rows.pullRequests.map((p) => ({
        id: p.id,
        featureId: f.id,
        repositoryId: p.repository ? (map.repoIds.get(p.repository) ?? null) : null,
        repoUrl: p.repoUrl,
        branch: p.branch,
        number: p.number,
        url: p.url,
        headSha: p.headSha,
        state: p.state,
        checks: p.checks,
        mergeable: p.mergeable,
        title: p.title,
        stateCheckedAt: maybeDate(p.stateCheckedAt),
        createdAt: date(p.createdAt),
        updatedAt: date(p.updatedAt),
      })),
    );
  }
  if (rows.pullRequestUpdates.length) {
    await db.insert(pullRequestUpdates).values(
      rows.pullRequestUpdates.map((u) => ({
        id: u.id,
        runId: u.runId,
        featureId: f.id,
        repository: u.repository,
        branch: u.branch,
        kind: u.kind,
        title: u.title,
        body: u.body,
        appliedAt: maybeDate(u.appliedAt),
        createdAt: date(u.createdAt),
        updatedAt: date(u.updatedAt),
      })),
    );
  }
  if (rows.gateChecks.length) {
    await db.insert(gateChecks).values(
      rows.gateChecks.map((g) => ({
        id: g.id,
        featureId: f.id,
        stageId: stage(g.stageId),
        criterion: g.criterion as object,
        status: g.status,
        detail: g.detail as object,
        lastEvaluatedAt: maybeDate(g.lastEvaluatedAt),
        createdAt: date(g.createdAt),
        updatedAt: date(g.updatedAt),
      })),
    );
  }
}
