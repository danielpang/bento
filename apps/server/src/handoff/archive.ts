import { createWriteStream } from "node:fs";
import { z } from "zod";

/**
 * A card on its way to another machine, as one stream: a magic line, then
 * entries of a JSON header line and exactly `size` bytes, and an `end` entry.
 * The client relays it without reading it. Entry names are a closed set and
 * carry ids, never paths: the importer derives every path from ids itself.
 */
export const HANDOFF_MAGIC = "BENTO-HANDOFF\n";
export const HANDOFF_FORMAT = 1;
/** A workstream: a project chat, its coordinator card and its threads. A server that reads only cards refuses it by format. */
export const WORKSTREAM_FORMAT = 2;

export const LIMITS = {
  header: 2048,
  manifest: 1024 * 1024,
  rows: 256 * 1024 * 1024,
  bundle: 64 * 1024 * 1024 * 1024,
  artifact: 128 * 1024 * 1024,
  session: 256 * 1024 * 1024,
  entries: 10_000,
  file: 16 * 1024 * 1024,
  text: 4 * 1024 * 1024,
} as const;

const uuid = z.string().uuid();
/** A session id is interpolated into paths and commands. */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
/** A repository's directory name, as the project routes accept it. */
const repoName = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).refine((n) => !/^\.+$/.test(n));
/** A git branch Bento would cut: no option, no traversal, no ref magic. */
export const branchName = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine((b) => !b.includes("..") && !b.includes("//") && !b.endsWith("/") && !b.endsWith(".lock") && !b.endsWith("."));

export const entryHeader = z.discriminatedUnion("name", [
  z.object({ name: z.literal("manifest"), size: z.number().int().min(1).max(LIMITS.manifest) }).strict(),
  z.object({ name: z.literal("rows"), size: z.number().int().min(1).max(LIMITS.rows) }).strict(),
  z.object({ name: z.literal("bundle"), repository: repoName, size: z.number().int().min(1).max(LIMITS.bundle) }).strict(),
  z.object({ name: z.literal("artifact"), id: uuid, size: z.number().int().min(0).max(LIMITS.artifact) }).strict(),
  z.object({ name: z.literal("session"), sessionId: z.string().regex(SESSION_ID), size: z.number().int().min(1).max(LIMITS.session) }).strict(),
  z.object({ name: z.literal("file"), id: uuid, size: z.number().int().min(0).max(LIMITS.file) }).strict(),
  z.object({ name: z.literal("end") }).strict(),
]);
export type EntryHeader = z.infer<typeof entryHeader>;

export const manifestRepository = z
  .object({
    name: repoName,
    key: z.string().min(1).max(500),
    branch: branchName,
    /** The branch's commit. */
    head: sha,
    /** Head plus the uncommitted and untracked files, on a temporary commit. */
    work: sha,
    /** The bundle's prerequisite, or null when it carries the whole history. */
    base: sha.nullable(),
    dirtyFiles: z.number().int().min(0).max(10_000_000),
  })
  .strict();

export const manifestProfile = z
  .object({
    id: uuid,
    name: z.string().min(1).max(200),
    cli: z.string().min(1).max(40),
    model: z.string().max(200),
    skill: z.string().max(LIMITS.text).nullable(),
    permissionPreset: z.string().max(100),
    extraArgs: z.array(z.string().max(1000)).max(100),
  })
  .strict();

export const manifest = z
  .object({
    format: z.literal(HANDOFF_FORMAT),
    handoffId: uuid,
    featureId: uuid,
    createdAt: z.string().datetime(),
    source: z
      .object({
        version: z.string().max(100).nullable(),
        migrations: z.number().int().min(0),
        label: z.string().max(200).nullable(),
      })
      .strict(),
    repositories: z.array(manifestRepository).max(50),
    profiles: z.array(manifestProfile).max(200),
    stages: z.array(z.object({ id: uuid, name: z.string().min(1).max(200), slug: z.string().max(200) }).strict()).max(200),
    sessions: z.array(z.object({ sessionId: z.string().regex(SESSION_ID), cli: z.string().max(40), cwd: z.string().max(4096) }).strict()).max(100),
    artifacts: z.array(uuid).max(5000),
  })
  .strict();
export type Manifest = z.infer<typeof manifest>;

const date = z.string().datetime({ offset: true });
const nullableDate = date.nullable();
const json = z.unknown();
const text = (max: number = LIMITS.text) => z.string().max(max);

/**
 * Every table a card's conversation and history hang off, and nothing that
 * holds a credential. Fields are listed, not spread: a row is written from
 * these and nothing else, so a field this side does not know is dropped.
 */
export const featureRow = z
  .object({
    id: uuid,
    title: text(2000),
    description: text(),
    status: z.enum(["backlog", "active", "gated", "done", "cancelled"]),
    currentStageId: uuid.nullable(),
    boardPosition: z.string().regex(/^-?\d+(\.\d+)?$/).max(60),
    branchName: branchName.nullable(),
    prNumber: z.number().int().nullable(),
    pushedHeads: z.record(z.record(z.string().max(100))),
    parentId: uuid.nullable(),
    standalone: z.boolean(),
    kind: z.literal("card"),
    createdAt: date,
    updatedAt: date,
  });

export const runRow = z
  .object({
    id: uuid,
    featureId: uuid,
    stageId: uuid,
    agentProfileId: uuid,
    sandboxProvider: z.string().max(40).nullable(),
    startedBy: z.string().max(200).nullable(),
    status: z.enum(["succeeded", "failed", "cancelled"]),
    prompt: text(),
    type: z.literal("pipeline"),
    role: z.enum(["stage", "judge", "rebase"]),
    executor: z.literal("server"),
    cliSessionId: z.string().regex(SESSION_ID).nullable(),
    liveSession: z.boolean().nullable(),
    exitCode: z.number().int().nullable(),
    costUsd: z.string().regex(/^-?\d+(\.\d+)?$/).max(60).nullable(),
    costTier: z.enum(["measured", "estimated", "assumed", "notional"]).nullable(),
    inputTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    pricePerMtok: z.object({ input: z.number(), output: z.number() }).nullable(),
    sharedAgentAuth: z.boolean(),
    numTurns: z.number().int().nullable(),
    error: text().nullable(),
    queuedAt: date,
    startedAt: nullableDate,
    agentStartedAt: nullableDate,
    endedAt: nullableDate,
    billable: z.boolean(),
  });

export const runEventRow = z
  .object({ runId: uuid, seq: z.number().int().min(0), ts: date, type: z.string().max(100), payload: json });

export const messageRow = z
  .object({
    id: uuid,
    featureId: uuid,
    text: text(),
    userId: z.string().max(200).nullable(),
    source: z.enum(["person", "thread"]),
    status: z.enum(["queued", "sent", "delivered"]),
    runId: uuid.nullable(),
    createdAt: date,
    sentAt: nullableDate,
    deliveredAt: nullableDate,
  });

export const questionRow = z
  .object({
    id: uuid,
    runId: uuid,
    requestId: z.string().max(500),
    questions: z.array(json).max(50),
    input: json,
    status: z.enum(["pending", "answered", "delivered", "withdrawn"]),
    answers: z.record(text(100_000)).nullable(),
    answeredBy: z.string().max(200).nullable(),
    createdAt: date,
    answeredAt: nullableDate,
    deliveredAt: nullableDate,
  });

export const artifactRow = z
  .object({
    id: uuid,
    runId: uuid,
    type: z.literal("pipeline"),
    featureId: uuid,
    stageSlug: text(200),
    stageName: text(200),
    path: text(4096),
    kind: z.enum(["markdown", "mermaid", "image", "html", "file"]),
    mime: text(200),
    size: z.number().int().min(0).max(LIMITS.artifact),
    content: text(LIMITS.artifact).nullable(),
    /** Whether the bytes travel as an `artifact` entry. The store key never does. */
    stored: z.boolean(),
    createdAt: date,
  });

export const featureEventRow = z
  .object({
    id: uuid,
    featureId: uuid,
    kind: z.enum(["stage_moved", "status_changed"]),
    fromStageId: uuid.nullable(),
    toStageId: uuid.nullable(),
    fromStatus: z.string().max(40).nullable(),
    toStatus: z.string().max(40).nullable(),
    trigger: z.enum(["manual", "manual_back", "gate_auto", "gate_auto_back", "agent_run", "linear_auto", "system"]),
    actorUserId: z.string().max(200).nullable(),
    runId: uuid.nullable(),
    detail: json,
    at: date,
  });

export const pullRequestRow = z
  .object({
    id: uuid,
    featureId: uuid,
    /** The repository by name, mapped onto the destination's own row. */
    repository: repoName.nullable(),
    repoUrl: text(2000),
    branch: branchName,
    number: z.number().int(),
    url: text(2000),
    headSha: z.string().max(100).nullable(),
    state: z.string().max(40),
    checks: z.string().max(40).nullable(),
    mergeable: z.string().max(40).nullable(),
    title: text(2000).nullable(),
    stateCheckedAt: nullableDate,
    createdAt: date,
    updatedAt: date,
  });

export const pullRequestUpdateRow = z
  .object({
    id: uuid,
    runId: uuid,
    featureId: uuid,
    repository: text(200),
    branch: text(200),
    kind: z.enum(["description", "comment"]),
    title: text(2000).nullable(),
    body: text(),
    appliedAt: nullableDate,
    createdAt: date,
    updatedAt: date,
  });

export const gateCheckRow = z
  .object({
    id: uuid,
    featureId: uuid,
    stageId: uuid,
    criterion: json,
    status: z.enum(["pending", "passed", "failed"]),
    detail: json,
    lastEvaluatedAt: nullableDate,
    createdAt: date,
    updatedAt: date,
  });

export const rows = z
  .object({
    feature: featureRow,
    runs: z.array(runRow).max(10_000),
    runEvents: z.array(runEventRow).max(2_000_000),
    messages: z.array(messageRow).max(100_000),
    questions: z.array(questionRow).max(10_000),
    artifacts: z.array(artifactRow).max(5000),
    featureEvents: z.array(featureEventRow).max(100_000),
    pullRequests: z.array(pullRequestRow).max(1000),
    pullRequestUpdates: z.array(pullRequestUpdateRow).max(10_000),
    gateChecks: z.array(gateCheckRow).max(10_000),
  })
  .strict();
export type HandoffRows = z.infer<typeof rows>;

export class HandoffRefused extends Error {
  constructor(message: string, readonly code = "HANDOFF_INVALID") {
    super(message);
    this.name = "HandoffRefused";
  }
}

/**
 * The checks no row shape can make: everything belongs to the one card the
 * manifest names, and every reference points inside the archive or at a
 * stage or agent the manifest lists.
 */
export function validateArchive(m: Manifest, r: HandoffRows): void {
  if (r.feature.id !== m.featureId) throw new HandoffRefused("The archive's card does not match its manifest.");
  const stageIds = new Set(m.stages.map((s) => s.id));
  const profileIds = new Set(m.profiles.map((p) => p.id));
  validateCardRows(m.featureId, r, stageIds, profileIds);
  const artifactIds = new Set(m.artifacts);
  for (const artifact of r.artifacts) {
    if (artifact.stored !== artifactIds.has(artifact.id)) throw new HandoffRefused("An artifact's bytes do not match the manifest.");
  }
  if (artifactIds.size !== r.artifacts.filter((a) => a.stored).length) throw new HandoffRefused("The manifest lists an artifact the archive does not hold.");
  const sessions = new Set(r.runs.map((run) => run.cliSessionId).filter(Boolean));
  for (const session of m.sessions) {
    if (!sessions.has(session.sessionId)) throw new HandoffRefused("The manifest lists a session no run of the card used.");
  }
  const names = new Set<string>();
  for (const repo of m.repositories) {
    if (names.has(repo.name)) throw new HandoffRefused("The manifest repeats a repository.");
    names.add(repo.name);
    if (repo.branch !== r.feature.branchName) throw new HandoffRefused("A repository's branch is not the card's.");
  }
}

/** One card's rows: everything belongs to it, and every reference points inside the archive or at what the manifest lists. */
function validateCardRows(
  card: string,
  r: Omit<HandoffRows, "feature"> & { feature: { currentStageId: string | null } },
  stageIds: Set<string>,
  profileIds: Set<string>,
): Set<string> {
  const runIds = new Set(r.runs.map((run) => run.id));
  if (runIds.size !== r.runs.length) throw new HandoffRefused("The archive repeats a run.");
  const foreign = (what: string) => {
    throw new HandoffRefused(`The archive holds ${what} of another card.`);
  };
  for (const run of r.runs) {
    if (run.featureId !== card) foreign("a run");
    if (!stageIds.has(run.stageId)) throw new HandoffRefused("A run names a stage the manifest does not list.");
    if (!profileIds.has(run.agentProfileId)) throw new HandoffRefused("A run names an agent the manifest does not list.");
  }
  if (r.feature.currentStageId && !stageIds.has(r.feature.currentStageId)) {
    throw new HandoffRefused("The card's stage is not in the manifest.");
  }
  const seqs = new Set<string>();
  for (const event of r.runEvents) {
    if (!runIds.has(event.runId)) foreign("a transcript line");
    const key = `${event.runId}:${event.seq}`;
    if (seqs.has(key)) throw new HandoffRefused("The archive repeats a transcript line.");
    seqs.add(key);
  }
  for (const message of r.messages) {
    if (message.featureId !== card) foreign("a message");
    if (message.runId && !runIds.has(message.runId)) foreign("a message");
  }
  for (const question of r.questions) if (!runIds.has(question.runId)) foreign("a question");
  for (const artifact of r.artifacts) {
    if (artifact.featureId !== card || !runIds.has(artifact.runId)) foreign("an artifact");
    if (!artifact.stored && artifact.content === null) throw new HandoffRefused("An artifact has neither text nor bytes.");
  }
  for (const event of r.featureEvents) {
    if (event.featureId !== card) foreign("a history entry");
    if (event.runId && !runIds.has(event.runId)) foreign("a history entry");
    for (const stage of [event.fromStageId, event.toStageId]) {
      if (stage && !stageIds.has(stage)) throw new HandoffRefused("A history entry names a stage the manifest does not list.");
    }
  }
  for (const pr of r.pullRequests) if (pr.featureId !== card) foreign("a pull request");
  for (const update of r.pullRequestUpdates) {
    if (update.featureId !== card || !runIds.has(update.runId)) foreign("a pull request note");
  }
  for (const check of r.gateChecks) {
    if (check.featureId !== card) foreign("a gate check");
    if (!stageIds.has(check.stageId)) throw new HandoffRefused("A gate check names a stage the manifest does not list.");
  }
  return runIds;
}

const workBranch = z
  .object({
    featureId: uuid,
    branch: branchName,
    head: sha,
    /** Head plus the card's uncommitted and untracked files, under the card's own work ref. */
    work: sha,
    dirtyFiles: z.number().int().min(0).max(10_000_000),
  })
  .strict();

export const workstreamRepository = z
  .object({
    name: repoName,
    key: z.string().min(1).max(500),
    /** The bundle's prerequisites; empty when it carries the whole history. */
    bases: z.array(sha).max(500),
    branches: z.array(workBranch).max(500),
  })
  .strict();

export const workstreamManifest = z
  .object({
    format: z.literal(WORKSTREAM_FORMAT),
    kind: z.literal("workstream"),
    handoffId: uuid,
    /** The `project_sessions` row. */
    sessionId: uuid,
    /** The coordinator's card. */
    featureId: uuid,
    /** Every card that travels, the coordinator's first. */
    cards: z.array(uuid).min(1).max(500),
    createdAt: z.string().datetime(),
    source: manifest.shape.source,
    repositories: z.array(workstreamRepository).max(50),
    profiles: z.array(manifestProfile).max(200),
    stages: manifest.shape.stages,
    sessions: z
      .array(z.object({ featureId: uuid, sessionId: z.string().regex(SESSION_ID), cli: z.string().max(40), cwd: z.string().max(4096) }).strict())
      .max(1000),
    artifacts: z.array(uuid).max(20_000),
    /** The project's reference files, copied where the destination lacks one of the name. */
    files: z
      .array(
        z
          .object({
            id: uuid,
            name: z.string().min(1).max(180).regex(/^[\p{L}\p{N}._-]+$/u).refine((n) => !n.startsWith(".")),
            mime: z.string().max(100),
            size: z.number().int().min(0).max(LIMITS.file),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export type WorkstreamManifest = z.infer<typeof workstreamManifest>;

/** What a thread had already told its coordinator. The turn is named by run and line, since the event ids are each server's own. */
const coordinatorToldRow = z
  .object({
    event: z.object({ runId: uuid, seq: z.number().int().min(0) }).strict().nullable(),
    runId: uuid.optional(),
    questionId: uuid.optional(),
  })
  .strict();

export const workstreamCardRows = rows.extend({
  feature: featureRow.extend({
    kind: z.enum(["card", "coordinator"]),
    /** Started by the coordinator: a thread. */
    thread: z.boolean(),
    projectSessionId: uuid.nullable(),
    coordinatorTold: coordinatorToldRow,
  }),
  messages: z.array(messageRow.extend({ sourceFeatureId: uuid.nullable() })).max(100_000),
});
export type WorkstreamCardRows = z.infer<typeof workstreamCardRows>;

export const workstreamRows = z
  .object({
    session: z
      .object({
        id: uuid,
        featureId: uuid,
        coordinatorProfileId: uuid.nullable(),
        unattendedTurns: z.number().int().min(0).max(1_000_000),
        sessionSince: nullableDate,
        summary: text(64_000).nullable(),
        summaryAt: nullableDate,
        createdAt: date,
        updatedAt: date,
      })
      .strict(),
    /** The project's shared context, used only where the destination has none of its own. */
    project: z
      .object({
        goal: text(16_000).nullable(),
        links: z.array(z.object({ title: text(200), url: text(2000).refine((u) => /^https?:\/\//i.test(u)) }).strict()).max(100),
        instructions: text(32_000).nullable(),
        memory: text(48_000).nullable(),
        threadProfileId: uuid.nullable(),
        maxThreads: z.number().int().min(1).max(100),
      })
      .strict(),
    cards: z.array(workstreamCardRows).min(1).max(500),
  })
  .strict();
export type WorkstreamRows = z.infer<typeof workstreamRows>;

/**
 * Everything belongs to the one workstream the manifest names: its chat, its
 * coordinator card, and threads of that chat. References stay inside the
 * archive or point at what the manifest lists.
 */
export function validateWorkstream(m: WorkstreamManifest, r: WorkstreamRows): void {
  if (r.session.id !== m.sessionId || r.session.featureId !== m.featureId) throw new HandoffRefused("The archive's chat does not match its manifest.");
  if (m.cards[0] !== m.featureId) throw new HandoffRefused("The manifest does not start with the chat's card.");
  const cardIds = new Set(m.cards);
  if (cardIds.size !== m.cards.length || r.cards.length !== m.cards.length) throw new HandoffRefused("The archive's cards do not match its manifest.");
  const stageIds = new Set(m.stages.map((s) => s.id));
  const profileIds = new Set(m.profiles.map((p) => p.id));
  for (const id of [r.session.coordinatorProfileId, r.project.threadProfileId]) {
    if (id && !profileIds.has(id)) throw new HandoffRefused("The chat names an agent the manifest does not list.");
  }
  const allRuns = new Set<string>();
  const byCard = new Map<string, WorkstreamCardRows>();
  for (const card of r.cards) {
    const f = card.feature;
    if (!cardIds.has(f.id) || byCard.has(f.id)) throw new HandoffRefused("The archive holds a card its manifest does not list.");
    byCard.set(f.id, card);
    const coordinator = f.id === m.featureId;
    if (coordinator !== (f.kind === "coordinator")) throw new HandoffRefused("The archive's chat card is not the one its manifest names.");
    if (coordinator ? f.projectSessionId !== null || f.thread : f.projectSessionId !== m.sessionId || !f.standalone) {
      throw new HandoffRefused("The archive holds a card of another workstream.");
    }
    if (f.parentId !== null) throw new HandoffRefused("A card of a workstream names a parent card.");
    const runIds = validateCardRows(f.id, card, stageIds, profileIds);
    for (const id of runIds) {
      if (allRuns.has(id)) throw new HandoffRefused("The archive repeats a run.");
      allRuns.add(id);
    }
    for (const message of card.messages) {
      if (message.sourceFeatureId && !cardIds.has(message.sourceFeatureId)) throw new HandoffRefused("A message names a card of another workstream.");
    }
    const told = f.coordinatorTold;
    if (told.event && !card.runEvents.some((e) => e.runId === told.event!.runId && e.seq === told.event!.seq)) {
      throw new HandoffRefused("A thread's report names a line it does not hold.");
    }
    if (told.runId && !runIds.has(told.runId)) throw new HandoffRefused("A thread's report names a run it does not hold.");
    if (told.questionId && !card.questions.some((q) => q.id === told.questionId)) throw new HandoffRefused("A thread's report names a question it does not hold.");
  }
  const artifactIds = new Set(m.artifacts);
  const stored = r.cards.flatMap((c) => c.artifacts.filter((a) => a.stored));
  for (const card of r.cards) {
    for (const artifact of card.artifacts) {
      if (artifact.stored !== artifactIds.has(artifact.id)) throw new HandoffRefused("An artifact's bytes do not match the manifest.");
    }
  }
  if (artifactIds.size !== stored.length || artifactIds.size !== m.artifacts.length) throw new HandoffRefused("The manifest lists an artifact the archive does not hold.");
  for (const session of m.sessions) {
    const card = byCard.get(session.featureId);
    if (!card || !card.runs.some((run) => run.cliSessionId === session.sessionId)) throw new HandoffRefused("The manifest lists a session no run of its card used.");
  }
  if (new Set(m.sessions.map((s) => s.sessionId)).size !== m.sessions.length) throw new HandoffRefused("The manifest repeats a session.");
  if (new Set(m.files.map((f) => f.id)).size !== m.files.length || new Set(m.files.map((f) => f.name)).size !== m.files.length) {
    throw new HandoffRefused("The manifest repeats a project file.");
  }
  const names = new Set<string>();
  let carried: string | null = null;
  for (const repo of m.repositories) {
    if (names.has(repo.name)) throw new HandoffRefused("The manifest repeats a repository.");
    names.add(repo.name);
    const seen = new Set<string>();
    for (const branch of repo.branches) {
      if (seen.has(branch.featureId)) throw new HandoffRefused("A repository repeats a card.");
      seen.add(branch.featureId);
      if (byCard.get(branch.featureId)?.feature.branchName !== branch.branch) throw new HandoffRefused("A repository's branch is not its card's.");
    }
    // Every repository carries the same cards, so each card's workspace is whole.
    const set = [...seen].sort().join(",");
    if (carried !== null && carried !== set) throw new HandoffRefused("The repositories carry different cards.");
    carried = set;
  }
  if (new Set(m.repositories.flatMap((r) => r.branches.map((b) => b.branch))).size !== (carried ? carried.split(",").length : 0)) {
    throw new HandoffRefused("Two cards of the archive share a branch.");
  }
}

export function headerLine(header: EntryHeader): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(header)}\n`);
}

/**
 * Reads an archive from a stream with bounded memory: header lines and the
 * two JSON entries are held, everything else goes to a file.
 */
export class ArchiveReader {
  private buffer = new Uint8Array(0);
  private done = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  /** Bytes read so far, for a client's progress and a cap on the whole. */
  read = 0;

  constructor(stream: ReadableStream<Uint8Array>, private readonly maxBytes = Number.MAX_SAFE_INTEGER) {
    this.reader = stream.getReader();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const { value, done } = await this.reader.read();
    if (done) {
      this.done = true;
      return false;
    }
    this.read += value.byteLength;
    if (this.read > this.maxBytes) throw new HandoffRefused("The archive is larger than this machine accepts.");
    const next = new Uint8Array(this.buffer.byteLength + value.byteLength);
    next.set(this.buffer);
    next.set(value, this.buffer.byteLength);
    this.buffer = next;
    return true;
  }

  private take(n: number): Uint8Array {
    const out = this.buffer.slice(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async line(max: number): Promise<string> {
    for (;;) {
      const at = this.buffer.indexOf(10);
      if (at >= 0) {
        if (at > max) throw new HandoffRefused("An archive header is too long.");
        const bytes = this.take(at + 1);
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, at));
      }
      if (this.buffer.byteLength > max) throw new HandoffRefused("An archive header is too long.");
      if (!(await this.fill())) throw new HandoffRefused("The archive ended early.");
    }
  }

  async magic(): Promise<void> {
    const line = await this.line(64);
    if (`${line}\n` !== HANDOFF_MAGIC) throw new HandoffRefused("This is not a Bento handoff archive.");
  }

  async header(): Promise<EntryHeader> {
    const line = await this.line(LIMITS.header);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new HandoffRefused("An archive header is not JSON.");
    }
    const header = entryHeader.safeParse(parsed);
    if (!header.success) throw new HandoffRefused("The archive has an entry this machine does not accept.");
    return header.data;
  }

  async bytes(size: number): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    let left = size;
    while (left > 0) {
      if (this.buffer.byteLength === 0 && !(await this.fill())) throw new HandoffRefused("The archive ended early.");
      const chunk = this.take(Math.min(left, this.buffer.byteLength));
      left -= chunk.byteLength;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }

  async toFile(size: number, file: string): Promise<void> {
    const out = createWriteStream(file, { mode: 0o600 });
    const write = (chunk: Uint8Array) =>
      new Promise<void>((resolve, reject) => out.write(chunk, (err) => (err ? reject(err) : resolve())));
    try {
      let left = size;
      while (left > 0) {
        if (this.buffer.byteLength === 0 && !(await this.fill())) throw new HandoffRefused("The archive ended early.");
        const chunk = this.take(Math.min(left, this.buffer.byteLength));
        left -= chunk.byteLength;
        await write(chunk);
      }
    } finally {
      await new Promise<void>((resolve) => out.end(resolve));
    }
  }

  /** Nothing may follow `end`. */
  async finish(): Promise<void> {
    if (this.buffer.byteLength > 0 || (await this.fill())) throw new HandoffRefused("The archive has bytes after its end.");
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

export function parseJsonEntry<T>(schema: z.ZodType<T>, bytes: Buffer, what: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new HandoffRefused(`The archive's ${what} is not JSON.`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new HandoffRefused(`The archive's ${what} is not valid (${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}).`);
  }
  return result.data;
}
