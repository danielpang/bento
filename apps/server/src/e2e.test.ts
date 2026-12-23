import { pinPersonalCredentials } from "./agent-accounts/credentials.js";
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  createDb,
  createPool,
  agentProfiles,
  featureMessages,
  featureEvents,
  featurePullRequests,
  features,
  gateChecks,
  githubInstallations,
  agentRuns,
  organization,
  pipelines,
  projects,
  repositories,
  runArtifacts,
  runEvents,
  runMigrations,
  sandboxes,
  stages,
  user,
} from "@bento/db";
import { SseParser, type RecordedRunEvent } from "@bento/core";
import {
  LocalProcessDriver,
  SANDBOX_STOPPED_MESSAGE,
  WorktreeManager,
  type SandboxDriver,
  type SandboxHandle,
} from "@bento/sandbox";
import PgBoss from "pg-boss";
import pg from "pg";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { publishFeatureBranches, resolvePublishBaseSha } from "./orchestrator/publish.js";
import { linkGitHubRemotes } from "./orchestrator/repo-remote.js";
import { SecretBox } from "./secrets.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { SANDBOX_PROVISIONED_EVENT, SANDBOX_PROVISION_FAILED_EVENT, SANDBOX_READY_EVENT } from "./orchestrator/sandbox-metrics.js";
import { recordingAnalytics } from "./test-analytics.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import {
  deliverQueuedMessage,
  markCancelled,
  registerJobs,
  recoverInterruptedRuns,
} from "./orchestrator/run-executor.js";
import { reapSandbox } from "./orchestrator/reap-sandbox.js";
import { archiveIdleSessions } from "./orchestrator/session-auto-archive.js";
import { appendRunEvent, saidEarlier } from "./orchestrator/transcript.js";
import {
  JUDGE_PROMPT_PREFIX,
  advanceFeature,
  evaluateFeatureGate,
  finishFeature,
  moveFeatureTo,
} from "./orchestrator/gate-evaluator.js";
import { CARD_BUSY_DELETE, startRunIfIdle } from "./orchestrator/start-run.js";
import { enqueueRun } from "./orchestrator/queue.js";
import { resolveAgentEnv } from "./orchestrator/agent-env.js";
import { gitIdentityEnv } from "./orchestrator/agent-auth.js";
import { antigravityAdapter, claudeCodeAdapter, codexAdapter, fxAdapter, museAdapter, opencodeAdapter, getAdapter } from "@bento/agents";
import { recoverMissedMessages } from "./orchestrator/recover-session.js";
import { MAX_CHILDREN_PER_CARD } from "./feature-tree.js";
import { runsInContainer } from "./routes/settings.js";

const run = promisify(execFile);

const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "e2e_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
const analytics = recordingAnalytics();
let app: ReturnType<typeof createApp>;
let repoDir: string;

async function recreateTestDb(): Promise<void> {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
}

before(async () => {
  await recreateTestDb();
  await runMigrations(testUrl);

  repoDir = await mkdtemp(path.join(tmpdir(), "bento-fixture-repo-"));
  await run("git", ["-C", repoDir, "init", "-b", "main"]);
  await writeFile(path.join(repoDir, "README.md"), "fixture\n");
  await run("git", ["-C", repoDir, "add", "-A"]);
  await run("git", [
    "-C",
    repoDir,
    "-c",
    "user.email=test@bento.dev",
    "-c",
    "user.name=test",
    "commit",
    "-qm",
    "init",
  ]);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-data-"));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_LIVE_IDLE_SEC: "0",
    // Beta features on. Tests that need them off turn them off.
    BENTO_BETA_FEATURES: "true",
  } as NodeJS.ProcessEnv);

  const pool = createPool(testUrl);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: testUrl, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
  const userId = await ensureLocalUser(db);

  ctx = {
    env,
    db,
    pool,
    boss,
    bus: new EventBus(),
    drivers: singleDriver(new LocalProcessDriver()),
    worktrees: new WorktreeManager(dataDir),
    secretBox: new SecretBox("test-encryption-key-at-least-32-chars"),
    artifacts: new DiskArtifactStore(dataDir),
    running: new Map(),
    liveInputs: new Map(),
    draining: false,
    userId,
    analytics: analytics.analytics,
  };
  await registerJobs(ctx);
  app = createApp(ctx);
});

after(async () => {
  await ctx.boss.stop({ close: true, timeout: 1000 });
  await ctx.pool.end();
});

async function setLocalBeta(enabled: boolean) {
  ctx.env.BENTO_BETA_FEATURES = enabled;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok && res.status !== 201) {
    assert.fail(`unexpected status ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

const TERMINAL_STATUSES = ["succeeded", "failed", "cancelled"];

async function waitForRun(runId: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await json<{ status: string }>(await app.request(`/api/runs/${runId}`));
    if (TERMINAL_STATUSES.includes(run.status)) return run.status;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`run ${runId} did not finish within ${timeoutMs}ms`);
}

async function waitForFeatureStatus(featureId: string, expected: string[], timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last: { status: string; currentStageId: string | null } | null = null;
  while (Date.now() < deadline) {
    last = await json<{ status: string; currentStageId: string | null }>(
      await app.request(`/api/features/${featureId}`),
    );
    if (expected.includes(last.status)) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`feature ${featureId} stayed ${last?.status} instead of ${expected.join("|")}`);
}

/** Status is no signal: a card is already "active" on the stage it is leaving. */
async function waitForStage(featureId: string, stageId: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last: { status: string; currentStageId: string | null } | null = null;
  while (Date.now() < deadline) {
    last = await json<{ status: string; currentStageId: string | null }>(
      await app.request(`/api/features/${featureId}`),
    );
    if (last.currentStageId === stageId) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`feature ${featureId} stopped at stage ${last?.currentStageId} (status ${last?.status})`);
}

/** Returns the last trigger seen on timeout, so a regression fails on the real value. */
async function waitForLastTransition(featureId: string, expected: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last: string | undefined;
  while (Date.now() < deadline) {
    const transitions = await json<{ trigger: string; toStageId: string }[]>(
      await app.request(`/api/features/${featureId}/transitions`),
    );
    last = transitions.at(-1)?.trigger;
    if (last === expected) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  return last;
}

async function setupProject(name: string) {
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, localPath: repoDir }),
    }),
  );
  await unassignStages(project.id);
  const pipeline = await json<{ stages: { id: string; name: string; slug: string; position: number }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  return { project, stages: pipeline.stages };
}

async function createFeature(projectId: string, title: string) {
  return json<{ id: string }>(
    await app.request("/api/features", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, title, description: "e2e" }),
    }),
  );
}

async function fakeProfile(name: string) {
  return json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, cli: "fake", model: "fake-1" }),
    }),
  );
}

/** Takes the seeded agents off a project's stages. Tests assign their own fake agent. */
async function unassignStages(projectId: string): Promise<void> {
  const pipeline = await json<{ stages: { id: string }[] }>(
    await app.request(`/api/projects/${projectId}/pipeline`),
  );
  for (const stage of pipeline.stages) {
    await patchStage(stage.id, { defaultAgentProfileId: null });
  }
}

async function patchStage(stageId: string, patch: Record<string, unknown>) {
  return json<{ id: string }>(
    await app.request(`/api/stages/${stageId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );
}

test("local mode reports the acting user as a beta tester", async () => {
  const res = await app.request("/api/flags");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { betaTesters: true, swarms: "open" });
});

test("local mode defaults to personal credentials", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ANTHROPIC_API_KEY", value: "local-secret-value" }),
    }),
  );
  const listed = await json<{ secrets: { id: string; name: string; hint: string }[]; canManage: boolean }>(
    await app.request("/api/secrets"),
  );
  assert.equal(listed.canManage, true);
  assert.equal(listed.secrets.length, 1);
  assert.deepEqual(
    { id: listed.secrets[0]?.id, name: listed.secrets[0]?.name, hint: listed.secrets[0]?.hint },
    { id: created.id, name: "ANTHROPIC_API_KEY", hint: "••••••••alue" },
  );

  const rotated = await json<{ id: string; hint: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ANTHROPIC_API_KEY", value: "rotated-secret-5678" }),
    }),
  );
  assert.equal(rotated.id, created.id, "rotation updates the local credential instead of inserting a duplicate");
  assert.equal(rotated.hint, "••••••••5678");
  assert.equal((await json<{ secrets: unknown[] }>(await app.request("/api/secrets"))).secrets.length, 1);

  const removed = await app.request(`/api/secrets/${rotated.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual(await json(await app.request("/api/secrets")), { secrets: [], canManage: true, canManagePersonal: true, canManageOrg: true, canShareWithOrg: false });
});

test("a saved GitHub token lets local mode publish", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "GITHUB_TOKEN", value: "github_pat_local_publish" }),
    }),
  );
  try {
    const status = await json<{ canPublish: boolean }>(await app.request("/api/github/status"));
    assert.equal(status.canPublish, true);
  } finally {
    const removed = await app.request(`/api/secrets/${created.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
  }
});

/** The sharing path needs a real login on the machine and is verified live. */
test("a run without credentials says so in the transcript", { timeout: 90_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("No key");
  const feature = await createFeature(project.id, "Needs a key");
  const claude = await json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "keyless", cli: "claude-code", model: "claude-opus-5" }),
    }),
  );
  await patchStage(projectStages[0]!.id, { defaultAgentProfileId: claude.id });
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const deadline = Date.now() + 30_000;
  let failed: { status: string; error: string | null } | undefined;
  while (Date.now() < deadline) {
    const { runs } = await json<{ runs: { status: string; error: string | null }[] }>(
      await app.request(`/api/features/${feature.id}`),
    );
    failed = runs[0];
    if (failed && failed.status === "failed") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(failed?.status, "failed");
  assert.match(failed?.error ?? "", /No ANTHROPIC_API_KEY is configured/);
  assert.match(failed?.error ?? "", /bento setup/, "the message points at a door local mode actually has");

  const { runs } = await json<{ runs: { id: string }[] }>(await app.request(`/api/features/${feature.id}`));
  const transcript = await (await app.request(`/api/runs/${runs[0]!.id}/transcript`)).text();
  assert.match(transcript, /system> No ANTHROPIC_API_KEY/, "the reason is in the transcript, not a column nobody renders");
});

test("a card's committed changes and artifacts can be read back", async () => {
  const { project } = await setupProject("Changes read-back");
  const feature = await createFeature(project.id, "Readable changes");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const { branchName } = await json<{ branchName: string }>(await app.request(`/api/features/${feature.id}`));
  assert.ok(branchName, "advancing assigns the branch");

  await run("git", ["-C", repoDir, "checkout", "-qb", branchName]);
  await writeFile(path.join(repoDir, "sites.ts"), "export const sites = [];\n");
  await run("git", ["-C", repoDir, "add", "-A"]);
  await run("git", ["-C", repoDir, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "add sites"]);
  await mkdir(path.join(repoDir, "docs", "bento"), { recursive: true });
  await writeFile(path.join(repoDir, "docs", "bento", "product-investigation.md"), "# Findings\nShip it.\n");
  await run("git", ["-C", repoDir, "add", "-A"]);
  await run("git", ["-C", repoDir, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "notes"]);
  await run("git", ["-C", repoDir, "checkout", "-q", "main"]);

  const changes = await json<{
    repositories: {
      name: string;
      files: { path: string }[];
      diff: string;
      artifacts: { path: string; content: string }[];
    }[];
  }>(await app.request(`/api/features/${feature.id}/changes`));
  assert.equal(changes.repositories.length, 1);
  const repo = changes.repositories[0]!;
  assert.ok(repo.files.some((f) => f.path === "sites.ts"), "the changed file is listed");
  assert.match(repo.diff, /export const sites/, "the diff carries the change itself");
  assert.equal(repo.artifacts[0]?.path, "docs/bento/product-investigation.md");
  assert.match(repo.artifacts[0]?.content ?? "", /Ship it/, "the write-up is readable in full");
});

/** The diff base is the fork point, not the default branch's merge-base. */
/** Real capture, store and routes, with headers that keep agent bytes inert. */
test("a run's artifacts are captured, listed, and served safely", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Artifact capture");
  const feature = await createFeature(project.id, "Artifact card");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const profile = await fakeProfile("artifact-fake");
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "make ARTIFACT files" }),
    }),
  );
  assert.equal(await waitForRun(run.id), "succeeded");

  const listed = await json<{ id: string; path: string; kind: string; mime: string; size: number }[]>(
    await app.request(`/api/features/${feature.id}/artifacts`),
  );
  const plan = listed.find((a) => a.path === "artifacts/fake-plan.md");
  const shot = listed.find((a) => a.path === "artifacts/fake-shot.png");
  assert.ok(plan, `the markdown artifact is listed, got ${JSON.stringify(listed)}`);
  assert.ok(shot, "the image artifact is listed");
  assert.equal(plan.kind, "markdown");
  assert.equal(shot.kind, "image");

  const boards = await ctx.db
    .select({ type: runArtifacts.type })
    .from(runArtifacts)
    .where(eq(runArtifacts.featureId, feature.id));
  assert.ok(boards.length >= 2);
  assert.ok(boards.every((row) => row.type === "pipeline"), "a card's artifacts are the pipeline's, said outright");

  const planBody = await app.request(`/api/artifacts/${plan.id}/content`);
  assert.equal(planBody.status, 200);
  assert.equal(planBody.headers.get("content-type"), "text/markdown");
  assert.equal(planBody.headers.get("content-security-policy"), "sandbox");
  assert.equal(planBody.headers.get("x-content-type-options"), "nosniff");
  assert.match(await planBody.text(), /Fake plan/);

  const shotBody = await app.request(`/api/artifacts/${shot.id}/content`);
  assert.equal(shotBody.status, 200);
  assert.equal(shotBody.headers.get("content-type"), "image/png");
  assert.equal(await shotBody.text(), "not-really-a-png");

  // Captured files leave the workspace, or the next run would capture them
  // again.
  const leftBehind = await readdir(path.join(ctx.worktrees.workspacePath(feature.id), "artifacts")).catch(
    () => [] as string[],
  );
  assert.deepEqual(leftBehind, [], "captured files are removed from the artifacts directory");
});

test("a session starts an agent without a stage and stays in the backlog", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Standalone session");
  const start = (prompt: string) =>
    app.request(`/api/projects/${project.id}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cli: "fake", model: "fake-session-1", prompt }),
    });

  const res = await start("Where does the login flow live?\nJust explain it.");
  assert.equal(res.status, 201, await res.clone().text());
  const first = (await res.json()) as { featureId: string; run: { id: string; agentProfileId: string } };
  assert.equal(await waitForRun(first.run.id), "succeeded");

  const [card] = await ctx.db.select().from(features).where(eq(features.id, first.featureId));
  assert.ok(card);
  assert.equal(card.standalone, true);
  assert.equal(card.currentStageId, null, "a session never enters a stage on its own");
  assert.equal(card.status, "backlog");
  assert.equal(card.title, "Where does the login flow live?");
  assert.match(card.description, /Just explain it\./);
  assert.ok(card.branchName, "the session has a branch of its own from the start");

  const transitions = await json<unknown[]>(await app.request(`/api/features/${first.featureId}/transitions`));
  assert.deepEqual(transitions, []);

  // The same harness and model pair reuses the agent profile.
  const [profile] = await ctx.db.select().from(agentProfiles).where(eq(agentProfiles.id, first.run.agentProfileId));
  assert.equal(profile?.cli, "fake");
  assert.equal(profile?.model, "fake-session-1");
  const again = await start("And the logout flow?");
  assert.equal(again.status, 201);
  const second = (await again.json()) as { featureId: string; run: { id: string; agentProfileId: string } };
  assert.equal(second.run.agentProfileId, first.run.agentProfileId);
  assert.notEqual(second.featureId, first.featureId, "every session is its own conversation");
  assert.equal(await waitForRun(second.run.id), "succeeded");

  const followUp = await app.request(`/api/features/${first.featureId}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Thanks, one more question" }),
  });
  assert.equal(followUp.status, 201, await followUp.clone().text());
  const resumed = (await followUp.json()) as { run: { id: string; agentProfileId: string } };
  assert.equal(resumed.run.agentProfileId, first.run.agentProfileId);
  assert.equal(await waitForRun(resumed.run.id), "succeeded");
  const [after] = await ctx.db.select().from(features).where(eq(features.id, first.featureId));
  assert.equal(after?.currentStageId, null);

  const listed = await json<{ sessions: { featureId: string }[] }>(
    await app.request(`/api/projects/${project.id}/sessions`),
  );
  assert.deepEqual(
    new Set(listed.sessions.map((s) => s.featureId)),
    new Set([first.featureId, second.featureId]),
  );

  const sessionIds = async (query = "") =>
    (await json<{ sessions: { featureId: string }[] }>(await app.request(`/api/projects/${project.id}/sessions${query}`))).sessions.map(
      (s) => s.featureId,
    );
  const archived = await app.request(`/api/features/${first.featureId}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.deepEqual(await sessionIds(), [second.featureId], "an archived session leaves the list");
  const archivedCount = async () =>
    (await json<{ archivedCount: number }>(await app.request(`/api/projects/${project.id}/sessions`))).archivedCount;
  assert.equal(await archivedCount(), 1);
  assert.deepEqual(await sessionIds("?archived=true"), [first.featureId]);
  assert.deepEqual(await sessionIds("?archived=true&q=LOGIN%20flow"), [first.featureId], "search is by title, any case");
  assert.deepEqual(await sessionIds("?archived=true&q=logout"), []);
  assert.deepEqual(await sessionIds("?archived=true&q=%25"), [], "a wildcard is matched literally");
  const restored = await app.request(`/api/features/${first.featureId}/unarchive`, { method: "POST" });
  assert.equal(restored.status, 200);
  assert.deepEqual(new Set(await sessionIds()), new Set([first.featureId, second.featureId]));
  assert.deepEqual(await sessionIds("?archived=true"), []);
  assert.equal(await archivedCount(), 0);

  const refused = await app.request(`/api/projects/${project.id}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cli: "fake", model: "x", prompt: "   " }),
  });
  assert.equal(refused.status, 400);
});

test("idle sessions follow the project's archive window and can be restored", async (t) => {
  const { project, stages: projectStages } = await setupProject("Session retention");
  const { project: disabled, stages: disabledStages } = await setupProject("No automatic archive");
  const profile = await fakeProfile("Retention fixture");
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const old = ago(31);
  const session = async (title: string, options: {
    projectId?: string; card?: Partial<typeof features.$inferInsert>; run?: Partial<typeof agentRuns.$inferInsert>;
  } = {}) => {
    const card = await createFeature(options.projectId ?? project.id, title);
    await ctx.db.update(features).set({ standalone: true, updatedAt: old, ...options.card }).where(eq(features.id, card.id));
    await ctx.db.insert(agentRuns).values({
      type: "pipeline", featureId: card.id, agentProfileId: profile.id, prompt: "fixture",
      stageId: (options.projectId === disabled.id ? disabledStages : projectStages)[0]!.id,
      status: "succeeded", executor: "runner", queuedAt: old, endedAt: old, ...options.run,
    });
    return card.id;
  };
  const stale = await session("Idle for 31 days");
  const boundary = await session("Exactly 30 days", { card: { updatedAt: ago(30) } });
  const recent = await session("Idle for 10 days", { run: { endedAt: ago(10) } });
  await session("Active", { run: { status: "running", endedAt: null } });
  const pending = await session("Has a pending message");
  // Later recovery tests sweep the shared database for pending replies.
  t.after(async () => {
    await ctx.db.delete(featureMessages).where(eq(featureMessages.featureId, pending));
  });
  await ctx.db.insert(featureMessages).values({ featureId: pending, text: "Still waiting", status: "queued", createdAt: old });
  const messaged = await session("Recent message");
  await ctx.db.insert(featureMessages).values({ featureId: messaged, text: "Recently delivered", status: "delivered", createdAt: ago(1) });
  await session("Workstream", { card: { kind: "coordinator" } });
  await session("Pipeline card", { card: { currentStageId: projectStages[0]!.id } });
  const alreadyArchived = await session("Manually archived", { card: { archivedAt: old } });
  const optOut = await session("Idle but opted out", { projectId: disabled.id });

  const url = (id: string) => `/api/projects/${id}`;
  const setting = (id: string, days: number) => app.request(url(id), {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionAutoArchiveDays: days }),
  });
  assert.equal((await json<{ sessionAutoArchiveDays: number }>(await app.request(url(project.id)))).sessionAutoArchiveDays, 30);
  for (const invalid of [-1, 2.5, 3651]) assert.equal((await setting(project.id, invalid)).status, 400);
  assert.equal((await json<{ sessionAutoArchiveDays: number }>(await setting(disabled.id, 0))).sessionAutoArchiveDays, 0);
  const archivedIds = async (id: string) => new Set((await json<{ sessions: { featureId: string }[] }>(
    await app.request(`${url(id)}/sessions?archived=true`),
  )).sessions.map(({ featureId }) => featureId));
  const events: string[] = [];
  const unsubscribe = ctx.bus.onBoardEvent(project.id, (event) => {
    if (event.type === "feature_updated") events.push(event.featureId);
  });
  try {
    await archiveIdleSessions(ctx, now);
    await archiveIdleSessions(ctx, now);
    assert.deepEqual(events, [stale], "only newly archived sessions announce an update");
    assert.deepEqual(await archivedIds(project.id), new Set([stale, alreadyArchived]));
    assert.deepEqual(await archivedIds(disabled.id), new Set());
  } finally {
    unsubscribe();
  }
  assert.equal((await app.request(`/api/features/${stale}/unarchive`, { method: "POST" })).status, 200);
  await setting(project.id, 7);
  await setting(disabled.id, 7);
  await archiveIdleSessions(ctx, now);
  assert.deepEqual(await archivedIds(project.id), new Set([boundary, recent, alreadyArchived]));
  assert.deepEqual(await archivedIds(disabled.id), new Set([optOut]));
});

test("a project started with a new repository runs an agent in it", { timeout: 90_000 }, async () => {
  const both = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Both", localPath: repoDir, newRepository: true }),
  });
  assert.equal(both.status, 400, "a chosen repository and a new one are refused together");

  const res = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fresh Start", newRepository: true }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const project = (await res.json()) as { id: string; localPath: string; defaultBranch: string };
  assert.equal(project.defaultBranch, "main");
  assert.equal(path.dirname(project.localPath), path.join(ctx.env.BENTO_DATA_DIR, "repositories"));
  assert.equal(path.basename(project.localPath), "fresh-start");
  const [repo] = await json<{ localPath: string; repoUrl: string | null }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(repo?.localPath, project.localPath);
  assert.equal(repo?.repoUrl, null);
  assert.deepEqual(await readdir(project.localPath), [".git"], "the folder starts empty");

  const again = await json<{ localPath: string }>(await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fresh Start", newRepository: true }),
  }));
  assert.equal(path.basename(again.localPath), "fresh-start-2", "a second project of the same name gets its own folder");

  const started = await app.request(`/api/projects/${project.id}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cli: "fake", model: "fake-session-1", prompt: "Start a new app here" }),
  });
  assert.equal(started.status, 201, await started.clone().text());
  const { featureId, run: firstRun } = (await started.json()) as { featureId: string; run: { id: string } };
  assert.equal(await waitForRun(firstRun.id), "succeeded");
  const [card] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  const { stdout } = await run("git", ["-C", project.localPath, "rev-list", "--count", `main..${card!.branchName}`]);
  assert.ok(Number(stdout.trim()) >= 1, "the agent's commit is on the session's branch");
});

test("files sent with a session's first message reach its workspace and its prompt", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Session first message files");
  const res = await app.request(`/api/projects/${project.id}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cli: "fake",
      model: "fake-session-files",
      prompt: "What is in this file?",
      attachments: [{ name: "notes one.txt", mime: "text/plain", data: Buffer.from("attached bytes").toString("base64") }],
    }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const { run } = (await res.json()) as { run: { id: string } };
  assert.equal(await waitForRun(run.id), "succeeded");

  const [row] = await ctx.db.select({ inputFiles: agentRuns.inputFiles, featureId: agentRuns.featureId }).from(agentRuns).where(eq(agentRuns.id, run.id));
  assert.equal(row?.inputFiles, null, "placed files are no longer waiting");
  const workspace = ctx.worktrees.workspacePath(row!.featureId!);
  const inputs = (await readdir(workspace)).filter((name) => name.startsWith(".bento-input-"));
  assert.equal(inputs.length, 1, "the files are in one folder of the workspace");
  assert.equal(await readFile(path.join(workspace, inputs[0]!, "1-notes_one.txt"), "utf8"), "attached bytes");
});

test("GET /api/projects/:id/artifacts aggregates pipeline cards without leaking content", async () => {
  const { project, stages: projectStages } = await setupProject("Artifact aggregate");
  const older = await createFeature(project.id, "Older card");
  const newer = await createFeature(project.id, "Newer card");
  const profile = await fakeProfile("aggregate-fake");
  const [runOld, runNew] = await ctx.db.insert(agentRuns).values(
    [older, newer].map((feature) => ({
      type: "pipeline" as const, featureId: feature.id, stageId: projectStages[0]!.id,
      agentProfileId: profile.id, prompt: "", status: "succeeded" as const, executor: "server" as const,
    })),
  ).returning();

  const longBody = "x".repeat(2500);
  await ctx.db.insert(runArtifacts).values([
    {
      runId: runOld!.id,
      type: "pipeline",
      featureId: older.id,
      stageSlug: "plan",
      stageName: "Plan",
      path: "artifacts/old.md",
      kind: "markdown",
      mime: "text/markdown",
      size: 3,
      content: "old",
      createdAt: new Date("2024-01-02T12:00:00.000Z"),
    },
    {
      runId: runNew!.id,
      type: "pipeline",
      featureId: newer.id,
      stageSlug: "plan",
      stageName: "Plan",
      path: "artifacts/newest.md",
      kind: "markdown",
      mime: "text/markdown",
      size: longBody.length,
      content: longBody,
      createdAt: new Date("2025-06-01T12:00:00.000Z"),
    },
    {
      runId: runNew!.id,
      type: "pipeline",
      featureId: newer.id,
      stageSlug: "plan",
      stageName: "Plan",
      path: "artifacts/diagram.mmd",
      kind: "mermaid",
      mime: "text/plain",
      size: 4,
      content: "graph TD",
      createdAt: new Date("2025-05-01T12:00:00.000Z"),
    },
  ]);

  const blank = await setupProject("Empty artifacts");
  assert.deepEqual(await json<unknown[]>(await app.request(`/api/projects/${blank.project.id}/artifacts`)), []);

  const listed = await json<
    {
      featureId: string;
      title: string;
      artifactCount: number;
      kinds: string[];
      latestCreatedAt: string;
      paths: string[];
      preview: { artifactId: string; kind: string; markdownExcerpt?: string; content?: string; storageKey?: string };
    }[]
  >(await app.request(`/api/projects/${project.id}/artifacts`));

  assert.equal(listed.length, 2);
  assert.deepEqual(
    listed.map((row) => row.title),
    ["Newer card", "Older card"],
  );
  assert.equal(listed[0]!.artifactCount, 2);
  assert.deepEqual(listed[0]!.kinds, ["markdown", "mermaid"]);
  assert.deepEqual(listed[0]!.paths, ["artifacts/newest.md", "artifacts/diagram.mmd"], "every file name, newest first");
  assert.deepEqual(listed[1]!.paths, ["artifacts/old.md"]);
  assert.equal(listed[0]!.preview.kind, "markdown");
  assert.ok(listed[0]!.preview.markdownExcerpt);
  assert.equal(listed[0]!.preview.markdownExcerpt!.length, 2000);
  assert.equal("content" in listed[0]!.preview, false);
  assert.equal("storageKey" in listed[0]!, false);
  for (const row of listed) {
    assert.equal(typeof row.artifactCount, "number");
    assert.ok(!("content" in row));
    assert.ok(!("storageKey" in row));
  }
});

test("a card's sandbox wait is measured from queueing, new first and reused after", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Sandbox wait");
  const feature = await createFeature(project.id, "Timed card");
  const firstStage = stages[0]!;
  const profile = await fakeProfile("timed-fake");
  const readyEvents = () => analytics.events.filter((e) => e.event === SANDBOX_READY_EVENT);
  const startRun = async () =>
    json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "hello" }),
      }),
    );

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const before = readyEvents().length;
  const first = await startRun();
  assert.equal(await waitForRun(first.id), "succeeded");

  const firstEvents = readyEvents().slice(before);
  assert.equal(firstEvents.length, 1, "one sandbox ready event per run whose agent came up");
  const made = firstEvents[0]!;
  assert.equal(made.userId, ctx.userId);
  assert.equal(made.properties?.run_id, first.id);
  assert.equal(made.properties?.role, "stage");
  assert.equal(made.properties?.feature_id, feature.id);
  assert.equal(made.properties?.stage_id, firstStage.id);
  assert.equal(made.properties?.project_id, project.id);
  assert.equal(made.properties?.provider, "local-process");
  assert.equal(made.properties?.sandbox_origin, "new");
  assert.equal("sandbox_reused" in (made.properties ?? {}), false, "one property says what the machine was");
  const duration = made.properties?.duration_ms as number;
  const queueWait = made.properties?.queue_wait_ms as number;
  const provision = made.properties?.provision_ms as number;
  assert.ok(Number.isInteger(duration) && duration >= 0, `duration_ms is whole milliseconds, got ${duration}`);
  assert.ok(Number.isInteger(queueWait) && queueWait >= 0, `queue_wait_ms is whole milliseconds, got ${queueWait}`);
  assert.ok(Number.isInteger(provision) && provision >= 0, `provision_ms is whole milliseconds, got ${provision}`);
  // Every term is a database or monotonic interval, so the wall clock cannot
  // break this.
  assert.ok(queueWait <= duration, "the queue's share is inside the whole wait");
  assert.ok(provision <= duration - queueWait, "the driver's share is inside the time since the claim");

  const provisioned = analytics.events.filter(
    (e) => e.event === SANDBOX_PROVISIONED_EVENT && e.properties?.run_id === first.id,
  );
  assert.equal(provisioned.length, 1, "one provision event per run that provisioned");
  assert.equal(provisioned[0]!.properties?.role, "stage");
  assert.equal(provisioned[0]!.properties?.run_type, "pipeline");
  assert.equal(provisioned[0]!.properties?.provider, "local-process");
  const [firstRow] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, first.id));
  assert.equal(firstRow?.sandboxProvider, "local-process");
  await ctx.db.update(agentRuns).set({
    sandboxExecution: { provider: "modal", id: "/var/bento/exec/private-session", sandboxId: firstRow!.sandboxId!, generation: 1 },
  }).where(eq(agentRuns.id, first.id));
  const runBody = await json<{ sandboxProvider: string | null }>(await app.request(`/api/runs/${first.id}`));
  assert.equal("sandboxExecution" in runBody, false, "native execution identity stays internal even for beta testers");
  assert.equal(runBody.sandboxProvider, "local-process", "the run route says which provider ran it");
  const card = await json<{ runs: { id: string; sandboxProvider: string | null }[] }>(
    await app.request(`/api/features/${feature.id}`),
  );
  assert.equal(card.runs.find((r) => r.id === first.id)?.sandboxProvider, "local-process", "and so does the card");
  await setLocalBeta(false);
  try {
    const hiddenRun = await json<Record<string, unknown>>(await app.request(`/api/runs/${first.id}`));
    assert.equal("sandboxProvider" in hiddenRun, false, "the run route leaves it out");
    assert.equal("sandboxExecution" in hiddenRun, false, "nested provider identity cannot bypass the beta flag");
    const hiddenCard = await json<{ runs: Record<string, unknown>[] }>(await app.request(`/api/features/${feature.id}`));
    assert.ok(hiddenCard.runs.length > 0);
    assert.ok(hiddenCard.runs.every((r) => !("sandboxProvider" in r)), "and so does the card");
    assert.ok(hiddenCard.runs.every((r) => !("sandboxExecution" in r)), "card responses also hide recovery identities");
  } finally {
    await setLocalBeta(true);
  }

  const second = await startRun();
  assert.equal(await waitForRun(second.id), "succeeded");
  const secondEvents = readyEvents().slice(before + 1);
  assert.equal(secondEvents.length, 1);
  assert.equal(secondEvents[0]!.properties?.run_id, second.id);
  assert.equal(secondEvents[0]!.properties?.sandbox_origin, "reused");
  assert.equal(secondEvents[0]!.properties?.selection, "existing");
});

test("a run that auto moved from a sprite to Modal records Modal as its provider", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Auto fallback provider");
  const feature = await createFeature(project.id, "Fallback card");
  const profile = await fakeProfile("fallback-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  /* Fly cannot make a sprite, and "Modal" is the local driver under another name. */
  const local = new LocalProcessDriver();
  const sprite = {
    provider: "sprite" as const,
    workspace: "host" as const,
    async provision(): Promise<never> {
      throw new Error("sprites API returned 503");
    },
    exec(): AsyncIterable<never> {
      throw new Error("a sprite that was never made runs nothing");
    },
    async destroy() {},
  } as unknown as SandboxDriver;
  const modal = Object.create(local) as SandboxDriver;
  Object.defineProperty(modal, "provider", { value: "modal" });
  modal.provision = async (spec) => ({ ...(await local.provision(spec)), provider: "modal" });
  const drivers: AppContext["drivers"] = {
    default: sprite,
    get: (provider) => (provider === "sprite" ? sprite : provider === "modal" ? modal : undefined),
    selectable: () => ["sprite", "modal"],
  };
  const failedBefore = analytics.events.length;
  const previousDrivers = ctx.drivers;
  ctx.drivers = drivers;
  try {
    const started = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "hello" }),
      }),
    );
    assert.equal(await waitForRun(started.id), "succeeded");

    const [row] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, started.id));
    assert.equal(row?.sandboxProvider, "modal", "the provider that made the machine, not the first one asked");

    const events = analytics.events.slice(failedBefore);
    const failed = events.filter((e) => e.event === SANDBOX_PROVISION_FAILED_EVENT);
    assert.equal(failed.length, 1, "one failed attempt, and no final: the run got a machine");
    assert.equal(failed[0]?.properties?.kind, "attempt");
    assert.equal(failed[0]?.properties?.provider, "sprite");
    assert.equal(failed[0]?.properties?.next_provider, "modal");
    assert.equal(failed[0]?.properties?.run_id, started.id);
    assert.equal(failed[0]?.properties?.run_type, "pipeline");
    const provisioned = events.filter((e) => e.event === SANDBOX_PROVISIONED_EVENT);
    assert.equal(provisioned[0]?.properties?.provider, "modal");
    assert.equal(provisioned[0]?.properties?.fell_back_from, "sprite");
    assert.equal(provisioned[0]?.properties?.run_id, started.id);
  } finally {
    ctx.drivers = previousDrivers;
  }
});

/** A standing note, like a tool with no MCP support, is not repeated by every follow-up. */
test("a system note an earlier run of the card said is not said again", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Said once");
  const feature = await createFeature(project.id, "Note once");
  const other = await createFeature(project.id, "Another card");
  for (const id of [feature.id, other.id]) await app.request(`/api/features/${id}/advance`, { method: "POST" });
  const fake = await fakeProfile("said-once-fake");
  const start = async (featureId: string) =>
    json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId, agentProfileId: fake.id, prompt: "hello" }),
      }),
    );
  const note = "pi does not support remote MCP servers yet, so this organization's MCP servers are not attached to this run.";
  const card = (featureId: string) => ({ featureId, swarmId: null, swarmTaskId: null });
  const first = await start(feature.id);
  assert.equal(await waitForRun(first.id), "succeeded");
  await appendRunEvent(ctx, first.id, { type: "message", role: "system", text: note });
  const second = await start(feature.id);
  assert.equal(await waitForRun(second.id), "succeeded");
  const elsewhere = await start(other.id);
  assert.equal(await waitForRun(elsewhere.id), "succeeded");

  assert.equal(await saidEarlier(ctx, second.id, card(feature.id), note), true);
  assert.equal(await saidEarlier(ctx, first.id, card(feature.id), note), false, "a run's own line is not an earlier one");
  assert.equal(await saidEarlier(ctx, elsewhere.id, card(other.id), note), false, "another card has not heard it");
  assert.equal(await saidEarlier(ctx, second.id, card(feature.id), "Something else."), false);
});

/** The pipeline's set still travels, as the set to bake into a Modal image. */
test("a run asks its sandbox for its own agent, and names the pipeline's only for the image", { timeout: 90_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Stage agent only");
  const feature = await createFeature(project.id, "One installer");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const profileFor = async (name: string, cli: string) =>
    json<{ id: string }>(
      await app.request("/api/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, cli, model: cli === "fake" ? "fake-1" : "default" }),
      }),
    );
  const fake = await fakeProfile("stage-only-fake");
  const claude = await profileFor("stage-only-claude", "claude-code");
  const codex = await profileFor("stage-only-codex", "codex");
  // Later stages, so nothing starts while the card sits in its first.
  const later = projectStages.slice(-2);
  await patchStage(later[0]!.id, { defaultAgentProfileId: claude.id });
  await patchStage(later[1]!.id, { defaultAgentProfileId: codex.id });

  const local = new LocalProcessDriver();
  const asked: { agentBinaries?: readonly string[]; imageAgentBinaries?: readonly string[] }[] = [];
  const recording = Object.create(local) as SandboxDriver;
  recording.provision = async (spec) => {
    asked.push({
      ...(spec.agentBinaries ? { agentBinaries: spec.agentBinaries } : {}),
      ...(spec.imageAgentBinaries ? { imageAgentBinaries: spec.imageAgentBinaries } : {}),
    });
    return { ...(await local.provision(spec)), provider: "modal" as const };
  };
  // "Modal" is the local driver. The image set exists only when Modal may be
  // used.
  Object.defineProperty(recording, "provider", { value: "modal" });
  const before = analytics.events.length;
  const previousDrivers = ctx.drivers;
  ctx.drivers = {
    default: recording,
    get: (provider) => (provider === "modal" ? recording : undefined),
    selectable: () => ["modal"],
  };
  try {
    const start = async (agentProfileId: string) =>
      json<{ id: string }>(
        await app.request("/api/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ featureId: feature.id, agentProfileId, prompt: "hello" }),
        }),
      );
    const first = await start(fake.id);
    assert.equal(await waitForRun(first.id), "succeeded");
    assert.deepEqual(asked[0], { agentBinaries: [], imageAgentBinaries: ["claude", "codex"] });

    const ready = analytics.events
      .slice(before)
      .find((e) => e.event === SANDBOX_READY_EVENT && e.properties?.run_id === first.id);
    assert.ok(ready, "the run's wait was not reported");
    assert.equal(typeof ready.properties?.prepare_ms, "number", "the wait is not broken down");
    assert.equal(typeof ready.properties?.setup_ms, "number");

    const recorded = await ctx.db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, first.id))
      .orderBy(runEvents.seq);
    const steps = recorded
      .map((row) => row.payload as { type: string; text?: string; progress?: boolean })
      .filter((event) => event.type === "message" && event.progress === true);
    assert.deepEqual(steps.map((event) => event.text), ["Starting agent.", "Agent started."]);

    // This machine has no Codex, but the provision still named that one CLI.
    const second = await start(codex.id);
    await waitForRun(second.id);
    assert.deepEqual(asked[1], { agentBinaries: ["codex"], imageAgentBinaries: ["claude", "codex"] });
  } finally {
    ctx.drivers = previousDrivers;
  }

  const elsewhere = await createFeature(project.id, "No image to bake");
  await app.request(`/api/features/${elsewhere.id}/advance`, { method: "POST" });
  const plain = new LocalProcessDriver();
  const plainAsked: unknown[] = [];
  const provisionPlain = plain.provision.bind(plain);
  plain.provision = async (spec) => {
    plainAsked.push({ agentBinaries: spec.agentBinaries, imageAgentBinaries: spec.imageAgentBinaries });
    return provisionPlain(spec);
  };
  ctx.drivers = singleDriver(plain);
  try {
    const run = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: elsewhere.id, agentProfileId: fake.id, prompt: "hello" }),
      }),
    );
    assert.equal(await waitForRun(run.id), "succeeded");
    assert.deepEqual(plainAsked, [{ agentBinaries: [], imageAgentBinaries: undefined }]);
  } finally {
    ctx.drivers = previousDrivers;
  }
});

test("a run whose sandbox never came up records no provider, and says so once in analytics", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("No provider");
  const feature = await createFeature(project.id, "Nothing provisions");
  const profile = await fakeProfile("down-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const failing = new LocalProcessDriver();
  failing.provision = async () => {
    throw new Error("no machine today");
  };
  const before = analytics.events.length;
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver(failing);
  try {
    const started = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "hello" }),
      }),
    );
    assert.equal(await waitForRun(started.id), "failed");
    const [row] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, started.id));
    assert.equal(row?.sandboxProvider, null);
    const failed = analytics.events
      .slice(before)
      .filter((e) => e.event === SANDBOX_PROVISION_FAILED_EVENT && e.properties?.run_id === started.id);
    assert.deepEqual(
      failed.map((e) => [e.properties?.kind, e.properties?.provider, e.properties?.selection]),
      [
        ["attempt", "local-process", "default"],
        ["final", "local-process", "default"],
      ],
    );
    assert.equal(failed[1]?.properties?.feature_id, feature.id);
    assert.equal(failed[1]?.properties?.project_id, project.id);
    assert.equal(failed[1]?.properties?.role, "stage");
  } finally {
    ctx.drivers = previousDrivers;
  }
});

test("a run is free for a stopped sandbox only when the provider confirms it stopped", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Stopped sandbox");
  const profile = await fakeProfile("stopped-fake");
  const runEndingWithStopWords = async (machineUp: boolean) => {
    const feature = await createFeature(project.id, `stop words, machine ${machineUp ? "up" : "down"}`);
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
    const driver = new LocalProcessDriver();
    const exec = driver.exec.bind(driver);
    driver.exec = (handle, argv, opts) => {
      if (!argv.join(" ").includes("fake-session-1")) return exec(handle, argv, opts);
      return (async function* () {
        yield { kind: "stderr" as const, data: SANDBOX_STOPPED_MESSAGE };
        yield { kind: "exit" as const, exitCode: -1 };
      })();
    };
    driver.running = async () => machineUp;
    const previousDrivers = ctx.drivers;
    ctx.drivers = singleDriver(driver);
    try {
      const started = await json<{ id: string }>(
        await app.request("/api/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "hello" }),
        }),
      );
      assert.equal(await waitForRun(started.id), "failed");
      const [row] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, started.id));
      return row!;
    } finally {
      ctx.drivers = previousDrivers;
    }
  };

  const spoofed = await runEndingWithStopWords(true);
  assert.equal(spoofed.billable, true, "an agent that prints the words while its machine is up is billed");
  const stopped = await runEndingWithStopWords(false);
  assert.equal(stopped.billable, false, "a machine the provider says is down is not billed");
  assert.match(stopped.error ?? "", /^The sandbox stopped while the agent was running/);
});

test("changes exclude work inherited from the branch point", async () => {
  const { project } = await setupProject("Fork point");
  const feature = await createFeature(project.id, "Fork point card");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const { branchName } = await json<{ branchName: string }>(await app.request(`/api/features/${feature.id}`));

  const commit = async (message: string) => {
    await run("git", ["-C", repoDir, "add", "-A"]);
    await run("git", ["-C", repoDir, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", message]);
  };
  await run("git", ["-C", repoDir, "checkout", "-qb", "side/unmerged"]);
  await writeFile(path.join(repoDir, "inherited.ts"), "export const inherited = true;\n");
  await commit("side work");
  await run("git", ["-C", repoDir, "checkout", "-qb", branchName]);
  await writeFile(path.join(repoDir, "mine.ts"), "export const mine = true;\n");
  await commit("card work");
  await run("git", ["-C", repoDir, "checkout", "-q", "main"]);

  const changes = await json<{ repositories: { files: { path: string }[] }[] }>(
    await app.request(`/api/features/${feature.id}/changes`),
  );
  const paths = changes.repositories[0]?.files.map((f) => f.path) ?? [];
  assert.deepEqual(paths, ["mine.ts"], "only the card's own commits count as its changes");
});

test("a project can be renamed, and removing it takes its board", async () => {
  const { project } = await setupProject("Working title");
  const feature = await createFeature(project.id, "Card that goes with it");

  const renamed = await json<{ name: string; autoStartPipeline: boolean }>(
    await app.request(`/api/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "  Payments revamp  " }),
    }),
  );
  assert.equal(renamed.name, "Payments revamp", "the stored name is trimmed");
  assert.equal(renamed.autoStartPipeline, false, "a new project waits for a person by default");

  const blank = await app.request(`/api/projects/${project.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "   " }),
  });
  assert.equal(blank.status, 400, "a name of only spaces is not a name");

  const toggled = await json<{ name: string; autoStartPipeline: boolean }>(
    await app.request(`/api/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoStartPipeline: true }),
    }),
  );
  assert.equal(toggled.autoStartPipeline, true);
  assert.equal(toggled.name, "Payments revamp", "a settings write leaves the name alone");

  const removed = await json<{ deletedCards: number }>(
    await app.request(`/api/projects/${project.id}`, { method: "DELETE" }),
  );
  assert.equal(removed.deletedCards, 1, "the delete says how much board went with it");

  assert.equal((await app.request(`/api/projects/${project.id}`)).status, 404);
  assert.equal(
    (await app.request(`/api/features/${feature.id}`)).status,
    404,
    "the cards go with the project rather than outliving it",
  );
  assert.equal((await app.request(`/api/projects/${project.id}`, { method: "DELETE" })).status, 404);
});

test("stages can be added, and removed only when empty", async () => {
  const { project, stages: initial } = await setupProject("Editable pipeline");
  const pipeline = await json<{ id: string }>(await app.request(`/api/projects/${project.id}/pipeline`));

  const created = await json<{ id: string; position: number; name: string; gateType: string }>(
    await app.request("/api/stages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pipelineId: pipeline.id, name: "Security review" }),
    }),
  );
  assert.equal(created.name, "Security review");
  assert.equal(created.position, initial.length, "the new stage joins at the end");
  assert.equal(created.gateType, "manual", "new stages wait for a person until told otherwise");

  const feature = await createFeature(project.id, "Occupier");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const refused = await app.request(`/api/stages/${initial[0]!.id}`, { method: "DELETE" });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /move them first/);

  const removed = await app.request(`/api/stages/${created.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const after = await json<{ stages: { id: string }[] }>(await app.request(`/api/projects/${project.id}/pipeline`));
  assert.ok(!after.stages.some((s) => s.id === created.id));
});

test("patching a stage emits one stage_updated board event", async () => {
  const { project, stages } = await setupProject("Stage agent emit");
  const stage = stages[0]!;
  const profile = await fakeProfile("board-agent");
  const received: unknown[] = [];
  const off = ctx.bus.onBoardEvent(project.id, (event) => received.push(event));
  try {
    await patchStage(stage.id, { defaultAgentProfileId: profile.id });
  } finally {
    off();
  }
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { type: "stage_updated", projectId: project.id, stageId: stage.id });
});

/** The fake's LIVE mode reads stdin lines and answers each with a turn. */
test("a live session hears messages mid-run without a second run", { timeout: 120_000 }, async () => {
  const { project } = await setupProject("Live session");
  const feature = await createFeature(project.id, "Live card");
  const profile = await fakeProfile("live-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const first = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "LIVE hello" }),
    }),
  );

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await json<{ status: string }>(await app.request(`/api/runs/${first.id}`));
    if (current.status === "running") break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const sent = await json<{ queued: boolean; live?: boolean; delivery?: string }>(
    await app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "change of plan" }),
    }),
  );
  assert.equal(sent.queued, false, "a live session hears the message now");
  assert.equal(sent.live, true);
  assert.equal(sent.delivery, "queue", "the fake declares queue-behind-turn semantics");
  const parked = await json<{ pending: { text: string }[] }>(await app.request(`/api/features/${feature.id}/conversation`));
  assert.deepEqual(parked.pending, [], "a message the agent has is not also shown as waiting");

  assert.equal(await waitForRun(first.id, 90_000), "succeeded");
  const { runs } = await json<{ runs: unknown[] }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(runs.length, 1, "the conversation stayed inside one run");

  const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
  assert.match(transcript, /you> change of plan/, "the user's line is in the conversation");
  const turns = transcript.match(/\[done/g)?.length ?? 0;
  assert.equal(turns >= 2, true, "the second message produced a second turn in the same run");
});

test("a message sent after the browser changed starts the agent again, with its session", { timeout: 120_000 }, async () => {
  const { project } = await setupProject("Browser change");
  const feature = await createFeature(project.id, "Browser card");
  const profile = await fakeProfile("browser-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const send = (method: string, path: string, body: object) =>
    app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const first = await json<{ id: string }>(await send("POST", "/api/runs", { featureId: feature.id, agentProfileId: profile.id, prompt: "LIVE hello" }));
  const deadline = Date.now() + 30_000;
  while (!ctx.liveInputs.has(first.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await json(await send("PUT", `/api/features/${feature.id}/browser`, { browser: "bento" }));
  await json(await send("POST", `/api/features/${feature.id}/message`, { text: "open the page" }));

  assert.equal(await waitForRun(first.id, 60_000), "succeeded");
  const old = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
  assert.doesNotMatch(old, /open the page/, "the agent without a browser never heard it");
  let runs: { id: string; cliSessionId: string | null }[] = [];
  while (runs.length < 2 && Date.now() < deadline + 30_000) {
    ({ runs } = await json<{ runs: typeof runs }>(await app.request(`/api/features/${feature.id}`)));
    await new Promise((r) => setTimeout(r, 100));
  }
  const next = runs.find((r) => r.id !== first.id);
  assert.ok(next, "a second run took the message");
  assert.equal(await waitForRun(next.id, 60_000), "succeeded");
  assert.match(await (await app.request(`/api/runs/${next.id}/transcript`)).text(), /you> open the page/);
});

test("a live session stays open after a turn so a later message needs no second run", { timeout: 120_000 }, async () => {
  const previousIdle = ctx.env.BENTO_LIVE_IDLE_SEC;
  ctx.env.BENTO_LIVE_IDLE_SEC = 20;
  try {
    const { project } = await setupProject("Live idle hold");
    const feature = await createFeature(project.id, "Idle card");
    const profile = await fakeProfile("idle-fake");
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

    const first = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "LIVE hello" }),
      }),
    );

    const deadline = Date.now() + 30_000;
    let sawFirstTurn = false;
    while (Date.now() < deadline) {
      const current = await json<{ status: string }>(await app.request(`/api/runs/${first.id}`));
      const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
      if (current.status === "running" && /\[done/.test(transcript)) {
        sawFirstTurn = true;
        break;
      }
      if (TERMINAL_STATUSES.includes(current.status)) {
        assert.fail(`the run ended (${current.status}) before the idle window could hold it`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(sawFirstTurn, "the first turn finished while the run stayed open");

    const sent = await json<{ queued: boolean; live?: boolean }>(
      await app.request(`/api/features/${feature.id}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "keep going" }),
      }),
    );
    assert.equal(sent.queued, false, "the waiting session heard the message now");
    assert.equal(sent.live, true);

    assert.equal(await waitForRun(first.id, 90_000), "succeeded");
    const { runs } = await json<{ runs: unknown[] }>(await app.request(`/api/features/${feature.id}`));
    assert.equal(runs.length, 1, "the later message stayed inside the same run");
    const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
    assert.match(transcript, /you> keep going/);
    const turns = transcript.match(/\[done/g)?.length ?? 0;
    assert.equal(turns >= 2, true, "the later message produced a second turn");
    assert.doesNotMatch(transcript, /The agent is waiting|run ends after/, "a card is one conversation: the hold is not narrated");
  } finally {
    ctx.env.BENTO_LIVE_IDLE_SEC = previousIdle;
  }
});

/** With nobody writing, the run closes as stopped, never failed. */
test("an interrupted live run that hears nothing is stopped, not failed, and the next message carries on", { timeout: 120_000 }, async () => {
  const previousIdle = ctx.env.BENTO_LIVE_IDLE_SEC;
  ctx.env.BENTO_LIVE_IDLE_SEC = 3;
  try {
    const { project } = await setupProject("Live interrupt");
    const feature = await createFeature(project.id, "Interrupt card");
    const profile = await fakeProfile("interrupt-fake");
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
    const before = await json<{ currentStageId: string | null }>(await app.request(`/api/features/${feature.id}`));

    const first = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "LIVE INTERRUPTIBLE SLOW work" }),
      }),
    );

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const current = await json<{ status: string }>(await app.request(`/api/runs/${first.id}`));
      const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
      if (current.status === "running" && /Heard\./.test(transcript)) break;
      if (TERMINAL_STATUSES.includes(current.status)) assert.fail(`the run ended (${current.status}) before it could be interrupted`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const stream = await app.request(`/api/runs/${first.id}/events`);
    const frames = sseFrames(stream.body!);
    const turns: string[] = [];
    const reading = (async () => {
      for (let frame = await frames.next(); frame && frame.event !== "done"; frame = await frames.next()) {
        if (frame.event === "run_turn") turns.push((JSON.parse(frame.data) as { state: string }).state);
      }
    })();

    const stopped = await app.request(`/api/runs/${first.id}/interrupt`, { method: "POST" });
    assert.equal(stopped.status, 200, await stopped.clone().text());
    assert.deepEqual(await stopped.json(), { interrupted: true, outcome: "sent" });

    const waitUntil = Date.now() + 30_000;
    while (!turns.includes("waiting")) {
      assert.ok(Date.now() < waitUntil, "the interrupted turn ended");
      await new Promise((r) => setTimeout(r, 100));
    }
    const again = await app.request(`/api/runs/${first.id}/interrupt`, { method: "POST" });
    assert.deepEqual(await again.json(), { interrupted: false, outcome: "waiting" });

    assert.equal(await waitForRun(first.id, 60_000), "cancelled", "stopped by a person and left: not a failure");
    await reading;
    assert.deepEqual(turns, ["working", "waiting"], "working as the stream opened, waiting once the interrupted turn ended");
    const run = await json<{ error: string | null; cliSessionId: string | null; costUsd: string | null }>(await app.request(`/api/runs/${first.id}`));
    assert.equal(run.error, null, "nothing failed");
    assert.equal(Number(run.costUsd), 0.02, "the work before the interrupt is recorded like any finished run's");
    assert.equal(run.cliSessionId, "fake-live-1", "the session the next message continues");
    const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
    assert.match(transcript, /\[turn stopped\]/);
    assert.doesNotMatch(transcript, /agent run will end/, "a stopped turn does not narrate the run's end");
    assert.match(transcript, /Session paused\. Your next message will resume it\./);
    assert.doesNotMatch(transcript, /\[failed/);
    const after = await json<{ currentStageId: string | null }>(await app.request(`/api/features/${feature.id}`));
    assert.equal(after.currentStageId, before.currentStageId, "the card did not advance on a stopped run");

    const sent = await json<{ queued: boolean }>(
      await app.request(`/api/features/${feature.id}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "carry on, differently" }),
      }),
    );
    assert.equal(sent.queued, false, "the message started the next run rather than waiting");
    const { runs } = await json<{ runs: { id: string; status: string }[] }>(await app.request(`/api/features/${feature.id}`));
    assert.equal(runs.length, 2, "a new run for the next message");
    const next = runs.find((r) => r.id !== first.id)!;
    assert.equal(await waitForRun(next.id, 60_000), "succeeded");
  } finally {
    ctx.env.BENTO_LIVE_IDLE_SEC = previousIdle;
  }
});

/** Reads SSE frames through the parser the api-client ships. */
function sseFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const pending: { event: string; data: string }[] = [];
  return {
    async next(): Promise<{ event: string; data: string } | null> {
      while (pending.length === 0) {
        const { value, done } = await reader.read();
        if (done) return null;
        pending.push(...parser.push(decoder.decode(value, { stream: true })));
      }
      return pending.shift()!;
    },
    async cancel() {
      await reader.cancel().catch(() => {});
    },
  };
}

/** Fragments travel as run_delta frames and are never stored. */
test("the message being typed streams live and is never persisted", { timeout: 120_000 }, async () => {
  const { project } = await setupProject("Delta streaming");
  const feature = await createFeature(project.id, "Typing card");
  const profile = await fakeProfile("delta-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "LIVE hello" }),
    }),
  );

  // Subscribed before the worker picks the run up, to hear the first
  // fragments.
  const live = await app.request(`/api/runs/${run.id}/events?since=0`);
  assert.ok(live.body, "the events endpoint streams");
  const frames = sseFrames(live.body!);
  const deltas: { channel: string; text: string }[] = [];
  let status = "";
  try {
    while (true) {
      const frame = await frames.next();
      assert.ok(frame, "the stream ends with done, not a bare EOF");
      if (frame.event === "run_delta") deltas.push(JSON.parse(frame.data) as { channel: string; text: string });
      if (frame.event === "done") {
        status = (JSON.parse(frame.data) as { status: string }).status;
        break;
      }
    }
  } finally {
    await frames.cancel();
  }
  assert.equal(status, "succeeded");
  assert.ok(
    deltas.some((d) => d.channel === "text" && d.text === "Heard."),
    "the fragment reached the open stream",
  );

  const replay = await app.request(`/api/runs/${run.id}/events?since=0`);
  const replayFrames = sseFrames(replay.body!);
  let sawMessage = false;
  try {
    while (true) {
      const frame = await replayFrames.next();
      assert.ok(frame, "the replay ends with done");
      assert.notEqual(frame.event, "run_delta", "fragments must not survive the run");
      if (frame.event === "run_event" && frame.data.includes("Heard.")) sawMessage = true;
      if (frame.event === "done") break;
    }
  } finally {
    await replayFrames.cancel();
  }
  assert.ok(sawMessage, "the finished message is the durable copy");
});

/** A headless run cannot hear mid-flight. Two messages arrive as one delivery. */
test("a message sent mid-run is queued and delivered when the run ends", { timeout: 120_000 }, async () => {
  const { project } = await setupProject("Queued messages");
  const feature = await createFeature(project.id, "Chatty card");
  const profile = await fakeProfile("queue-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const first = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // SLOW keeps the run alive long enough to talk over it.
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "SLOW keep going" }),
    }),
  );

  const say = (text: string) =>
    app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await json<{ status: string }>(await app.request(`/api/runs/${first.id}`));
    if (current.status === "running") break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const one = await json<{ queued: boolean }>(await say("first thought"));
  assert.equal(one.queued, true, "a message during a run queues instead of demanding a stop");
  const two = await json<{ queued: boolean }>(await say("second thought"));
  assert.equal(two.queued, true);

  await waitForRun(first.id, 90_000);

  let follow: { id: string; prompt: string; cliSessionId: string | null } | undefined;
  const followDeadline = Date.now() + 20_000;
  while (Date.now() < followDeadline && !follow) {
    const { runs } = await json<{ runs: { id: string; prompt: string; cliSessionId: string | null }[] }>(
      await app.request(`/api/features/${feature.id}`),
    );
    follow = runs.find((r) => r.id !== first.id);
    if (!follow) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(follow, "the queued message becomes a run of its own");
  assert.equal(follow.prompt, "first thought\nsecond thought", "messages during one run stack");
  assert.equal(follow.cliSessionId, "fake-session-1", "delivery resumes the same session");

  await waitForRun(follow.id, 90_000);
  const transcript = await (await app.request(`/api/runs/${follow.id}/transcript`)).text();
  assert.match(transcript, /you> first thought/, "the conversation shows the user's line");

  const conversation = await json<{ blocks: { agentName: string; events: { type: string; role?: string; text?: string }[] }[] }>(
    await app.request(`/api/features/${feature.id}/conversation`),
  );
  assert.equal(conversation.blocks.length, 2, "both finished runs are in the conversation");
  assert.equal(conversation.blocks[0]?.agentName, "queue-fake");
  const followEvents = conversation.blocks[1]?.events ?? [];
  assert.ok(
    followEvents.some((e) => e.type === "message" && e.role === "user" && (e.text ?? "").includes("first thought")),
    "the follow-up block carries the user's message",
  );
});

/** The dead session id must be wiped, or every retry resumes it again. */
test("a resume against a lost conversation restarts fresh instead of failing forever", { timeout: 120_000 }, async () => {
  const { project } = await setupProject("Dead session");
  const feature = await createFeature(project.id, "Amnesiac card");
  const profile = await fakeProfile("deadsession-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const first = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "settle in" }),
    }),
  );
  assert.equal(await waitForRun(first.id, 90_000), "succeeded");

  await app.request(`/api/features/${feature.id}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "DEADSESSION carry on" }),
  });

  interface RunRow {
    id: string;
    prompt: string;
    status: string;
    cliSessionId: string | null;
    error: string | null;
    startedBy: string | null;
  }
  let failed: RunRow | undefined;
  let retried: RunRow | undefined;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !(failed && retried?.status === "succeeded")) {
    const { runs } = await json<{ runs: RunRow[] }>(await app.request(`/api/features/${feature.id}`));
    const followUps = runs.filter((r) => r.prompt === "DEADSESSION carry on");
    failed = followUps.find((r) => r.status === "failed");
    retried = followUps.find((r) => r.status === "succeeded");
    if (!(failed && retried)) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(failed, "the dead resume fails");
  assert.match(failed.error ?? "", /No conversation found with session ID/, "the failure names the reason");
  assert.equal(failed.cliSessionId, null, "the dead session id is wiped, so nothing resumes it again");
  assert.ok(retried && retried.id !== failed.id, "a fresh run with the same prompt starts by itself");
  assert.equal(retried.status, "succeeded");
  assert.equal(failed.startedBy, ctx.userId);
  assert.equal(retried.startedBy, failed.startedBy, "automatic retry retains the initiating user");

  const transcript = await (await app.request(`/api/runs/${failed.id}/transcript`)).text();
  assert.match(transcript, /cannot be resumed/, "the transcript says what happened and what happens next");
});

/**
 * Seq is allocated in the database with a retry: two loops can write during a
 * restart.
 */
test("concurrent transcript appends all land, with contiguous seqs", async () => {
  const { project, stages: projectStages } = await setupProject("Concurrent transcript");
  const feature = await createFeature(project.id, "Two writers");
  const profile = await fakeProfile("append-fake");
  const [run] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: projectStages[0]!.id,
      agentProfileId: profile.id,
      prompt: "hold still",
      status: "running",
      executor: "server",
    })
    .returning();

  const writers = 25;
  await Promise.all(
    Array.from({ length: writers }, (_, i) =>
      appendRunEvent(ctx, run!.id, { type: "message", role: "system", text: `line ${i}` }),
    ),
  );

  const rows = await ctx.db
    .select({ seq: runEvents.seq, payload: runEvents.payload })
    .from(runEvents)
    .where(eq(runEvents.runId, run!.id))
    .orderBy(sql`seq`);
  assert.equal(rows.length, writers, "every append landed despite racing for the same seq");
  assert.deepEqual(
    rows.map((r) => r.seq),
    Array.from({ length: writers }, (_, i) => i + 1),
    "seqs are contiguous from 1, with no gaps for a stream cursor to fall into",
  );
  const texts = new Set(rows.map((r) => (r.payload as { text: string }).text));
  assert.equal(texts.size, writers, "no message was lost or duplicated");
});

test("transcript timestamps agree across live events, pages and SSE replay", async () => {
  const { project, stages: projectStages } = await setupProject("Transcript clocks");
  const feature = await createFeature(project.id, "A recorded reply");
  const profile = await fakeProfile("transcript-clock-fake");
  const [run] = await ctx.db.insert(agentRuns).values({
    type: "pipeline", featureId: feature.id, stageId: projectStages[0]!.id,
    agentProfileId: profile.id, prompt: "", status: "succeeded", executor: "server",
  }).returning();
  const live: RecordedRunEvent[] = [];
  const unsubscribe = ctx.bus.onRunEvent(run!.id, (envelope) => live.push(envelope.event));
  try {
    await appendRunEvent(ctx, run!.id, { type: "message", role: "assistant", text: "The recorded reply" });
  } finally {
    unsubscribe();
  }
  const [stored] = await ctx.db.select().from(runEvents).where(eq(runEvents.runId, run!.id));
  assert.equal(live[0]?.recordedAt, stored!.ts.toISOString(), "the live event uses the database clock");
  const page = await app.request(`/api/runs/${run!.id}/events/before?seq=2`);
  assert.equal(page.status, 200);
  const paged = (await page.json()) as { events: RecordedRunEvent[] };
  assert.deepEqual(paged.events, live);
  const stream = await app.request(`/api/runs/${run!.id}/events`);
  const frames = new SseParser().push(await stream.text());
  const replayed = frames.filter((frame) => frame.event === "run_event").map((frame) => JSON.parse(frame.data));
  assert.deepEqual(replayed, live, "reopening the chat preserves the same chronological positions");
});

/** What a detached agent said survives only in the CLI's session record. */
test("resuming a session recovers the messages the agent sent while detached", async () => {
  const { project, stages: projectStages } = await setupProject("Session recovery");
  const feature = await createFeature(project.id, "Went dark");
  const profile = await fakeProfile("recovery-fake");

  const plant = async (status: "failed" | "running") => {
    const [run] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: feature.id,
        stageId: projectStages[0]!.id,
        agentProfileId: profile.id,
        prompt: status === "failed" ? "do the task" : "hello",
        status,
        cliSessionId: "ses_recovery1",
        executor: "server",
      })
      .returning();
    return run!;
  };
  // One message delivered, then two more said after the restart detached the
  // run.
  const interrupted = await plant("failed");
  await appendRunEvent(ctx, interrupted.id, {
    type: "message",
    role: "assistant",
    text: "Reading the code now.",
    raw: { type: "text", part: { id: "prt_1", messageID: "msg_1", type: "text", text: "Reading the code now." } },
  });
  const resumed = await plant("running");

  const workdir = await mkdtemp(path.join(tmpdir(), "bento-recovery-"));
  const logPath = path.join(workdir, "export.json");
  await writeFile(
    logPath,
    JSON.stringify({
      info: { id: "ses_recovery1" },
      messages: [
        {
          info: { role: "assistant", id: "msg_1" },
          parts: [{ type: "text", text: "Reading the code now.", id: "prt_1", messageID: "msg_1" }],
        },
        {
          info: { role: "assistant", id: "msg_2" },
          parts: [{ type: "text", text: "The fix is in, committing.", id: "prt_2", messageID: "msg_2" }],
        },
        {
          info: { role: "assistant", id: "msg_3" },
          parts: [{ type: "text", text: "All done, the branch is ready.", id: "prt_3", messageID: "msg_3" }],
        },
      ],
    }),
  );
  // The real opencode parser and driver. Only the CLI invocation is replaced.
  const adapter = {
    ...opencodeAdapter,
    sessionRecovery: {
      ...opencodeAdapter.sessionRecovery!,
      readLogCommand: () => ["cat", logPath],
    },
  };
  const handle: SandboxHandle = { externalId: "local-recovery", provider: "local-process", workdir };

  const recoverArgs = {
    driver: ctx.drivers.default,
    handle,
    adapter,
    featureId: feature.id,
    runId: resumed.id,
    sessionId: "ses_recovery1",
    cwd: workdir,
  };
  await recoverMissedMessages(ctx, recoverArgs);

  const transcript = async () =>
    (
      await ctx.db
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(eq(runEvents.runId, resumed.id))
        .orderBy(sql`seq`)
    ).map((r) => r.payload as { role?: string; text?: string });

  const first = await transcript();
  assert.equal(first.length, 3, "one explanation plus the two missed messages");
  assert.match(first[0]!.text ?? "", /kept working while Bento was disconnected/);
  assert.match(first[0]!.text ?? "", /2 messages/);
  assert.deepEqual(
    first.slice(1).map((r) => [r.role, r.text]),
    [
      ["assistant", "The fix is in, committing."],
      ["assistant", "All done, the branch is ready."],
    ],
    "only the undelivered messages arrive, in conversation order",
  );

  // Recovery is idempotent: recovered rows carry the same native ids.
  await recoverMissedMessages(ctx, recoverArgs);
  assert.equal((await transcript()).length, 3, "a second recovery adds nothing");

  // A session id with shell metacharacters never reaches a shell.
  await recoverMissedMessages(ctx, { ...recoverArgs, sessionId: 'ses"; rm -rf /tmp/x; "' });
  assert.equal((await transcript()).length, 3);
});

test("a run already ended cannot be cancelled over its terminal state", async () => {
  const { project, stages: projectStages } = await setupProject("Terminal CAS");
  const feature = await createFeature(project.id, "Finished card");
  const profile = await fakeProfile("cas-fake");
  const [run] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: projectStages[0]!.id,
      agentProfileId: profile.id,
      prompt: "already over",
      status: "succeeded",
      executor: "server",
    })
    .returning();

  await markCancelled(ctx, run!.id);

  const [after] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, run!.id));
  assert.equal(after!.status, "succeeded", "the finished status survived the late cancel");
});

/** Each frame's SSE id is its seq, which EventSource returns as Last-Event-ID. */
test("the run stream resumes from Last-Event-ID instead of replaying everything", async () => {
  const { project, stages: projectStages } = await setupProject("Stream resume");
  const feature = await createFeature(project.id, "Watched run");
  const profile = await fakeProfile("stream-fake");

  const [run] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: projectStages[0]!.id,
      agentProfileId: profile.id,
      prompt: "already done",
      status: "succeeded",
      executor: "server",
    })
    .returning();
  for (let seq = 1; seq <= 5; seq++) {
    const payload = { type: "message", role: "assistant", text: `line ${seq}` };
    await ctx.db.insert(runEvents).values({ runId: run!.id, seq, type: "message", payload });
  }

  const replay = async (query = "", headers: Record<string, string> = {}) => {
    const res = await app.request(`/api/runs/${run!.id}/events${query}`, { headers });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: done/, "a finished run's stream still closes");
    return [...body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  };

  assert.deepEqual(await replay(), [1, 2, 3, 4, 5], "a fresh stream replays the whole run");
  assert.deepEqual(await replay("?since=2"), [3, 4, 5], "the query cursor still works");
  assert.deepEqual(
    await replay("", { "Last-Event-ID": "3" }),
    [4, 5],
    "a reconnect resumes where the socket left off",
  );
  assert.deepEqual(await replay("?since=4", { "Last-Event-ID": "2" }), [5], "the cursor only moves forward");
});

/** Boot closes runs the dead process held and requeues the ones that never started. */
test(
  "a restart closes interrupted runs, requeues waiting ones, and delivers parked messages",
  { timeout: 120_000 },
  async () => {
    const { project, stages: projectStages } = await setupProject("Restart recovery");
    const feature = await createFeature(project.id, "Interrupted card");
    const profile = await fakeProfile("restart-fake");
    const stage = projectStages[0]!;

    const plant = async (status: "running" | "starting" | "queued", executor: "server" | "runner") => {
      const [run] = await ctx.db
        .insert(agentRuns)
        .values({
          type: "pipeline",
          featureId: feature.id,
          stageId: stage.id,
          agentProfileId: profile.id,
          prompt: "half finished work",
          status,
          executor,
          ...(status === "running" ? { agentStartedAt: new Date() } : {}),
        })
        .returning();
      return run!;
    };
    const working = await plant("running", "server");
    const starting = await plant("starting", "server");
    const waiting = await plant("queued", "server");
    // On its own card: an active run would keep the parked message parked.
    const runnerCard = await createFeature(project.id, "Runner card");
    const [onARunner] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: runnerCard.id,
        stageId: stage.id,
        agentProfileId: profile.id,
        prompt: "half finished work",
        status: "running",
        executor: "runner",
      })
      .returning();

    await ctx.db.insert(featureMessages).values({ featureId: feature.id, text: "is anyone there" });

    const closed: string[] = [];
    const offWorking = ctx.bus.onRunDone(working.id, (s) => closed.push(`${working.id}:${s}`));
    const offStarting = ctx.bus.onRunDone(starting.id, (s) => closed.push(`${starting.id}:${s}`));
    await recoverInterruptedRuns(ctx);
    offWorking();
    offStarting();

    const readRun = async (runId: string) =>
      json<{ status: string; error: string | null; endedAt: string | null }>(await app.request(`/api/runs/${runId}`));

    for (const orphan of [working, starting]) {
      const after = await readRun(orphan.id);
      assert.equal(after.status, "failed", "an interrupted run is closed, not left running forever");
      assert.match(after.error ?? "", /restart/);
      assert.ok(after.endedAt, "the close is timestamped");
      const transcript = await (await app.request(`/api/runs/${orphan.id}/transcript`)).text();
      assert.match(
        transcript,
        orphan === working ? /restarted while this run was working/ : /restarted before the agent started/,
        "the transcript says why the run ended",
      );
    }
    const [startingRow] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, starting.id));
    assert.equal(startingRow!.billable, false, "a run whose agent never started is not billed for the restart");
    const [workingRow] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, working.id));
    assert.equal(workingRow!.billable, false, "nor is one whose agent was working: the restart was Bento's");
    assert.ok(
      closed.includes(`${working.id}:failed`) && closed.includes(`${starting.id}:failed`),
      "a stream that reconnected mid-recovery still hears the close",
    );
    assert.equal((await readRun(onARunner.id)).status, "running", "a runner's run outlives the server and is left alone");

    // Requeued, and its finish delivers the parked reply into the same
    // conversation.
    assert.equal(await waitForRun(waiting.id), "succeeded", "a run that never started is queued afresh");

    let resume: { id: string; prompt: string } | undefined;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !resume) {
      const detail = await json<{ runs: { id: string; prompt: string }[] }>(
        await app.request(`/api/features/${feature.id}`),
      );
      resume = detail.runs.find((r) => r.prompt === "is anyone there");
      if (!resume) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(resume, "a message parked during the deploy becomes a run once the card is free");
    assert.equal(await waitForRun(resume.id), "succeeded");
    const transcript = await (await app.request(`/api/runs/${resume.id}/transcript`)).text();
    assert.match(transcript, /you> is anyone there/, "the reply opens the new run as the user's own line");
  },
);

test("a restart reattaches to a run still working in its sandbox", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Reattach recovery");
  const feature = await createFeature(project.id, "Reattached card");
  const profile = await fakeProfile("reattach-fake");
  const stage = projectStages[0]!;

  const [sandbox] = await ctx.db
    .insert(sandboxes)
    .values({
      projectId: project.id,
      featureId: feature.id,
      provider: "sprite",
      externalId: `bento-${feature.id}`,
      status: "busy",
      workdir: "/workspace",
    })
    .returning();
  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "half finished work",
      status: "running",
      executor: "server",
      sandboxId: sandbox!.id,
      startedAt: new Date(Date.now() - 60_000),
    })
    .returning();
  // The resumed half must continue the seq counter: (runId, seq) is unique.
  for (const seq of [1, 2]) {
    await ctx.db.insert(runEvents).values({
      runId: running!.id,
      seq,
      type: "message",
      payload: { type: "message", role: "assistant", text: `first life line ${seq}` },
    });
  }

  const attached: { externalId: string; argv0: string }[] = [];
  const fakeDriver = {
    provider: "sprite" as const,
    async provision(): Promise<never> {
      throw new Error("recovery must not provision");
    },
    exec(): AsyncIterable<never> {
      throw new Error("recovery must not exec");
    },
    async attach(handle: SandboxHandle, argv: string[]) {
      attached.push({ externalId: handle.externalId, argv0: argv[0] ?? "" });
      return (async function* () {
        yield {
          kind: "stdout" as const,
          data: `${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "resumed-1", total_cost_usd: 0.01, num_turns: 2 })}\n`,
        };
        yield { kind: "exit" as const, exitCode: 0 };
      })();
    },
    async destroy() {},
  };
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver(fakeDriver as unknown as SandboxDriver);
  try {
    await recoverInterruptedRuns(ctx);
    assert.equal(await waitForRun(running!.id), "succeeded", "the reattached run finishes as itself");

    const transcript = await (await app.request(`/api/runs/${running!.id}/transcript`)).text();
    assert.match(transcript, /reattached to the agent still working/, "the transcript says the run was followed");
    assert.doesNotMatch(transcript, /so the run ended here/, "no interrupted close on a run that survived");
    assert.equal(attached.length, 1, "recovery attached exactly once");
    assert.equal(attached[0]?.externalId, `bento-${feature.id}`, "the attach went to the run's own sandbox");
    // The run predates the column, so the reattached machine names the
    // provider.
    const [resumed] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, running!.id));
    assert.equal(resumed?.sandboxProvider, "sprite", "a reattached run without a provider records its machine's");
  } finally {
    ctx.drivers = previousDrivers;
  }
});

/** The claude-code adapter is real. Only the sandbox is fake. */
test("a restart recovers what the agent said while no server was attached", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Reattach gap");
  const feature = await createFeature(project.id, "Card with a gap");
  const profile = await json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "reattach-gap-claude", cli: "claude-code", model: "claude-opus-5" }),
    }),
  );
  const stage = projectStages[0]!;

  const [sandbox] = await ctx.db
    .insert(sandboxes)
    .values({
      projectId: project.id,
      featureId: feature.id,
      provider: "sprite",
      externalId: `bento-${feature.id}`,
      status: "busy",
      workdir: "/workspace",
    })
    .returning();
  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "half finished work",
      status: "running",
      executor: "server",
      sandboxId: sandbox!.id,
      cliSessionId: "sid-gap-1",
      startedAt: new Date(Date.now() - 60_000),
    })
    .returning();

  const line = (entry: Record<string, unknown>) => `${JSON.stringify(entry)}\n`;
  const said = (id: string, text: string) => ({
    type: "assistant",
    message: { id, role: "assistant", content: [{ type: "text", text }] },
    session_id: "sid-gap-1",
  });
  const called = (id: string, call: string) => ({
    type: "assistant",
    message: { id, role: "assistant", content: [{ type: "tool_use", id: call, name: "Bash", input: { command: "ls" } }] },
    session_id: "sid-gap-1",
  });
  const answered = (call: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: "README.md" }] },
    session_id: "sid-gap-1",
  });
  for (const raw of [said("msg_1", "Reading the code."), called("msg_2", "toolu_1")]) {
    await appendRunEvent(ctx, running!.id, claudeCodeAdapter.parseEvent(JSON.stringify(raw))!);
  }

  const sessionRecord = [
    line({ ...said("msg_1", "Reading the code."), uuid: "u-1", sessionId: "sid-gap-1" }),
    line({ ...called("msg_2", "toolu_1"), uuid: "u-2", sessionId: "sid-gap-1" }),
    line({ ...said("msg_3", "Tests pass, committing now."), uuid: "u-3", sessionId: "sid-gap-1" }),
  ].join("");

  const reads: string[] = [];
  const fakeDriver = {
    provider: "sprite" as const,
    async provision(): Promise<never> {
      throw new Error("recovery must not provision");
    },
    exec(_handle: SandboxHandle, argv: string[]): AsyncIterable<{ kind: "stdout"; data: string } | { kind: "exit"; exitCode: number }> {
      const script = argv.join(" ");
      reads.push(script);
      return (async function* () {
        if (/\.claude\/projects\/.*\/sid-gap-1\.jsonl/.test(script)) {
          yield { kind: "stdout" as const, data: sessionRecord };
          yield { kind: "exit" as const, exitCode: 0 };
          return;
        }
        yield { kind: "exit" as const, exitCode: 1 };
      })();
    },
    async attach() {
      return (async function* () {
        yield { kind: "stdout" as const, data: line({ type: "system", subtype: "init", session_id: "sid-gap-1", model: "claude-opus-5" }) };
        yield { kind: "stdout" as const, data: line(said("msg_1", "Reading the code.")) };
        yield { kind: "stdout" as const, data: line(called("msg_2", "toolu_1")) };
        yield { kind: "stdout" as const, data: line(said("msg_3", "Tests pass, committing now.")) };
        yield { kind: "stdout" as const, data: line(answered("toolu_1")) };
        yield { kind: "stdout" as const, data: line(said("msg_4", "Done, the branch is ready.")) };
        yield {
          kind: "stdout" as const,
          data: line({ type: "result", subtype: "success", is_error: false, session_id: "sid-gap-1", total_cost_usd: 0.02, num_turns: 3 }),
        };
        yield { kind: "exit" as const, exitCode: 0 };
      })();
    },
    async destroy() {},
  };
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver(fakeDriver as unknown as SandboxDriver);
  try {
    await recoverInterruptedRuns(ctx);
    assert.equal(await waitForRun(running!.id), "succeeded", "the reattached run finishes as itself");
  } finally {
    ctx.drivers = previousDrivers;
  }

  // Other execs follow the finish. The record is read once, at attach.
  const recordReads = reads.filter((script) => /sid-gap-1\.jsonl/.test(script));
  assert.equal(recordReads.length, 1, "the session record is read once, at attach");
  // The record is keyed on the cwd: the checkout, not the workdir.
  assert.match(recordReads[0]!, /projects\/-workspace-[A-Za-z0-9-]+\/sid-gap-1\.jsonl/, "the record is looked up under the directory the agent ran in");

  const rows = (
    await ctx.db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.runId, running!.id))
      .orderBy(sql`seq`)
  ).map((r) => r.payload as { type: string; role?: string; text?: string; name?: string; phase?: string });
  const spoken = rows.map((r) => (r.type === "message" ? `${r.role}: ${r.text}` : `${r.type}: ${r.name} ${r.phase}`));

  const recovered = spoken.findIndex((s) => /kept working while Bento was disconnected/.test(s));
  const reattached = spoken.findIndex((s) => /reattached to the agent still working/.test(s));
  assert.ok(recovered >= 0, "the transcript says what was recovered");
  assert.match(spoken[recovered]!, /One message/, "exactly the one message the transcript lacked");
  assert.equal(spoken[recovered + 1], "assistant: Tests pass, committing now.", "the missed message follows its explanation");
  assert.ok(reattached > recovered, "the gap lands before the reattach, in conversation order");

  const count = (needle: string) => spoken.filter((s) => s === needle).length;
  assert.equal(count("assistant: Reading the code."), 1, "a replayed first-life message is not appended again");
  assert.equal(count("tool: Bash start"), 1, "a replayed tool call is not appended again");
  assert.equal(count("assistant: Tests pass, committing now."), 1, "a replay of the recovered message is dropped");
  assert.equal(count("tool: tool_result end"), 1, "the call's answer, new to the transcript, is kept");
  assert.equal(count("assistant: Done, the branch is ready."), 1, "the live conversation continues");
  assert.equal(rows.filter((r) => r.type === "init").length, 0, "no second session marker from a replayed init");
  assert.ok(
    spoken.indexOf("tool: tool_result end") > reattached && spoken.indexOf("assistant: Done, the branch is ready.") > spoken.indexOf("tool: tool_result end"),
    "live events arrive after the reattach line, in stream order",
  );
});

test("a restart closes runs the sandbox cannot give back", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Reattach limits");
  const profile = await fakeProfile("reattach-limits-fake");
  const stage = projectStages[0]!;

  const plant = async (title: string, status: "running" | "starting") => {
    const feature = await createFeature(project.id, title);
    const [sandbox] = await ctx.db
      .insert(sandboxes)
      .values({
        projectId: project.id,
        featureId: feature.id,
        provider: "sprite",
        externalId: `bento-${feature.id}`,
        status: "busy",
        workdir: "/workspace",
      })
      .returning();
    const [run] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: feature.id,
        stageId: stage.id,
        agentProfileId: profile.id,
        prompt: "half finished work",
        status,
        executor: "server",
        sandboxId: sandbox!.id,
        startedAt: new Date(),
        ...(status === "running" ? { agentStartedAt: new Date() } : {}),
      })
      .returning();
    return run!;
  };
  const gone = await plant("Agent gone card", "running");
  const starting = await plant("Never started card", "starting");

  let asked = 0;
  const fakeDriver = {
    provider: "sprite" as const,
    async provision(): Promise<never> {
      throw new Error("recovery must not provision");
    },
    exec(): AsyncIterable<never> {
      throw new Error("recovery must not exec");
    },
    async attach() {
      asked += 1;
      return null; // the sandbox answers; the process is gone
    },
    async destroy() {},
  };
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver(fakeDriver as unknown as SandboxDriver);
  try {
    await recoverInterruptedRuns(ctx);
    for (const run of [gone, starting]) {
      assert.equal(await waitForRun(run.id), "failed");
      const detail = await json<{ error: string | null }>(await app.request(`/api/runs/${run.id}`));
      assert.match(detail.error ?? "", /restart/);
      const transcript = await (await app.request(`/api/runs/${run.id}/transcript`)).text();
      assert.match(
        transcript,
        run === gone ? /restarted while this run was working/ : /restarted before the agent started/,
        "the close still explains itself",
      );
    }
    assert.equal(asked, 1, "a run that had not reached running is never attached");
  } finally {
    ctx.drivers = previousDrivers;
  }
});

/** The opening prompt is not replayed after a restart. */
test("a resumed live conversation hears new messages and never repeats the prompt", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Reattach live");
  const feature = await createFeature(project.id, "Live resumed card");
  const profile = await fakeProfile("reattach-live-fake");
  const stage = projectStages[0]!;

  const [sandbox] = await ctx.db
    .insert(sandboxes)
    .values({
      projectId: project.id,
      featureId: feature.id,
      provider: "sprite",
      externalId: `bento-${feature.id}`,
      status: "busy",
      workdir: "/workspace",
    })
    .returning();
  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "LIVE half finished work",
      status: "running",
      executor: "server",
      sandboxId: sandbox!.id,
      startedAt: new Date(Date.now() - 60_000),
    })
    .returning();

  const heard: string[] = [];
  const fakeDriver = {
    provider: "sprite" as const,
    supportsStdin: true,
    async provision(): Promise<never> {
      throw new Error("recovery must not provision");
    },
    exec(): AsyncIterable<never> {
      throw new Error("recovery must not exec");
    },
    async attach(_handle: SandboxHandle, _argv: string[], opts?: { stdin?: AsyncIterable<string> }) {
      const stdin = opts?.stdin;
      return (async function* () {
        if (stdin) {
          for await (const line of stdin) {
            heard.push(line.trim());
            break;
          }
        }
        yield {
          kind: "stdout" as const,
          data: `${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "fake-live-1", total_cost_usd: 0, num_turns: 1 })}\n`,
        };
        yield { kind: "exit" as const, exitCode: 0 };
      })();
    },
    async destroy() {},
  };
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver(fakeDriver as unknown as SandboxDriver);
  try {
    await recoverInterruptedRuns(ctx);
    // The live session registers during the resume. An earlier message would
    // park.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !ctx.liveInputs.has(running!.id)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(ctx.liveInputs.has(running!.id), "the resumed run accepts live messages again");

    const reply = await json<{ queued: boolean; live?: boolean }>(
      await app.request(`/api/features/${feature.id}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "a follow-up mid resume" }),
      }),
    );
    assert.equal(reply.live, true, "the message went to the reconnected agent, not the parking slot");

    assert.equal(await waitForRun(running!.id), "succeeded");
    assert.deepEqual(heard, ["a follow-up mid resume"], "stdin carried the follow-up and nothing else");
    const transcript = await (await app.request(`/api/runs/${running!.id}/transcript`)).text();
    assert.match(transcript, /you> a follow-up mid resume/, "the follow-up is the user's own transcript line");
  } finally {
    ctx.drivers = previousDrivers;
  }
});

/** The id is known when the CLI announces itself, so it is written then. */
test("a run records its session id at init, not only at the end", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Early session id");
  const feature = await createFeature(project.id, "Session id card");
  const profile = await fakeProfile("early-session-fake");
  const stage = projectStages[0]!;

  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "SLOW work",
      status: "queued",
      executor: "server",
    })
    .returning();
  await enqueueRun(ctx, running!.id);

  const deadline = Date.now() + 30_000;
  let seen: { status: string; cliSessionId: string | null } | null = null;
  while (Date.now() < deadline) {
    seen = await json<{ status: string; cliSessionId: string | null }>(
      await app.request(`/api/runs/${running!.id}`),
    );
    if (seen.cliSessionId) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(seen?.cliSessionId, "fake-session-1", "the init event's session id reaches the run row");
  assert.ok(
    seen && !TERMINAL_STATUSES.includes(seen.status),
    "and it is there while the run is still working, when a crash could still lose it",
  );
  // Cancelled without beta features, so the answer leaves out the provider.
  await setLocalBeta(false);
  try {
    const cancelled = await json<Record<string, unknown>>(
      await app.request(`/api/runs/${running!.id}/cancel`, { method: "POST" }),
    );
    assert.equal(cancelled.id, running!.id);
    assert.equal("sandboxProvider" in cancelled, false, "the cancel route leaves the provider out");
  } finally {
    await setLocalBeta(true);
  }
  await waitForRun(running!.id);
});

test("two messages racing into the parking slot both survive", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Message race");
  const feature = await createFeature(project.id, "Race card");
  const profile = await fakeProfile("race-fake");
  const stage = projectStages[0]!;

  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "SLOW work",
      status: "queued",
      executor: "server",
    })
    .returning();
  await enqueueRun(ctx, running!.id);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const run = await json<{ status: string }>(await app.request(`/api/runs/${running!.id}`));
    if (run.status === "running") break;
    await new Promise((r) => setTimeout(r, 200));
  }

  const send = (text: string) =>
    app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
  const [first, second] = await Promise.all([send("wait"), send("actually stop")]);
  assert.equal((await json<{ queued: boolean }>(first!)).queued, true);
  assert.equal((await json<{ queued: boolean }>(second!)).queued, true);

  const rows = await ctx.db.select().from(featureMessages).where(eq(featureMessages.featureId, feature.id));
  const parked = rows.map((m) => m.text).sort();
  assert.deepEqual(parked, ["actually stop", "wait"], "both racing messages are their own rows");

  await app.request(`/api/runs/${running!.id}/cancel`, { method: "POST" });
  await waitForRun(running!.id);
});

test("a follow-up resumes the work agent's session, not the judge's", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Judge hijack");
  const feature = await createFeature(project.id, "Judged card");
  const worker = await fakeProfile("judged-worker");
  const judge = await fakeProfile("judged-judge");
  const stage = projectStages[0]!;

  const plant = async (values: {
    profileId: string;
    prompt: string;
    role?: "stage" | "judge";
    cliSessionId: string;
    queuedAt: Date;
  }) => {
    const [run] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: feature.id,
        stageId: stage.id,
        agentProfileId: values.profileId,
        prompt: values.prompt,
        role: values.role ?? "stage",
        status: "succeeded",
        executor: "server",
        cliSessionId: values.cliSessionId,
        queuedAt: values.queuedAt,
      })
      .returning();
    return run!;
  };
  await plant({
    profileId: worker.id,
    prompt: "build the thing",
    cliSessionId: "work-sess",
    queuedAt: new Date(Date.now() - 60_000),
  });
  await plant({
    profileId: judge.id,
    prompt: `${JUDGE_PROMPT_PREFIX} for the stage "Build". Decide whether it is complete.`,
    role: "judge",
    cliSessionId: "judge-sess",
    queuedAt: new Date(),
  });

  const reply = await json<{ queued: boolean; run?: { id: string } }>(
    await app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "also handle the empty case" }),
    }),
  );
  assert.ok(reply.run, "an idle card answers a message with a new run");
  const [resumed] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, reply.run!.id));
  assert.equal(resumed?.agentProfileId, worker.id, "the worker answers, not the judge");
  assert.equal(resumed?.cliSessionId, "work-sess", "inside the work conversation, not the judging one");
  await waitForRun(reply.run!.id);
});

/** After a send-back the last work run is the agent of the stage the card left. */
test("a follow-up after a send-back talks to the current stage's agent", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Send-back follow-up");
  const feature = await createFeature(project.id, "Sent back card");
  const implementer = await fakeProfile("followup-impl");
  const qa = await fakeProfile("followup-qa");
  const impl = projectStages[0]!;
  const quality = projectStages[2]!;

  await patchStage(impl.id, { defaultAgentProfileId: implementer.id });
  await ctx.db
    .update(features)
    .set({ currentStageId: impl.id, status: "active", updatedAt: new Date() })
    .where(eq(features.id, feature.id));
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: quality.id,
    agentProfileId: qa.id,
    prompt: "verify the work",
    status: "succeeded",
    executor: "server",
    cliSessionId: "qa-sess",
  });

  const reply = await json<{ queued: boolean; run?: { id: string } }>(
    await app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "fix the empty case" }),
    }),
  );
  assert.ok(reply.run, "an idle card answers a message with a new run");
  const [resumed] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, reply.run!.id));
  assert.equal(resumed?.agentProfileId, implementer.id, "the Implementation agent answers, not QA");
  assert.equal(resumed?.stageId, impl.id);
  assert.equal(resumed?.cliSessionId, null, "a different agent starts a fresh session");
  await waitForRun(reply.run!.id);
});

test("a message the agent never confirmed is redelivered to the next run", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Unread redelivery");
  const feature = await createFeature(project.id, "Unread card");
  const profile = await fakeProfile("unread-fake");
  const stage = projectStages[0]!;

  const [running] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "half finished work",
      status: "running",
      executor: "server",
    })
    .returning();
  const [message] = await ctx.db
    .insert(featureMessages)
    .values({ featureId: feature.id, text: "fix the header", status: "sent", runId: running!.id, sentAt: new Date() })
    .returning();

  await markCancelled(ctx, running!.id);

  let resume: { id: string; prompt: string } | undefined;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !resume) {
    const detail = await json<{ runs: { id: string; prompt: string }[] }>(
      await app.request(`/api/features/${feature.id}`),
    );
    resume = detail.runs.find((r) => r.prompt === "fix the header");
    if (!resume) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(resume, "the unread message becomes the next run's prompt");
  assert.equal(await waitForRun(resume.id), "succeeded");

  const [after] = await ctx.db.select().from(featureMessages).where(eq(featureMessages.id, message!.id));
  assert.equal(after?.status, "delivered", "the redelivering run's result confirms it");
  assert.equal(after?.runId, resume.id, "and the message records which run answered");
});

test("a message is shown once from the moment it is sent until its run answers", async () => {
  const { project, stages: projectStages } = await setupProject("Shown once");
  const feature = await createFeature(project.id, "Shown once card");
  const profile = await fakeProfile("shown-once-fake");
  const stage = projectStages[0]!;
  const pending = async () =>
    (await json<{ pending: { text: string }[] }>(await app.request(`/api/features/${feature.id}/conversation`))).pending.map((m) => m.text);

  // A run a message started, still waiting for a slot: nothing has written its prompt yet.
  const [queued] = await ctx.db
    .insert(agentRuns)
    .values({ type: "pipeline", featureId: feature.id, stageId: stage.id, agentProfileId: profile.id, prompt: "fix the footer", status: "queued", executor: "server" })
    .returning();
  await ctx.db.insert(featureMessages).values({ featureId: feature.id, text: "fix the footer", status: "delivered", runId: queued!.id, deliveredAt: new Date() });
  assert.deepEqual(await pending(), ["fix the footer"], "a message whose run has not started is still shown");

  await ctx.db.update(agentRuns).set({ status: "starting" }).where(eq(agentRuns.id, queued!.id));
  assert.deepEqual(await pending(), ["fix the footer"], "claimed but not yet written");
  await appendRunEvent(ctx, queued!.id, { type: "message", role: "user", text: "fix the footer" });
  assert.deepEqual(await pending(), [], "once the run says it, the transcript is the only place it shows");
});

/** Requeueing a run's own prompt made a failing card spawn runs forever. */
test("a run's own prompt is never handed to another run", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Prompt redelivery");
  const feature = await createFeature(project.id, "Looping card");
  const profile = await fakeProfile("loop-fake");
  const stage = projectStages[0]!;

  // Executor "runner" so the delivered run stays queued for this test to end.
  const [previous] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "earlier work",
      status: "succeeded",
      executor: "runner",
      cliSessionId: "loop-sess",
    })
    .returning();
  const [message] = await ctx.db
    .insert(featureMessages)
    .values({ featureId: feature.id, text: "retry the header" })
    .returning();

  await deliverQueuedMessage(ctx, previous!.id);

  const carrying = async () =>
    ctx.db.select().from(agentRuns).where(eq(agentRuns.prompt, "retry the header"));
  const first = await carrying();
  assert.equal(first.length, 1, "the message became exactly one run");
  const [afterDelivery] = await ctx.db
    .select()
    .from(featureMessages)
    .where(eq(featureMessages.id, message!.id));
  assert.equal(afterDelivery?.status, "delivered", "handing a message to a run as its prompt delivers it");
  assert.equal(afterDelivery?.runId, first[0]!.id);

  await markCancelled(ctx, first[0]!.id);

  assert.equal(
    (await carrying()).length,
    1,
    "the ended run's prompt is not delivered again, so no second run is spawned",
  );
});

test("boot recovery delivers a message stranded with no active run", { timeout: 60_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Stranded delivery");
  const feature = await createFeature(project.id, "Stranded card");
  const profile = await fakeProfile("stranded-fake");
  const stage = projectStages[0]!;

  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: profile.id,
    prompt: "finished long ago",
    status: "succeeded",
    executor: "server",
    cliSessionId: "stranded-sess",
  });
  await ctx.db.insert(featureMessages).values({ featureId: feature.id, text: "are you still there" });

  await recoverInterruptedRuns(ctx);

  let resume: { id: string; prompt: string; cliSessionId?: string | null } | undefined;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !resume) {
    const detail = await json<{ runs: { id: string; prompt: string; cliSessionId?: string | null }[] }>(
      await app.request(`/api/features/${feature.id}`),
    );
    resume = detail.runs.find((r) => r.prompt === "are you still there");
    if (!resume) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(resume, "the sweep found the stranded message an owner");
  assert.equal(await waitForRun(resume.id), "succeeded");
});

/** The skill rides into every stage prompt, and the transcript uses the agent's name. */
test("an agent's skill shapes its prompt, and the log speaks its name", async () => {
  const { project } = await setupProject("Skilled");
  await ctx.db.execute(sql`update projects set executor = 'runner' where id = ${project.id}`);
  const feature = await createFeature(project.id, "Skilled card");

  const profile = await json<{ id: string; skill: string | null }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Investigator",
        cli: "fake",
        model: "fake-1",
        skill: "Your write-up must have sections: Problem, Evidence, Recommendation.",
      }),
    }),
  );
  assert.match(profile.skill ?? "", /Problem, Evidence/);

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const created = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );

  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const claim = (await (await post("/api/runner/claim", { runnerId: "skill-laptop" })).json()) as {
    run: { id: string } | null;
    stagePrompt?: string;
  };
  assert.equal(claim.run?.id, created.id);
  assert.match(claim.stagePrompt ?? "", /You are "Investigator"/, "the prompt names the agent");
  assert.match(claim.stagePrompt ?? "", /Problem, Evidence, Recommendation/, "the skill rides into the prompt");

  await post(`/api/runner/runs/${created.id}/events`, {
    runnerId: "skill-laptop",
    events: [
      { type: "init", sessionId: "skill-session" },
      { type: "message", role: "assistant", text: "Reading the code." },
    ],
  });
  const transcript = await (await app.request(`/api/runs/${created.id}/transcript`)).text();
  assert.match(transcript, /Investigator> Reading the code\./, "the log speaks the agent's name");
  assert.doesNotMatch(transcript, /assistant>/, "the wire role never reaches a person");

  const cleared = await json<{ skill: string | null; model: string }>(
    await app.request(`/api/profiles/${profile.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skill: null }),
    }),
  );
  assert.equal(cleared.skill, null);
  assert.equal(cleared.model, "fake-1");

  await post(`/api/runner/runs/${created.id}/complete`, { runnerId: "skill-laptop", ok: true });
});

/** Sets process.env values (null meaning absent) for the body, then restores them. */
async function withEnv(values: Record<string, string | null>, body: () => Promise<void>) {
  const before = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === null) delete process.env[name];
      else process.env[name] = value;
    }
    await body();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A containerized server gets the `claude setup-token` token from the environment. */
test("a claude login token counts as a credential", async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test", ANTHROPIC_API_KEY: null, ANTHROPIC_BASE_URL: null }, async () => {
    const { env, missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter);
    assert.deepEqual(missing, [], "a login token means nothing is missing");
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat-test", "and the token reaches the sandbox env");
  });
});

/** Claude Code picks the API key when handed both, so only one may reach the sandbox. */
test("a login token displaces the API key rather than joining it", async () => {
  await withEnv(
    { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test", ANTHROPIC_API_KEY: "sk-ant-api-stale", ANTHROPIC_BASE_URL: null },
    async () => {
      const { env, missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter);
      assert.deepEqual(missing, []);
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat-test", "the token is what the agent gets");
      assert.equal(env.ANTHROPIC_API_KEY, undefined, "and the key it supersedes is withheld");
    },
  );
});

/** Saved the way the console saves it, with the process environment cleared. */
test("a pasted Gemini key is what reaches an Antigravity run", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "GEMINI_API_KEY", value: "AIza-pasted-by-the-user" }),
    }),
  );
  try {
    await withEnv({ GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null }, async () => {
      const pinned = await pinPersonalCredentials(ctx.db, ctx.userId, null, antigravityAdapter.cli, "gemini-3.1-pro-high");
      const { env, missing } = await resolveAgentEnv(ctx, null, antigravityAdapter, "gemini-3.1-pro-high", ctx.drivers.default, ctx.userId, pinned);
      assert.deepEqual(missing, [], "the key is the credential, so nothing is missing");
      assert.equal(env.GEMINI_API_KEY, "AIza-pasted-by-the-user");
    });
  } finally {
    await app.request(`/api/secrets/${created.id}`, { method: "DELETE" });
  }
});

test("an Antigravity run with no Gemini key is missing it by name", async () => {
  await withEnv({ GEMINI_API_KEY: null }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, antigravityAdapter, "gemini-3.1-pro-high");
    assert.deepEqual(missing, ["GEMINI_API_KEY"]);
  });
});

/** Muse Code's default credential is a browser sign-in, impossible in a sandbox. */
test("a pasted Meta key is what reaches a Muse Code run", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "META_API_KEY", value: "meta-pasted-by-the-user" }),
    }),
  );
  try {
    await withEnv({ META_API_KEY: null }, async () => {
      const pinned = await pinPersonalCredentials(ctx.db, ctx.userId, null, museAdapter.cli, "muse-spark-1.3");
      const { env, missing } = await resolveAgentEnv(ctx, null, museAdapter, "muse-spark-1.3", ctx.drivers.default, ctx.userId, pinned);
      assert.deepEqual(missing, [], "the key is the credential, so nothing is missing");
      assert.equal(env.META_API_KEY, "meta-pasted-by-the-user");
    });
  } finally {
    await app.request(`/api/secrets/${created.id}`, { method: "DELETE" });
  }
});

test("a Muse Code run with no Meta key is missing it by name", async () => {
  await withEnv({ META_API_KEY: null }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, museAdapter, "muse-spark-1.3");
    assert.deepEqual(missing, ["META_API_KEY"]);
  });
});

/** fx's other sign-ins are impossible in a sandbox. */
test("a pasted AI Gateway key is what reaches an fx run", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "AI_GATEWAY_API_KEY", value: "vck_pasted-by-the-user" }),
    }),
  );
  try {
    await withEnv({ AI_GATEWAY_API_KEY: null }, async () => {
      const pinned = await pinPersonalCredentials(ctx.db, ctx.userId, null, fxAdapter.cli, "moonshotai/kimi-k3");
      const { env, missing } = await resolveAgentEnv(ctx, null, fxAdapter, "moonshotai/kimi-k3", ctx.drivers.default, ctx.userId, pinned);
      assert.deepEqual(missing, [], "the key is the credential, so nothing is missing");
      assert.equal(env.AI_GATEWAY_API_KEY, "vck_pasted-by-the-user");
    });
  } finally {
    await app.request(`/api/secrets/${created.id}`, { method: "DELETE" });
  }
});

test("an fx run with no AI Gateway key is missing it by name", async () => {
  await withEnv({ AI_GATEWAY_API_KEY: null }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, fxAdapter, "moonshotai/kimi-k3");
    assert.deepEqual(missing, ["AI_GATEWAY_API_KEY"]);
  });
});

/** Codex no longer reads OPENAI_BASE_URL, so the OpenRouter key must be enough. */
test("a pasted OpenRouter key is what reaches a Codex OpenRouter run", async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "OPENROUTER_API_KEY", value: "sk-or-pasted-by-the-user" }),
    }),
  );
  try {
    await withEnv({ OPENROUTER_API_KEY: null, OPENAI_API_KEY: null, OPENAI_BASE_URL: null }, async () => {
      const pinned = await pinPersonalCredentials(ctx.db, ctx.userId, null, codexAdapter.cli, "openai/gpt-5-mini");
      const { env, missing } = await resolveAgentEnv(ctx, null, codexAdapter, "openai/gpt-5-mini", ctx.drivers.default, ctx.userId, pinned);
      assert.deepEqual(missing, [], "the OpenRouter key is the credential, so nothing is missing");
      assert.equal(env.OPENROUTER_API_KEY, "sk-or-pasted-by-the-user");
      assert.equal(env.OPENAI_API_KEY, undefined, "an OpenRouter run does not take the OpenAI key with it");
    });
  } finally {
    await app.request(`/api/secrets/${created.id}`, { method: "DELETE" });
  }
});

test("a Codex OpenRouter run with no OpenRouter key is missing it by name", async () => {
  await withEnv({ OPENROUTER_API_KEY: null, OPENAI_API_KEY: "sk-proj-unused" }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, codexAdapter, "openai/gpt-5-mini");
    assert.deepEqual(missing, ["OPENROUTER_API_KEY"]);
  });
});

test("a Codex OpenAI run still names the OpenAI key", async () => {
  await withEnv({ OPENAI_API_KEY: null, OPENROUTER_API_KEY: "sk-or-unused" }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, codexAdapter, "gpt-5-codex");
    assert.deepEqual(missing, ["OPENAI_API_KEY"]);
  });
});

/** A login token is only valid at Anthropic's own API. */
test("a redirected endpoint reverses which Anthropic credential wins", async () => {
  await withEnv(
    {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test",
      ANTHROPIC_API_KEY: "sk-or-routed",
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1",
    },
    async () => {
      const { env, missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter);
      assert.deepEqual(missing, []);
      assert.equal(env.ANTHROPIC_API_KEY, "sk-or-routed", "the key is what reaches a redirected tool");
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, "and the token, useless there, is withheld");
    },
  );
});

test("a redirected endpoint with only a token is missing the key", async () => {
  await withEnv(
    {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test",
      ANTHROPIC_API_KEY: null,
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1",
    },
    async () => {
      const { missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter);
      assert.deepEqual(missing, ["ANTHROPIC_API_KEY"], "and the message names what to add");
    },
  );
});

/** Forward acts like advance, backward like send-back. Neither records an approval. */
test("a card can be moved to any stage, and the move keeps its direction's meaning", { timeout: 120_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Dragging");
  const feature = await createFeature(project.id, "Drag me");
  const profile = await fakeProfile("dragging-fake");
  const move = (stageId: string | null) =>
    app.request(`/api/features/${feature.id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stageId }),
    });

  const third = projectStages[2]!;
  await patchStage(third.id, { defaultAgentProfileId: profile.id });
  const jumped = await json<{ currentStageId: string; status: string }>(await move(third.id));
  assert.equal(jumped.currentStageId, third.id);
  assert.equal(jumped.status, "active");

  const ranAfter = await (async () => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { runs } = await json<{ runs: { status: string; stageId: string }[] }>(
        await app.request(`/api/features/${feature.id}`),
      );
      const run = runs.find((r) => r.stageId === third.id);
      if (run && ["succeeded", "failed"].includes(run.status)) return run;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  })();
  assert.equal(ranAfter?.status, "succeeded", "a forward move starts the stage's agent");

  const history = await json<{ kind: string; trigger: string }[]>(
    await app.request(`/api/features/${feature.id}/history`),
  );
  assert.ok(
    history.some((e) => e.kind === "stage_moved" && e.trigger === "manual"),
    "the move is in the history",
  );

  // Backward: the left stage's verdicts are gone and the destination does not
  // start.
  const first = projectStages[0]!;
  await patchStage(first.id, { defaultAgentProfileId: profile.id });
  const idsBeforeBack = (
    await json<{ runs: { id: string }[] }>(await app.request(`/api/features/${feature.id}`))
  ).runs.map((r) => r.id);
  const back = await json<{ currentStageId: string }>(await move(first.id));
  assert.equal(back.currentStageId, first.id);
  const gate = await json<{ checks: unknown[] }>(await app.request(`/api/features/${feature.id}/gate`));
  assert.equal(gate.checks.length, 0, "a backward move leaves no stale verdicts behind");
  await new Promise((r) => setTimeout(r, 1500));
  const afterBack = await json<{ runs: { id: string }[] }>(await app.request(`/api/features/${feature.id}`));
  assert.deepEqual(
    afterBack.runs.map((r) => r.id),
    idsBeforeBack,
    "a backward move does not start the destination agent",
  );

  const toBacklog = await json<{ currentStageId: string | null }>(await move(null));
  assert.equal(toBacklog.currentStageId, null);
  const foreign = await move("00000000-0000-0000-0000-000000000000");
  assert.equal(foreign.status, 400, "a stage outside this pipeline is refused");
});

/** The destination waits for the person to say why the card came back. */
test("sending a card back stops the current agent and starts nothing", { timeout: 60_000 }, async () => {
  const { project, stages } = await setupProject("Send-back stop");
  const reviewer = await fakeProfile("sendback-stop-review");
  const qa = await fakeProfile("sendback-stop-qa");
  const review = stages[1]!;
  const quality = stages[2]!;
  await patchStage(review.id, { defaultAgentProfileId: reviewer.id });
  await patchStage(quality.id, { defaultAgentProfileId: qa.id });

  for (const status of ["queued", "running"] as const) {
    const feature = await createFeature(project.id, `Rework me ${status}`);
    await ctx.db
      .update(features)
      .set({ currentStageId: quality.id, status: "active", updatedAt: new Date() })
      .where(eq(features.id, feature.id));
    const [live] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: feature.id,
        stageId: quality.id,
        agentProfileId: qa.id,
        prompt: "verify the work",
        status,
        executor: "runner",
      })
      .returning({ id: agentRuns.id });

    assert.equal((await app.request(`/api/features/${feature.id}/back`, { method: "POST" })).status, 200);
    const detail = await json<{
      currentStageId: string;
      runs: { id: string; status: string; stageId: string; agentProfileId: string }[];
    }>(await app.request(`/api/features/${feature.id}`));
    assert.equal(detail.currentStageId, review.id);
    const stopped = detail.runs.find((r) => r.id === live!.id);
    assert.equal(stopped?.status, "cancelled", `a ${status} agent on the previous stage is stopped`);
    assert.equal(detail.runs.length, 1, "send-back starts no destination run of its own");
  }
});

test("sending a card back onto an automatic stage does not bounce it forward", { timeout: 30_000 }, async () => {
  const { project, stages } = await setupProject("Send-back bounce");
  const reviewer = await fakeProfile("sendback-bounce-review");
  const qa = await fakeProfile("sendback-bounce-qa");
  const review = stages[1]!;
  const quality = stages[2]!;
  await patchStage(review.id, {
    defaultAgentProfileId: reviewer.id,
    gateType: "auto",
    gateCriteria: [],
  });
  await patchStage(quality.id, { defaultAgentProfileId: qa.id });

  const feature = await createFeature(project.id, "Bounce me");
  await ctx.db
    .update(features)
    .set({ currentStageId: quality.id, status: "active", updatedAt: new Date() })
    .where(eq(features.id, feature.id));
  await ctx.db.insert(agentRuns).values([
    {
      type: "pipeline",
      featureId: feature.id,
      stageId: review.id,
      agentProfileId: reviewer.id,
      prompt: "earlier review",
      status: "succeeded",
      executor: "runner",
    },
    {
      type: "pipeline",
      featureId: feature.id,
      stageId: quality.id,
      agentProfileId: qa.id,
      prompt: "verify the work",
      status: "succeeded",
      executor: "runner",
    },
  ]);

  assert.equal((await app.request(`/api/features/${feature.id}/back`, { method: "POST" })).status, 200);
  const idsAtSendBack = (
    await json<{ runs: { id: string }[] }>(await app.request(`/api/features/${feature.id}`))
  ).runs.map((r) => r.id);
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const detail = await json<{ currentStageId: string; runs: { id: string }[] }>(
      await app.request(`/api/features/${feature.id}`),
    );
    assert.equal(detail.currentStageId, review.id, "an automatic destination must not walk the card forward again");
    assert.deepEqual(
      detail.runs.map((r) => r.id).sort(),
      idsAtSendBack.slice().sort(),
      "send-back must not start a run that would then pass the gate",
    );
    await new Promise((r) => setTimeout(r, 250));
  }
});

test("parked messages survive send-back and reach the new agent", { timeout: 60_000 }, async () => {
  const { project, stages } = await setupProject("Send-back parked");
  const reviewer = await fakeProfile("sendback-parked-review");
  const qa = await fakeProfile("sendback-parked-qa");
  const review = stages[1]!;
  const quality = stages[2]!;
  await patchStage(review.id, { defaultAgentProfileId: reviewer.id });
  await patchStage(quality.id, { defaultAgentProfileId: qa.id });

  const feature = await createFeature(project.id, "Parked after send-back");
  await ctx.db
    .update(features)
    .set({ currentStageId: quality.id, status: "active", updatedAt: new Date() })
    .where(eq(features.id, feature.id));
  const [live] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: quality.id,
      agentProfileId: qa.id,
      prompt: "verify the work",
      status: "running",
      executor: "runner",
      cliSessionId: "qa-sess",
    })
    .returning({ id: agentRuns.id });
  await ctx.db.insert(featureMessages).values({
    featureId: feature.id,
    text: "the tests fail on empty input",
  });

  assert.equal((await app.request(`/api/features/${feature.id}/back`, { method: "POST" })).status, 200);

  const parked = await ctx.db.select().from(featureMessages).where(eq(featureMessages.featureId, feature.id));
  assert.equal(parked.length, 1);
  assert.equal(parked[0]?.status, "queued", "send-back leaves the parked message for the next conversation");

  // The stopped run's terminal path must not start the destination agent.
  await deliverQueuedMessage(ctx, live!.id);
  const afterDeliver = await json<{
    currentStageId: string;
    runs: { id: string; status: string; agentProfileId: string; stageId: string }[];
  }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(afterDeliver.runs.find((r) => r.id === live!.id)?.status, "cancelled");
  assert.equal(afterDeliver.runs.length, 1, "ending the previous run does not start the destination agent");
  assert.equal(afterDeliver.currentStageId, review.id);

  const reply = await json<{ queued: boolean; run?: { id: string; prompt: string } }>(
    await app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "add a null check like the review asked" }),
    }),
  );
  assert.ok(reply.run, "the person's next message starts the destination conversation");
  const [started] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, reply.run!.id));
  assert.equal(started?.agentProfileId, reviewer.id, "the Code review agent answers, not QA");
  assert.equal(started?.stageId, review.id);
  assert.equal(started?.cliSessionId, null, "a different agent starts a fresh session");
  assert.match(started?.prompt ?? "", /the tests fail on empty input/);
  assert.match(started?.prompt ?? "", /add a null check like the review asked/);
  // Runner-executed to read the prompt. Cancelled so later tests do not claim
  // it.
  await markCancelled(ctx, started!.id);
});

test("a done card refuses new work and can be reopened", { timeout: 90_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Right edge");
  const feature = await createFeature(project.id, "Finish me");
  const profile = await fakeProfile("right-edge-fake");

  for (let i = 0; i <= projectStages.length; i++) {
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  }
  const done = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${feature.id}`),
  );
  assert.equal(done.status, "done");
  const lastStage = projectStages[projectStages.length - 1]!;
  assert.equal(done.currentStageId, lastStage.id, "a done card keeps the stage it finished in");

  for (const path of ["advance", "approve", "reject", "finish"]) {
    const res = await app.request(`/api/features/${feature.id}/${path}`, { method: "POST" });
    assert.equal(res.status, 409, `${path} must refuse a done card`);
  }
  const dragged = await app.request(`/api/features/${feature.id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stageId: projectStages[0]!.id }),
  });
  assert.equal(dragged.status, 409, "move must refuse a done card too");
  const started = await app.request("/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
  });
  assert.equal(started.status, 409, "an agent must not start on a done card");
  assert.match(((await started.json()) as { error: string }).error, /reopen it first/);

  const reopened = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${feature.id}/back`, { method: "POST" }),
  );
  assert.equal(reopened.status, "active");
  assert.equal(reopened.currentStageId, lastStage.id, "reopening returns to the last stage, not before it");

  const runs = await json<{ runs: unknown[] }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(runs.runs.length, 0, "no run starts just because a card was reopened");

  const again = await app.request(`/api/features/${feature.id}/approve`, { method: "POST" });
  assert.equal(again.status, 200, "the reopened stage can be approved");
  const finished = await json<{ status: string }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(finished.status, "done");
});

test("a card can be marked done from any stage, and reopens into the one it left", { timeout: 90_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Early finish");
  const feature = await createFeature(project.id, "Finish early");
  const profile = await fakeProfile("early-finish-fake");
  const second = projectStages[1]!;

  await app.request(`/api/features/${feature.id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stageId: second.id }),
  });
  const done = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${feature.id}/finish`, { method: "POST" }),
  );
  assert.equal(done.status, "done");
  assert.equal(done.currentStageId, second.id, "the card keeps the stage it was finished from");

  // The gate evaluation on arrival must leave a finished card alone.
  await new Promise((r) => setTimeout(r, 1500));
  const settled = await json<{ status: string }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(settled.status, "done", "the stage's gate must not un-finish the card behind you");
  const history = await json<
    { kind: string; trigger: string; fromStageId: string | null; toStageId: string | null; toStatus: string | null }[]
  >(await app.request(`/api/features/${feature.id}/history`));
  const left = history.filter((e) => e.kind === "stage_moved" && e.toStageId === null);
  assert.equal(left.length, 1, "finishing records the move off the stage once");
  assert.equal(left[0]?.fromStageId, second.id);
  assert.equal(left[0]?.trigger, "manual");
  assert.ok(
    history.some((e) => e.kind === "status_changed" && e.toStatus === "done" && e.trigger === "manual"),
    "and the status change, so the history does not read as a trip to the backlog",
  );
  const started = await app.request("/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
  });
  assert.equal(started.status, 409, "an agent must not start on a card marked done early");
  const twice = await app.request(`/api/features/${feature.id}/finish`, { method: "POST" });
  assert.equal(twice.status, 409, "finishing it again is refused rather than logged twice");

  const reopened = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${feature.id}/back`, { method: "POST" }),
  );
  assert.equal(reopened.status, "active");
  assert.equal(reopened.currentStageId, second.id, "not the last stage, and not the one before it");

  const never = await createFeature(project.id, "Never started");
  const skipped = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${never.id}/finish`, { method: "POST" }),
  );
  assert.equal(skipped.status, "done");
  assert.equal(skipped.currentStageId, null);
  const backToBacklog = await json<{ status: string; currentStageId: string | null }>(
    await app.request(`/api/features/${never.id}/back`, { method: "POST" }),
  );
  assert.equal(backToBacklog.status, "active");
  assert.equal(backToBacklog.currentStageId, null, "a card finished from the backlog reopens there");
});

test("full feature lifecycle with fake agent", { timeout: 90_000 }, async () => {
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Fixture", localPath: repoDir }),
    }),
  );
  await unassignStages(project.id);
  const pipeline = await json<{ stages: { id: string; name: string; position: number }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.equal(pipeline.stages.length, 3);

  const feature = await json<{ id: string }>(
    await app.request("/api/features", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id, title: "Test feature", description: "Do a thing." }),
    }),
  );
  const advanced = await json<{ currentStageId: string; status: string }>(
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" }),
  );
  assert.equal(advanced.status, "active");
  assert.equal(advanced.currentStageId, pipeline.stages[0]!.id);

  const profile = await json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Fake", cli: "fake", model: "fake-1" }),
    }),
  );
  const created = await json<{ id: string; status: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(created.status, "queued");

  let finished: { status: string; cliSessionId: string | null; costUsd: string | null } | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const current = await json<{ status: string; cliSessionId: string | null; costUsd: string | null }>(
      await app.request(`/api/runs/${created.id}`),
    );
    if (["succeeded", "failed", "cancelled"].includes(current.status)) {
      finished = current;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(finished, "run did not finish in time");
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.cliSessionId, "fake-session-1");

  const transcriptRes = await app.request(`/api/runs/${created.id}/transcript`);
  const transcript = await transcriptRes.text();
  const lines = transcript.split("\n");
  assert.match(lines[0]!, /^cursor\|\d+\|succeeded$/);
  assert.ok(lines.some((l) => l.includes("Working on it.")), `transcript missing message: ${transcript}`);
  assert.ok(lines.some((l) => l.startsWith("[done")), `transcript missing done marker: ${transcript}`);

  const lastSeq = Number(lines[0]!.split("|")[1]);
  const incremental = await (await app.request(`/api/runs/${created.id}/transcript?since=${lastSeq}`)).text();
  assert.equal(incremental.split("\n").length, 1);

  const repos = await json<{ name: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  const worktree = ctx.worktrees.worktreePath(feature.id, repos[0]!.name);
  const log = await run("git", ["-C", worktree, "log", "--oneline"]);
  assert.match(log.stdout, /fake agent commit/);

  // The evaluate job is queued, so wait for "gated" instead of racing it.
  await waitForFeatureStatus(feature.id, ["gated"]);

  const board = await (await app.request(`/api/projects/${project.id}/board/plain`)).text();
  // Cost and output are dashes when empty. A succeeded run shows no output.
  assert.match(
    board,
    new RegExp(
      `feature\\|${feature.id}\\|${advanced.currentStageId}\\|gated\\|succeeded\\|${created.id}\\|[^|]*\\|-\\|Test feature`,
    ),
    board,
  );

  const next = await json<{ currentStageId: string }>(
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" }),
  );
  assert.equal(next.currentStageId, pipeline.stages[1]!.id);

  const failing = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        featureId: feature.id,
        agentProfileId: profile.id,
        prompt: "please FAIL this run",
      }),
    }),
  );
  let failStatus = "";
  const failDeadline = Date.now() + 60_000;
  while (Date.now() < failDeadline) {
    const current = await json<{ status: string }>(await app.request(`/api/runs/${failing.id}`));
    if (["succeeded", "failed", "cancelled"].includes(current.status)) {
      failStatus = current.status;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(failStatus, "failed");
});

test("command gate auto-advances the card when it passes", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Command gate");
  const feature = await createFeature(project.id, "Auto advance me");
  const profile = await fakeProfile("gate-fake-pass");

  await patchStage(stages[0]!.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "test -f .bento-fake-output", timeoutSec: 30 }],
  });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(run.id), "succeeded");

  const settled = await waitForStage(feature.id, stages[1]!.id);
  assert.equal(settled.status, "active");

  assert.equal(await waitForLastTransition(feature.id, "gate_auto"), "gate_auto");
});

test("failing command gate holds the card and recheck can clear it", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Failing gate");
  const feature = await createFeature(project.id, "Hold me");
  const profile = await fakeProfile("gate-fake-hold");

  await patchStage(stages[0]!.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "test -f never-created-by-anyone", timeoutSec: 30 }],
  });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  await waitForRun(run.id);

  const held = await waitForFeatureStatus(feature.id, ["gated"]);
  assert.equal(held.currentStageId, stages[0]!.id, "card must not advance past a failing gate");

  const gate = await json<{ checks: { status: string; detail: { message: string } }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );
  assert.equal(gate.checks[0]?.status, "failed");
  assert.match(gate.checks[0]?.detail.message ?? "", /exited 1/);

  await patchStage(stages[0]!.id, { gateCriteria: [{ type: "command", cmd: "true", timeoutSec: 30 }] });
  await app.request(`/api/features/${feature.id}/recheck`, { method: "POST" });
  const cleared = await waitForStage(feature.id, stages[1]!.id);
  assert.equal(cleared.status, "active");
});

/** A stage still carrying the older `manual` criterion is read as manual. */
test("a manual stage decides on the person alone, whatever else is listed", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Mixed gate");
  const feature = await createFeature(project.id, "Mixed criteria");

  await patchStage(stages[0]!.id, {
    gateType: "manual",
    gateCriteria: [{ type: "command", cmd: "false", timeoutSec: 30 }],
  });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForStage(feature.id, stages[0]!.id);

  const approved = await json<{ feature: { currentStageId: string } }>(
    await app.request(`/api/features/${feature.id}/approve`, { method: "POST" }),
  );
  assert.equal(
    approved.feature.currentStageId,
    stages[1]!.id,
    "approving a manual stage advances it, regardless of what its criteria say",
  );

  // Legacy: an automatic stage with a manual criterion waits for a person.
  await patchStage(stages[1]!.id, { gateType: "auto", gateCriteria: [{ type: "manual" }] });
  await new Promise((r) => setTimeout(r, 2_000));
  const held = await json<{ currentStageId: string }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(held.currentStageId, stages[1]!.id, "a manual criterion still means a person decides");
});


/**
 * Chaining runs two queued jobs (gate.evaluate, run.execute), so allow a
 * longer window.
 */
test("each stage can run a different agent, and advancing chains the next run", { timeout: 180_000 }, async () => {
  const { project, stages } = await setupProject("Per stage agents");
  const feature = await createFeature(project.id, "Chained stages");
  const designer = await fakeProfile("stage-designer");
  const implementer = await fakeProfile("stage-implementer");

  await patchStage(stages[0]!.id, {
    defaultAgentProfileId: designer.id,
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "true", timeoutSec: 30 }],
  });
  await patchStage(stages[1]!.id, { defaultAgentProfileId: implementer.id });

  // Entering stage 1 queues the designer. A manual start would be refused as
  // busy.
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const firstRun = await runByProfile(feature.id, designer.id);
  await waitForRun(firstRun.id);
  await waitForStage(feature.id, stages[1]!.id, 120_000);

  const chained = await runByProfile(feature.id, implementer.id);
  assert.equal(chained.stageId, stages[1]!.id);
});

/** The run is marked as continuing, so the console draws no new header. */
test("a stage on the same agent continues the card's session", { timeout: 180_000 }, async () => {
  const { project, stages } = await setupProject("Carried session");
  const feature = await createFeature(project.id, "Carried card");
  const agent = await fakeProfile("carried-agent");

  await patchStage(stages[0]!.id, {
    defaultAgentProfileId: agent.id,
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "true", timeoutSec: 30 }],
  });
  await patchStage(stages[1]!.id, { defaultAgentProfileId: agent.id });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForStage(feature.id, stages[1]!.id, 120_000);

  const deadline = Date.now() + 45_000;
  let second: typeof agentRuns.$inferSelect | undefined;
  while (Date.now() < deadline && !second) {
    [second] = await ctx.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.featureId, feature.id), eq(agentRuns.stageId, stages[1]!.id)));
    if (!second) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(second, "the second stage's agent started");
  assert.equal(second.cliSessionId, "fake-session-1", "it resumes the session the first stage left");
  assert.equal(await waitForRun(second.id), "succeeded");

  const reply = await json<{ run?: { id: string; cliSessionId: string | null } }>(
    await app.request(`/api/features/${feature.id}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "also cover the empty case" }),
    }),
  );
  assert.ok(reply.run, "an idle card answers a message with a run");
  assert.equal(reply.run.cliSessionId, "fake-session-1");
  assert.equal(await waitForRun(reply.run.id), "succeeded");

  const detail = await json<{ runs: { id: string; continues?: boolean }[] }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(detail.runs.find((r) => r.id === reply.run!.id)?.continues, true);
  assert.equal(detail.runs.find((r) => r.id === second!.id)?.continues, false, "a stage's own run keeps its header");

  const conversation = await json<{ blocks: { runId: string; continues?: boolean; events: { type: string; progress?: boolean }[] }[] }>(
    await app.request(`/api/features/${feature.id}/conversation`),
  );
  const block = conversation.blocks.find((b) => b.runId === reply.run!.id);
  assert.equal(block?.continues, true);
  assert.equal(
    block?.events.some((e) => e.progress),
    false,
    "a run that carries on shows no boot lines once it has finished",
  );
  const stageBlock = conversation.blocks.find((b) => b.runId === second!.id);
  assert.equal(stageBlock?.events.some((e) => e.progress), true, "a stage's own run still shows how it started");
});

/** A session does not borrow the first stage's gate. */
test("a session holds its agent open between messages, whatever the first stage's gate", { timeout: 120_000 }, async () => {
  const previousIdle = ctx.env.BENTO_LIVE_IDLE_SEC;
  ctx.env.BENTO_LIVE_IDLE_SEC = 20;
  try {
    const { project, stages } = await setupProject("Held session");
    await patchStage(stages[0]!.id, { gateType: "auto", gateCriteria: [{ type: "command", cmd: "true", timeoutSec: 30 }] });
    const started = await app.request(`/api/projects/${project.id}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cli: "fake", model: "fake-held-1", prompt: "LIVE hello" }),
    });
    assert.equal(started.status, 201, await started.clone().text());
    const session = (await started.json()) as { featureId: string; run: { id: string } };

    await waitForTurn(session.run.id);
    const sent = await json<{ queued: boolean; live?: boolean }>(
      await app.request(`/api/features/${session.featureId}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "one more thing" }),
      }),
    );
    assert.equal(sent.live, true, "the message reached the agent that was still there");
    assert.equal(await waitForRun(session.run.id, 90_000), "succeeded");
    const { runs } = await json<{ runs: unknown[] }>(await app.request(`/api/features/${session.featureId}`));
    assert.equal(runs.length, 1, "the follow-up needed no second run");
  } finally {
    ctx.env.BENTO_LIVE_IDLE_SEC = previousIdle;
  }
});

test("approving a stage lets go of the agent it was holding open", { timeout: 120_000 }, async () => {
  const previousIdle = ctx.env.BENTO_LIVE_IDLE_SEC;
  ctx.env.BENTO_LIVE_IDLE_SEC = 600;
  try {
    const { project, stages } = await setupProject("Held then approved");
    const feature = await createFeature(project.id, "Approved while held");
    const first = await fakeProfile("held-first");
    const next = await fakeProfile("held-next");
    await patchStage(stages[0]!.id, { gateType: "manual" });
    await patchStage(stages[1]!.id, { defaultAgentProfileId: next.id });
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

    const held = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: first.id, prompt: "LIVE hello" }),
      }),
    );
    await waitForTurn(held.id);

    const approved = await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
    assert.equal(approved.status, 200, await approved.clone().text());
    assert.equal(await waitForRun(held.id, 30_000), "succeeded", "the held agent ended as finished, long before its window");
    const chained = await runByProfile(feature.id, next.id);
    assert.equal(chained.stageId, stages[1]!.id, "the next stage's agent started");
    await waitForRun(chained.id);
  } finally {
    ctx.env.BENTO_LIVE_IDLE_SEC = previousIdle;
  }
});

async function waitForTurn(runId: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await json<{ status: string }>(await app.request(`/api/runs/${runId}`));
    if (TERMINAL_STATUSES.includes(current.status)) {
      assert.fail(`the run ended (${current.status}) instead of waiting for the next message`);
    }
    if (current.status === "running" && ctx.bus.runTurn(runId) === "waiting") return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail("the run never finished a turn and waited");
}

async function runByProfile(featureId: string, profileId: string, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await json<{ runs: { id: string; agentProfileId: string; stageId: string }[] }>(
      await app.request(`/api/features/${featureId}`),
    );
    const found = detail.runs.find((r) => r.agentProfileId === profileId);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no run by profile ${profileId} appeared within ${timeoutMs}ms`);
}

test("a finished run can be resumed in the same CLI session", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Resume");
  const feature = await createFeature(project.id, "Resume me");
  const profile = await fakeProfile("resume-fake");

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const first = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  await waitForRun(first.id);

  const resumed = await json<{ id: string; cliSessionId: string; prompt: string }>(
    await app.request(`/api/runs/${first.id}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "also handle the empty case" }),
    }),
  );
  assert.equal(resumed.cliSessionId, "fake-session-1");
  assert.equal(resumed.prompt, "also handle the empty case");
  assert.equal(await waitForRun(resumed.id), "succeeded");

  const { runs } = await json<{ runs: { id: string }[] }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.id, resumed.id, "the latest run leads the list");
});

/** A typed model and the API skip the picker, so the pairing is checked when stored. */
test("an agent can be edited, and its stages follow it", { timeout: 60_000 }, async () => {
  const created = await json<{ id: string; name: string; model: string; extraArgs: string[] }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Before", cli: "claude-code", model: "claude-opus-5", extraArgs: ["--verbose"] }),
    }),
  );
  const { project, stages: projectStages } = await setupProject("Editing");
  const stage = projectStages[0]!;
  await patchStage(stage.id, { defaultAgentProfileId: created.id });

  const patch = (body: unknown, id = created.id) =>
    app.request(`/api/profiles/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // A rename must not reset other fields, such as extraArgs to its default.
  const renamed = await json<{ name: string; model: string; extraArgs: string[] }>(await patch({ name: "After" }));
  assert.equal(renamed.name, "After");
  assert.equal(renamed.model, "claude-opus-5", "a rename must not move the model");
  assert.deepEqual(renamed.extraArgs, ["--verbose"], "a rename must not clear the flags");

  // The pairing is checked against the merged row, not the body alone.
  const impossible = await patch({ model: "gpt-5-pro" });
  assert.equal(impossible.status, 400, "Claude Code still cannot run an OpenAI model");
  const stillThere = await json<{ model: string }>(await app.request(`/api/profiles`)).then((rows) =>
    (rows as unknown as { id: string; model: string }[]).find((p) => p.id === created.id),
  );
  assert.equal(stillThere?.model, "claude-opus-5", "a refused edit must not be applied");

  const moved = await json<{ cli: string; model: string }>(
    await patch({ cli: "opencode", model: "openai/gpt-5-pro" }),
  );
  assert.equal(moved.cli, "opencode");
  assert.equal(moved.model, "openai/gpt-5-pro");

  const pipeline = await json<{ stages: { id: string; defaultAgentProfileId: string | null }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.equal(pipeline.stages.find((s) => s.id === stage.id)?.defaultAgentProfileId, created.id);

  assert.equal((await patch({ name: "x" }, "00000000-0000-0000-0000-000000000000")).status, 404);
  assert.equal((await patch({})).status, 400, "an empty patch is a mistake, not a no-op");
});

/** Unordered, an update moves the row to the end of the heap and of the list. */
test("agents are listed alphabetically, and an edit does not move one", async () => {
  const post = (name: string) =>
    app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, cli: "claude-code", model: "claude-opus-5" }),
    });

  const names = ["zz sorting Zebra", "zz sorting alpha", "zz sorting Middle"];
  const ids: Record<string, string> = {};
  for (const name of names) {
    const row = await json<{ id: string; name: string }>(await post(name));
    ids[name] = row.id;
  }

  const listed = async () =>
    (await json<{ id: string; name: string }[]>(await app.request("/api/profiles")))
      .filter((p) => p.name.startsWith("zz sorting "))
      .map((p) => p.name);

  assert.deepEqual(await listed(), ["zz sorting alpha", "zz sorting Middle", "zz sorting Zebra"]);

  await app.request(`/api/profiles/${ids["zz sorting alpha"]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-5" }),
  });
  assert.deepEqual(
    await listed(),
    ["zz sorting alpha", "zz sorting Middle", "zz sorting Zebra"],
    "editing an agent must not move it in the list",
  );
});

test("an impossible pairing of coding agent and model is refused", async () => {
  const post = (body: unknown) =>
    app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const refused = await post({ name: "wrong", cli: "claude-code", model: "gpt-5-pro" });
  assert.equal(refused.status, 400, "Claude Code cannot run an OpenAI model");
  assert.match(((await refused.json()) as { error: string }).error, /cannot run OpenAI models/);

  const listed = (await json<{ name: string }[]>(await app.request("/api/profiles"))).filter(
    (p) => p.name === "wrong",
  );
  assert.equal(listed.length, 0, "a refused pairing must not be stored");

  const allowed = await post({ name: "opus on claude code", cli: "claude-code", model: "claude-opus-5" });
  assert.equal(allowed.status, 201, "Claude Code running Opus is the ordinary case");

  const wide = await post({ name: "gpt on opencode", cli: "opencode", model: "openai/gpt-5-pro" });
  assert.equal(wide.status, 201, "opencode names its provider, so it reaches OpenAI");

  const harness = await post({ name: "DeepSeek harness", cli: "dsh", model: "deepseek-v4-pro" });
  assert.equal(harness.status, 201, "DeepSeek Harness accepts its bare model id");
  const prefixedHarness = await post({ name: "prefixed harness", cli: "dsh", model: "deepseek/deepseek-v4-pro" });
  assert.equal(prefixedHarness.status, 400, "DeepSeek Harness cannot accept provider-prefixed model ids");
  assert.match(((await prefixedHarness.json()) as { error: string }).error, /bare model id/);

  const antigravity = await post({ name: "Antigravity", cli: "antigravity", model: "gemini-3.1-pro-high" });
  assert.equal(antigravity.status, 201, "the Antigravity CLI accepts its own model slug");
  const prefixedSlug = await post({
    name: "prefixed antigravity",
    cli: "antigravity",
    model: "google/gemini-3.1-pro-high",
  });
  assert.equal(prefixedSlug.status, 400, "an Antigravity slug carries no provider prefix");
  assert.match(((await prefixedSlug.json()) as { error: string }).error, /bare model id/);

  const muse = await post({ name: "Muse Code", cli: "muse", model: "muse-spark-1.3" });
  assert.equal(muse.status, 201, "Muse Code accepts its bare Muse Spark id");
  const prefixedMuse = await post({ name: "prefixed muse", cli: "muse", model: "meta/muse-spark-1.3" });
  assert.equal(prefixedMuse.status, 400, "Muse Code cannot accept provider-prefixed model ids");
  assert.match(((await prefixedMuse.json()) as { error: string }).error, /bare model id/);

  const fx = await post({ name: "fx", cli: "fx", model: "moonshotai/kimi-k3" });
  assert.equal(fx.status, 201, "fx accepts a Gateway slug");
  const fxClaude = await post({ name: "fx claude", cli: "fx", model: "anthropic/claude-sonnet-5" });
  assert.equal(fxClaude.status, 201, "a slash on fx is a Gateway slug, not a vendor prefix");
  const fxPrefixed = await post({ name: "fx prefixed", cli: "fx", model: "vercel/moonshotai/kimi-k3" });
  assert.equal(fxPrefixed.status, 201, "a vercel/ prefix on fx is still Gateway");
  const piGateway = await post({ name: "pi gateway", cli: "pi", model: "vercel/moonshotai/kimi-k3" });
  assert.equal(piGateway.status, 201, "pi reaches Gateway with a vercel/ prefix");
  const codexGateway = await post({ name: "codex gateway", cli: "codex", model: "vercel/openai/gpt-5.4" });
  assert.equal(codexGateway.status, 201, "Codex reaches Gateway with a vercel/ prefix");

  // A model the catalog does not know yet is allowed.
  const unknown = await post({ name: "next week's model", cli: "claude-code", model: "claude-opus-9" });
  assert.equal(unknown.status, 201, "an unprovable pairing must not be refused");
});

test("a card crosses an automatic pipeline with no human input", { timeout: 180_000 }, async () => {
  const { project, stages } = await setupProject("autopilot");
  const profile = await fakeProfile("autopilot agent");
  for (const stage of stages) {
    await patchStage(stage.id, { gateType: "auto", gateCriteria: [], defaultAgentProfileId: profile.id });
  }

  const feature = await createFeature(project.id, "walks by itself");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  await waitForFeatureStatus(feature.id, ["done"], 150_000);

  const events = await json<{ kind: string; trigger: string }[]>(
    await app.request(`/api/features/${feature.id}/history`),
  );
  const automatic = events.filter((e) => e.kind === "stage_moved" && e.trigger === "gate_auto");
  assert.ok(
    automatic.length >= stages.length - 1,
    `expected the card to advance itself through the stages, saw ${automatic.length} automatic moves`,
  );
});

test("a manual stage waits for a person, then approve advances and reject goes back", { timeout: 120_000 }, async () => {
  const { project, stages } = await setupProject("manual gate");
  const first = stages[0]!;
  const second = stages[1]!;
  await patchStage(first.id, { gateType: "manual", gateCriteria: [] });
  await patchStage(second.id, { gateType: "manual", gateCriteria: [] });

  const feature = await createFeature(project.id, "needs a person");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForStage(feature.id, first.id);

  await new Promise((r) => setTimeout(r, 3_000));
  let now = await json<{ currentStageId: string }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(now.currentStageId, first.id, "a manual stage must not advance by itself");

  // It must read as "gated", which is what the board colours on.
  const waiting = await waitForFeatureStatus(feature.id, ["gated"], 30_000);
  assert.equal(waiting.currentStageId, first.id);
  const gate = await json<{ checks: { detail: { message?: string } }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );
  assert.match(gate.checks.map((c) => c.detail?.message ?? "").join(" "), /Waiting for your approval/);

  const approved = await app.request(`/api/features/${feature.id}/approve`, { method: "POST" });
  assert.equal(approved.status, 200);
  await waitForStage(feature.id, second.id);

  const rejected = await app.request(`/api/features/${feature.id}/reject?reason=not+yet`, { method: "POST" });
  assert.equal(rejected.status, 200);
  await waitForStage(feature.id, first.id);

  now = await json<{ currentStageId: string }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(now.currentStageId, first.id, "rejecting sends the card back a stage");
});

/** Nothing would evaluate the card again, so the hold must say why. */
test("an automatic stage with no agent holds the card and says why", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("no agent");
  const first = stages[0]!;
  await patchStage(first.id, { gateType: "auto", gateCriteria: [], defaultAgentProfileId: null });

  const feature = await createFeature(project.id, "nothing to run");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForFeatureStatus(feature.id, ["gated"], 60_000);

  const gate = await json<{ checks: { detail: { message?: string } }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );
  assert.match(
    gate.checks.map((c) => c.detail?.message ?? "").join(" "),
    /No agent is assigned/,
    "the card must say why it stopped",
  );
});

/** Two facts: the agent's work is done, and nobody has decided yet. */
test("a finished manual stage says the agent completed and that approval is pending", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("says both");
  const profile = await fakeProfile("says-both-agent");
  await patchStage(stages[0]!.id, { gateType: "manual", gateCriteria: [], defaultAgentProfileId: profile.id });

  const feature = await createFeature(project.id, "done but undecided");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForFeatureStatus(feature.id, ["gated"], 60_000);

  const gate = await json<{ checks: { criterion: { type: string }; status: string; detail: { message?: string } }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );

  const run = gate.checks.find((c) => c.criterion.type === "run_succeeded");
  assert.ok(run, "the card should say what happened to the agent");
  assert.equal(run.status, "passed", "the agent finished, so this must not read as unsatisfied");
  assert.match(run.detail?.message ?? "", /completed/);

  const approval = gate.checks.find((c) => c.criterion.type === "manual");
  assert.ok(approval, "and that a person still has to decide");
  assert.equal(approval.status, "pending");
  assert.match(approval.detail?.message ?? "", /Waiting for your approval/);
});

/** Codex, Cursor and opencode print no cost, so the total must say what is unmeasured. */
test("usage says how much of the spend it could not measure", { timeout: 120_000 }, async () => {
  const { project, stages } = await setupProject("spend");
  const profile = await fakeProfile("spend agent");
  await patchStage(stages[0]!.id, { gateType: "manual", gateCriteria: [], defaultAgentProfileId: profile.id });

  const feature = await createFeature(project.id, "costs something");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForFeatureStatus(feature.id, ["gated"], 60_000);

  const idle = await createFeature(project.id, "never ran");
  const usage = await json<{
    totalUsd: number;
    totalRuns: number;
    runsWithoutCost: number;
    byFeature: { featureId: string; title: string; runs: number; costUsd: number | null; runsWithoutCost: number }[];
  }>(await app.request(`/api/projects/${project.id}/usage`));
  assert.ok(usage.totalRuns >= 1, "the run should be counted");
  assert.ok(usage.totalUsd > 0, "a reported cost should reach the total");
  assert.equal(typeof usage.runsWithoutCost, "number", "coverage is always stated, even when complete");

  const billed = usage.byFeature.find((row) => row.featureId === feature.id);
  assert.ok(billed, "the card that ran should appear on the spend rollup");
  assert.ok((billed.costUsd ?? 0) > 0, "a reported cost should reach the card");
  assert.ok(billed.runs >= 1);
  const untouched = usage.byFeature.find((row) => row.featureId === idle.id);
  assert.ok(untouched, "a card that never ran still belongs on the spend page");
  assert.equal(untouched.runs, 0);
  assert.equal(untouched.costUsd, null, "no runs is not the same as zero dollars");

  // The board carries the same figure. A dash means unreported, not zero.
  const board = await (await app.request(`/api/projects/${project.id}/board/plain`)).text();
  const line = board.split("\n").find((l) => l.startsWith(`feature|${feature.id}|`))!;
  const cost = line.split("|")[6]!;
  assert.match(cost, /^\d+\.\d\d$/, `expected a cost field on the board line, got ${cost}`);
});

/** Judge runs and runs still in flight are not spend. */
test("usage ignores judge runs and in-flight runs", async () => {
  const { project, stages: projectStages } = await setupProject("spend-filter");
  const worker = await fakeProfile("spend-worker");
  const judge = await fakeProfile("spend-judge");
  const feature = await createFeature(project.id, "judged and running");
  const idle = await createFeature(project.id, "never ran");
  const stage = projectStages[0]!;

  await ctx.db.insert(agentRuns).values([
    {
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: worker.id,
      prompt: "build it",
      role: "stage",
      status: "succeeded",
      executor: "server",
      costUsd: "4.20",
    },
    {
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: judge.id,
      prompt: `${JUDGE_PROMPT_PREFIX} for the stage "Build".`,
      role: "judge",
      status: "succeeded",
      executor: "server",
      costUsd: "9.99",
    },
    {
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: worker.id,
      prompt: "still going",
      role: "stage",
      status: "running",
      executor: "server",
      costUsd: null,
    },
  ]);

  const usage = await json<{
    totalUsd: number;
    totalRuns: number;
    runsWithoutCost: number;
    byFeature: { featureId: string; title: string; runs: number; costUsd: number | null; runsWithoutCost: number }[];
  }>(await app.request(`/api/projects/${project.id}/usage`));

  assert.equal(usage.totalRuns, 1, "only the finished task run is a spend run");
  assert.equal(usage.totalUsd, 4.2);
  assert.equal(usage.runsWithoutCost, 0, "an in-flight null is not silent coverage");

  const billed = usage.byFeature.find((row) => row.featureId === feature.id);
  assert.ok(billed);
  assert.equal(billed.runs, 1);
  assert.equal(billed.costUsd, 4.2);
  assert.equal(billed.runsWithoutCost, 0);
  const untouched = usage.byFeature.find((row) => row.featureId === idle.id);
  assert.ok(untouched);
  assert.equal(untouched.runs, 0);
  assert.equal(untouched.costUsd, null);
});

/** A card counts once, at its latest completion, and only while still done. */
test("completions count done cards once, at their latest completion", async () => {
  const { project } = await setupProject("completions");
  const now = Date.now();
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
  const fortyDaysAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);

  const doneNow = await createFeature(project.id, "done recently");
  const reopened = await createFeature(project.id, "done then reopened");
  const doneTwice = await createFeature(project.id, "done twice");
  const doneLongAgo = await createFeature(project.id, "done long ago");
  await createFeature(project.id, "never finished");

  const finish = (featureId: string, at: Date) => ({
    featureId,
    kind: "status_changed" as const,
    fromStatus: "active",
    toStatus: "done",
    trigger: "manual" as const,
    at,
  });
  await ctx.db.insert(featureEvents).values([
    finish(doneNow.id, twoHoursAgo),
    finish(reopened.id, twoHoursAgo),
    finish(doneTwice.id, fortyDaysAgo),
    finish(doneTwice.id, twoHoursAgo),
    finish(doneLongAgo.id, fortyDaysAgo),
  ]);
  for (const id of [doneNow.id, doneTwice.id, doneLongAgo.id]) {
    await ctx.db.update(features).set({ status: "done" }).where(eq(features.id, id));
  }
  await ctx.db.update(features).set({ status: "active" }).where(eq(features.id, reopened.id));

  type Completions = {
    range: string;
    bucketUnit: string;
    total: number;
    buckets: { start: string; completed: number }[];
  };

  const week = await json<Completions>(
    await app.request(`/api/projects/${project.id}/completions?range=1w`),
  );
  assert.equal(week.bucketUnit, "day");
  assert.equal(week.buckets.length, 7, "a week is seven day buckets, empty days included");
  assert.equal(week.total, 2, "the recent card and the twice-done card, nothing else");
  assert.equal(
    week.buckets.reduce((sum, b) => sum + b.completed, 0),
    week.total,
    "the headline total is the sum of the bars",
  );
  const starts = week.buckets.map((b) => Date.parse(b.start));
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b), "buckets arrive oldest first");

  const day = await json<Completions>(
    await app.request(`/api/projects/${project.id}/completions?range=1d`),
  );
  assert.equal(day.bucketUnit, "hour");
  assert.equal(day.buckets.length, 24);
  assert.equal(day.total, 2, "both fresh completions fall inside the last day");

  const year = await json<Completions>(
    await app.request(`/api/projects/${project.id}/completions?range=1y`),
  );
  assert.equal(year.bucketUnit, "month");
  assert.equal(year.buckets.length, 12);
  assert.equal(year.total, 3, "the old completion appears, and the twice-done card still counts once");

  const defaulted = await json<Completions>(await app.request(`/api/projects/${project.id}/completions`));
  assert.equal(defaulted.range, "1m", "no range asked for means the last month");
  assert.equal(defaulted.buckets.length, 30);
  assert.equal(defaulted.total, 2, "a forty day old completion is outside the month");

  const bad = await app.request(`/api/projects/${project.id}/completions?range=2w`);
  assert.equal(bad.status, 400, "an unknown window is refused, not guessed at");
});

/** Everything counts the window [from, to), so the bars sum to the tiles. */
test("analytics figures cover one window, and the bars sum to the tiles", async () => {
  const { project, stages: projectStages } = await setupProject("analytics");
  const profile = await fakeProfile("analytics agent");
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  const hoursAgo = (n: number) => new Date(now - n * hour);
  const daysAgo = (n: number) => new Date(now - n * day);

  const recent = await createFeature(project.id, "done this week");
  const moved = await createFeature(project.id, "moved last week");
  const old = await createFeature(project.id, "done last month");
  await createFeature(project.id, "untouched");

  const [first, second] = projectStages;
  await ctx.db.insert(featureEvents).values([
    { featureId: recent.id, kind: "stage_moved", toStageId: first!.id, trigger: "manual", at: hoursAgo(2) },
    { featureId: recent.id, kind: "stage_moved", fromStageId: first!.id, toStageId: second!.id, trigger: "gate_auto", at: hoursAgo(1) },
    { featureId: recent.id, kind: "status_changed", fromStatus: "active", toStatus: "done", trigger: "manual", at: hoursAgo(1) },
    { featureId: moved.id, kind: "stage_moved", toStageId: first!.id, trigger: "agent_run", at: daysAgo(10) },
    { featureId: old.id, kind: "status_changed", fromStatus: "active", toStatus: "done", trigger: "manual", at: daysAgo(40) },
  ]);
  for (const id of [recent.id, old.id]) {
    await ctx.db.update(features).set({ status: "done" }).where(eq(features.id, id));
  }
  const run = (featureId: string, status: "succeeded" | "failed", endedAt: Date, costUsd: string | null, role: "stage" | "judge" = "stage") => ({
    type: "pipeline" as const,
    featureId,
    stageId: first!.id,
    agentProfileId: profile.id,
    prompt: "",
    status,
    executor: "server" as const,
    role,
    endedAt,
    costUsd,
  });
  await ctx.db.insert(agentRuns).values([
    run(recent.id, "succeeded", hoursAgo(1), "1.5"),
    run(recent.id, "failed", hoursAgo(1), null),
    run(recent.id, "succeeded", hoursAgo(1), "9", "judge"),
    run(moved.id, "succeeded", daysAgo(10), "2"),
    run(old.id, "succeeded", daysAgo(40), "4"),
  ]);

  type Analytics = {
    window: { range: string; from: string; to: string; bucketUnit: string };
    totals: Record<string, number>;
    previous: Record<string, number>;
    buckets: { start: string; completed: number; created: number; stageMoves: number; runs: number }[];
    byStage: { stageId: string | null; name: string; movesIn: number; cardsNow: number }[];
    byFeature: { featureId: string; runs: number; costUsd: number | null; runsWithoutCost: number; stageMoves: number }[];
    bySwarm: unknown[];
  };
  const sumOf = (a: Analytics, key: "completed" | "created" | "stageMoves" | "runs") =>
    a.buckets.reduce((sum, b) => sum + b[key], 0);

  const month = await json<Analytics>(await app.request(`/api/projects/${project.id}/analytics`));
  assert.equal(month.window.range, "1m", "no window asked for means the last month");
  assert.equal(month.window.bucketUnit, "day");
  assert.deepEqual(
    month.totals,
    {
      cardsCreated: 4,
      cardsCompleted: 1,
      stageMoves: 3,
      stageMovesByHand: 1,
      stageMovesAutomatic: 2,
      runs: 3,
      runsSucceeded: 2,
      runsFailed: 1,
      runsCancelled: 0,
      spendUsd: 3.5,
      runsWithoutCost: 1,
    },
    "a month holds this week's and last week's work, not the completion forty days back",
  );
  assert.equal(month.previous.cardsCompleted, 1, "the forty day old completion is in the window before");
  assert.equal(month.previous.runs, 1);
  assert.equal(month.previous.spendUsd, 4);
  assert.equal(month.previous.cardsCreated, 0);
  assert.ok(month.buckets.length === 30 || month.buckets.length === 31, `${month.buckets.length} day buckets, the first and last partial`);
  for (const key of ["completed", "created", "stageMoves", "runs"] as const) {
    const total = key === "completed" ? month.totals.cardsCompleted : key === "created" ? month.totals.cardsCreated : month.totals[key];
    assert.equal(sumOf(month, key), total, `the ${key} bars sum to the tile`);
  }
  const starts = month.buckets.map((b) => Date.parse(b.start));
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b), "buckets arrive oldest first");

  const byStage = month.byStage;
  assert.equal(byStage[0]?.stageId, first!.id);
  assert.equal(byStage[0]?.movesIn, 2, "two cards entered the first stage");
  assert.equal(byStage[1]?.movesIn, 1);
  const done = byStage[byStage.length - 1]!;
  assert.equal(done.stageId, null);
  assert.equal(done.name, "Done");
  assert.equal(done.movesIn, 1, "Done counts the way the tile counts");
  assert.equal(done.cardsNow, 2, "both done cards sit in Done now, whenever they got there");

  assert.deepEqual(
    month.byFeature.map((row) => [row.featureId, row.runs, row.costUsd, row.runsWithoutCost, row.stageMoves]),
    [
      [moved.id, 1, 2, 0, 1],
      [recent.id, 2, 1.5, 1, 2],
    ],
    "cards worked in the window, dearest first; the untouched card and the old one are not rows",
  );
  assert.deepEqual(month.bySwarm, []);

  const week = await json<Analytics>(await app.request(`/api/projects/${project.id}/analytics?range=1w`));
  assert.equal(week.totals.stageMoves, 2, "last week's move is outside a week");
  assert.equal(week.totals.runs, 2);
  assert.equal(week.totals.spendUsd, 1.5);
  assert.equal(week.previous.runs, 1, "the ten day old run is in the week before");

  const days = await json<Analytics>(await app.request(`/api/projects/${project.id}/analytics?range=3d`));
  assert.equal(days.window.bucketUnit, "6h", "three days are quarter days, not three bars");
  assert.ok(days.buckets.length === 12 || days.buckets.length === 13, `${days.buckets.length} quarter day buckets`);
  assert.equal(sumOf(days, "runs"), days.totals.runs);

  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const custom = await json<Analytics>(
    await app.request(`/api/projects/${project.id}/analytics?from=${iso(daysAgo(45))}&to=${iso(daysAgo(35))}`),
  );
  assert.equal(custom.window.range, "custom");
  assert.equal(custom.window.from, `${iso(daysAgo(45))}T00:00:00.000Z`);
  assert.equal(custom.window.to, `${iso(daysAgo(34))}T00:00:00.000Z`, "the last day is inside the window");
  assert.equal(custom.buckets.length, 11, "eleven whole days");
  assert.equal(custom.totals.cardsCompleted, 1);
  assert.equal(custom.totals.runs, 1);
  assert.equal(custom.totals.spendUsd, 4);
  assert.equal(custom.totals.cardsCreated, 0);
  assert.equal(custom.totals.stageMoves, 0);

  const unknown = await app.request(`/api/projects/${project.id}/analytics?range=1y`);
  assert.equal(unknown.status, 400, "an unknown window is refused, not guessed at");
  const backwards = await app.request(`/api/projects/${project.id}/analytics?from=2026-09-30&to=2026-09-01`);
  assert.equal(backwards.status, 400);
  const half = await app.request(`/api/projects/${project.id}/analytics?from=2026-09-01`);
  assert.equal(half.status, 400, "one date is not a window");
});

test("webhooks are rejected without a valid signature", async () => {
  const res = await app.request("/api/webhooks/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "pull_request" },
    body: JSON.stringify({ action: "opened" }),
  });
  // No webhook secret is configured, so an unsigned payload is refused.
  assert.equal(res.status, 503);
});

test("a project can span several repositories", { timeout: 90_000 }, async () => {
  const secondRepo = await mkdtemp(path.join(tmpdir(), "bento-fixture-two-"));
  await run("git", ["-C", secondRepo, "init", "-b", "main"]);
  await writeFile(path.join(secondRepo, "service.md"), "backend\n");
  await run("git", ["-C", secondRepo, "add", "-A"]);
  await run("git", [
    "-C", secondRepo, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "init",
  ]);

  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Two repos",
        repositories: [
          { name: "web", localPath: repoDir },
          { name: "api", localPath: secondRepo },
        ],
      }),
    }),
  );
  await unassignStages(project.id);

  const repos = await json<{ name: string; position: number }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.deepEqual(
    repos.map((r) => r.name),
    ["web", "api"],
  );

  const feature = await createFeature(project.id, "Cross cutting change");
  const profile = await fakeProfile("multi-repo-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const started = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(started.id), "succeeded");

  // With several repos the agent starts at the workspace root.
  const workspace = ctx.worktrees.workspacePath(feature.id);
  for (const name of ["web", "api"]) {
    const dir = path.join(workspace, name);
    const gitDir = await run("git", ["-C", dir, "rev-parse", "--git-dir"]);
    assert.ok(gitDir.stdout.trim(), `${name} should be a git worktree`);
    const branch = await run("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
    assert.match(branch.stdout.trim(), /^feature\//, `${name} should be on the feature branch`);
  }
});

test("a project keeps at least one repository", { timeout: 60_000 }, async () => {
  const { project } = await setupProject("Single repo");
  const repos = await json<{ id: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  assert.equal(repos.length, 1, "the localPath shorthand creates one repository");

  const res = await app.request(`/api/projects/${project.id}/repositories/${repos[0]!.id}`, { method: "DELETE" });
  assert.equal(res.status, 409, "removing the last repository is refused");
});

/** artifacts/ in the workspace is where agents put previews, not a checkout. */
test("a repository cannot claim the artifacts directory", { timeout: 60_000 }, async () => {
  const { project } = await setupProject("Reserved name");

  const typed = await app.request(`/api/projects/${project.id}/repositories`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "artifacts", localPath: repoDir }),
  });
  assert.equal(typed.status, 400, "a repository named artifacts should be refused");

  const parent = await mkdtemp(path.join(tmpdir(), "bento-fixture-reserved-"));
  const dir = path.join(parent, "artifacts");
  await mkdir(dir);
  await run("git", ["-C", dir, "init", "-b", "main"]);
  await writeFile(path.join(dir, "README.md"), "reserved\n");
  await run("git", ["-C", dir, "add", "-A"]);
  await run("git", ["-C", dir, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "init"]);

  const derived = await json<{ name: string }>(
    await app.request(`/api/projects/${project.id}/repositories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ localPath: dir }),
    }),
  );
  assert.equal(derived.name, "artifacts-2", "a derived artifacts name should be suffixed, not claimed");

  const created = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Reserved at creation", repositories: [{ localPath: dir }] }),
    }),
  );
  const names = (await json<{ name: string }[]>(
    await app.request(`/api/projects/${created.id}/repositories`),
  )).map((r) => r.name);
  assert.deepEqual(names, ["artifacts-2"]);
});

test("publication transcript events arrive before a successful run is done", { timeout: 90_000 }, async () => {
  const source = await fixtureRepo("publication-order");

  let allowPublication!: () => void;
  const publicationAllowed = new Promise<void>((resolve) => {
    allowPublication = resolve;
  });
  let reportPublicationStarted!: () => void;
  const publicationStarted = new Promise<void>((resolve) => {
    reportPublicationStarted = resolve;
  });
  const publisher = {
    async pushToken() {
      reportPublicationStarted();
      await publicationAllowed;
      throw new Error("test publication failure");
    },
    async ensurePullRequest() {
      assert.fail("a failed push must not try to open a pull request");
    },
  };
  const previousGitHubApp = ctx.githubApp;

  let unsubscribeEvents = () => {};
  let unsubscribeDone = () => {};
  try {
    const project = await json<{ id: string }>(
      await app.request("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Publication order",
          repositories: [
            {
              name: "publication-order",
              localPath: source,
              repoUrl: "https://github.com/acme/publication-order",
              defaultBranch: "main",
            },
          ],
        }),
      }),
    );
    await unassignStages(project.id);
    await ctx.db.insert(organization).values({
      id: "publication-order-org",
      name: "Publication Order",
      slug: "publication-order",
    });
    await ctx.db
      .update(projects)
      .set({ organizationId: "publication-order-org" })
      .where(eq(projects.id, project.id));
    const projectPipelines = await ctx.db
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(eq(pipelines.projectId, project.id));
    await ctx.db
      .update(pipelines)
      .set({ organizationId: "publication-order-org" })
      .where(eq(pipelines.projectId, project.id));
    for (const pipeline of projectPipelines) {
      await ctx.db
        .update(stages)
        .set({ organizationId: "publication-order-org", createPr: true })
        .where(eq(stages.pipelineId, pipeline.id));
    }
    await ctx.db.insert(githubInstallations).values({
      organizationId: "publication-order-org",
      installationId: "publication-order-installation",
      accountLogin: "acme",
      accountType: "Organization",
      installedBy: ctx.userId,
    });
    ctx.githubApp = {
      forInstallation() {
        return publisher;
      },
    } as unknown as NonNullable<AppContext["githubApp"]>;
    const feature = await createFeature(project.id, "Publish before done");
    const profile = await fakeProfile("publication-order-agent");
    await ctx.db
      .update(agentProfiles)
      .set({ organizationId: "publication-order-org" })
      .where(eq(agentProfiles.id, profile.id));
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
    const started = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
      }),
    );

    const observed: string[] = [];
    unsubscribeEvents = ctx.bus.onRunEvent(started.id, ({ event }) => {
      if (event.type === "message" && event.role === "system" && event.text.startsWith("Could not publish")) {
        observed.push("publication");
      }
    });
    const done = new Promise<string>((resolve) => {
      unsubscribeDone = ctx.bus.onRunDone(started.id, (status) => {
        observed.push("done");
        resolve(status);
      });
    });

    await publicationStarted;
    const whilePublishing = await json<{ status: string }>(await app.request(`/api/runs/${started.id}`));
    assert.equal(whilePublishing.status, "running", "the run must not become terminal before publication notes");

    allowPublication();
    assert.equal(await done, "succeeded");
    assert.deepEqual(observed, ["publication", "done"]);

    const transcript = await (await app.request(`/api/runs/${started.id}/transcript`)).text();
    assert.match(transcript, /Could not publish publication-order/);
    assert.match(transcript.split("\n")[0]!, /^cursor\|\d+\|succeeded$/);
  } finally {
    unsubscribeEvents();
    unsubscribeDone();
    if (previousGitHubApp) ctx.githubApp = previousGitHubApp;
    else delete ctx.githubApp;
    allowPublication();
  }
});

/**
 * The server re-reads merge state and marks the run "rebase" so its finish
 * republishes.
 */
test("resolve-conflicts starts the work agent on a conflicted pull request", { timeout: 60_000 }, async () => {
  const source = await fixtureRepo("resolve-conflicts");
  const previousGitHubApp = ctx.githubApp;
  let mergeAnswer: "clean" | "conflicted" | "unknown" = "conflicted";
  const asked: { owner: string; repo: string; prNumber: number }[] = [];
  const github = {
    async mergeState(ref: { owner: string; repo: string; prNumber: number }) {
      asked.push(ref);
      return { state: mergeAnswer };
    },
  };
  try {
    const project = await json<{ id: string }>(
      await app.request("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Resolve conflicts",
          repositories: [
            {
              name: "resolve-conflicts",
              localPath: source,
              repoUrl: "https://github.com/acme/resolve-conflicts",
              defaultBranch: "main",
            },
          ],
        }),
      }),
    );
    await unassignStages(project.id);
    // githubConnectionFor needs an organization with an installation.
    await ctx.db.insert(organization).values({
      id: "resolve-conflicts-org",
      name: "Resolve Conflicts",
      slug: "resolve-conflicts",
    });
    await ctx.db.update(projects).set({ organizationId: "resolve-conflicts-org" }).where(eq(projects.id, project.id));
    const projectPipelines = await ctx.db
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(eq(pipelines.projectId, project.id));
    await ctx.db
      .update(pipelines)
      .set({ organizationId: "resolve-conflicts-org" })
      .where(eq(pipelines.projectId, project.id));
    for (const p of projectPipelines) {
      await ctx.db.update(stages).set({ organizationId: "resolve-conflicts-org" }).where(eq(stages.pipelineId, p.id));
    }
    await ctx.db.insert(githubInstallations).values({
      organizationId: "resolve-conflicts-org",
      installationId: "resolve-conflicts-installation",
      accountLogin: "acme",
      accountType: "Organization",
      installedBy: ctx.userId,
    });
    ctx.githubApp = {
      forInstallation() {
        return github;
      },
    } as unknown as NonNullable<AppContext["githubApp"]>;

    const feature = await createFeature(project.id, "Conflicted card");
    const worker = await fakeProfile("resolve-conflicts-agent");
    await ctx.db
      .update(agentProfiles)
      .set({ organizationId: "resolve-conflicts-org" })
      .where(eq(agentProfiles.id, worker.id));

    const early = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(early.status, 409);

    await ctx.db.update(features).set({ branchName: "feature/conflicted" }).where(eq(features.id, feature.id));
    const [repoRow] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, project.id));
    await ctx.db.insert(featurePullRequests).values({
      featureId: feature.id,
      repositoryId: repoRow!.id,
      repoUrl: "https://github.com/acme/resolve-conflicts",
      branch: "feature/conflicted",
      number: 41,
      url: "https://github.com/acme/resolve-conflicts/pull/41",
    });

    const status = await json<{ name: string; number: number; state: string }[]>(
      await app.request(`/api/features/${feature.id}/merge-status`),
    );
    assert.equal(status.length, 1);
    assert.equal(status[0]?.number, 41);
    assert.equal(status[0]?.state, "conflicted");

    const noRun = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(noRun.status, 400);

    // On a runner the server cannot push the branch, so the button refuses.
    const pipeline = await json<{ stages: { id: string }[] }>(await app.request(`/api/projects/${project.id}/pipeline`));
    const [planted] = await ctx.db
      .insert(agentRuns)
      .values({
        type: "pipeline",
        featureId: feature.id,
        stageId: pipeline.stages[0]!.id,
        agentProfileId: worker.id,
        prompt: "build the thing",
        status: "succeeded",
        executor: "runner",
        cliSessionId: "conflict-sess",
      })
      .returning();
    const onRunner = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(onRunner.status, 409);
    assert.match(((await onRunner.json()) as { error: string }).error, /runner/);

    await ctx.db.update(agentRuns).set({ executor: "server" }).where(eq(agentRuns.id, planted!.id));
    const started = await json<{ id: string; role: string; agentProfileId: string; cliSessionId: string | null; prompt: string }>(
      await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" }),
    );
    assert.equal(started.role, "rebase");
    assert.equal(started.agentProfileId, worker.id, "the card's own agent resolves");
    assert.equal(started.cliSessionId, "conflict-sess", "inside the work conversation, where the intent lives");
    assert.match(started.prompt, /rebase/i);
    assert.match(started.prompt, /#41/);
    assert.match(started.prompt, /git fetch origin main/, "the fetch step is a runnable command");
    assert.deepEqual(asked.at(-1), { owner: "acme", repo: "resolve-conflicts", prNumber: 41 });

    const busy = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(busy.status, 409);
    await app.request(`/api/runs/${started.id}/cancel`, { method: "POST" });
    await waitForRun(started.id);

    mergeAnswer = "clean";
    const clean = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(clean.status, 409);
    assert.match(((await clean.json()) as { error: string }).error, /no merge conflicts/);

    // "unknown" is not "clean": GitHub may still be computing.
    mergeAnswer = "unknown";
    const unknown = await app.request(`/api/features/${feature.id}/resolve-conflicts`, { method: "POST" });
    assert.equal(unknown.status, 409);
    assert.match(((await unknown.json()) as { error: string }).error, /not finished computing/);

    // A hand-linked pull request writes only features.pr_number.
    mergeAnswer = "conflicted";
    await ctx.db.delete(featurePullRequests).where(eq(featurePullRequests.featureId, feature.id));
    await ctx.db.update(features).set({ prNumber: 41 }).where(eq(features.id, feature.id));
    const linked = await json<{ number: number; state: string }[]>(
      await app.request(`/api/features/${feature.id}/merge-status`),
    );
    assert.equal(linked.length, 1, "a hand-linked pull request still answers merge-status");
    assert.equal(linked[0]?.number, 41);
    assert.equal(linked[0]?.state, "conflicted");
  } finally {
    if (previousGitHubApp) ctx.githubApp = previousGitHubApp;
    else delete ctx.githubApp;
  }
});

/** The push is real, against a bare repository on disk. Only the GitHub API is faked. */
test("a stage set to create a pull request says when no GitHub connection exists", { timeout: 90_000 }, async () => {
  const { project, stages: initial } = await setupProject("PR mode");
  const first = initial[0]!;

  const updated = await json<{ createPr: boolean }>(
    await app.request(`/api/stages/${first.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ createPr: true }),
    }),
  );
  assert.equal(updated.createPr, true, "the setting survives the round trip");

  const feature = await createFeature(project.id, "Wants a pull request");
  const profile = await fakeProfile("pr-mode-agent");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const started = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(started.id), "succeeded");

  const transcript = await (await app.request(`/api/runs/${started.id}/transcript`)).text();
  assert.match(
    transcript,
    /no GitHub connection is configured/,
    "the transcript names the missing connection",
  );
  assert.match(transcript, /Settings, GitHub/, "and says where to fix it");

  await patchStage(first.id, { createPr: false });
  const second = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(second.id), "succeeded");
  const quiet = await (await app.request(`/api/runs/${second.id}/transcript`)).text();
  assert.ok(!/pull request/.test(quiet), "an unset stage publishes nothing and says nothing");
});

/** The fake judge answers INCOMPLETE when its prompt carries JUDGE_INCOMPLETE. */
test("a judge agent rules on the work before an automatic stage advances", { timeout: 180_000 }, async () => {
  const { project, stages: initial } = await setupProject("Judged pipeline");
  const first = initial[0]!;
  const second = initial[1]!;
  const worker = await fakeProfile("judged-worker");
  const approver = await fakeProfile("judge-approves");
  const rejecter = await json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "judge-rejects", cli: "fake", model: "fake-1", skill: "JUDGE_INCOMPLETE" }),
    }),
  );

  await patchStage(first.id, {
    gateType: "auto",
    defaultAgentProfileId: worker.id,
    gateCriteria: [{ type: "agent_judge", agentProfileId: rejecter.id }],
  });
  // The worker's finish starts the judge, and INCOMPLETE holds the card.
  const feature = await createFeature(project.id, "Judge me");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  // The card gates as soon as the judge starts, so wait for the ruling.
  type Gate = { checks: { criterion: { type: string }; status: string; detail: { message?: string } }[] };
  let ruling: Gate["checks"][number] | undefined;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const gate = await json<Gate>(await app.request(`/api/features/${feature.id}/gate`));
    ruling = gate.checks.find((check) => check.criterion.type === "agent_judge");
    if (ruling && ruling.status !== "pending") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(ruling?.status, "failed");
  assert.match(ruling?.detail.message ?? "", /incomplete/i);
  assert.match(ruling?.detail.message ?? "", /fake judge says no/i, "the judge's own reason reaches the card");

  await patchStage(first.id, {
    gateCriteria: [{ type: "agent_judge", agentProfileId: approver.id }],
  });
  await app.request(`/api/features/${feature.id}/recheck`, { method: "POST" });
  await waitForStage(feature.id, second.id);
});

/**
 * The push itself is tested in "the server pushes each repository the agent
 * committed in".
 */
test("publishing on demand says what it needs before it can push", { timeout: 60_000 }, async () => {
  const { project } = await setupProject("Manual publish");
  const feature = await createFeature(project.id, "Publish me by hand");

  const noBranch = await app.request(`/api/features/${feature.id}/publish`, { method: "POST" });
  assert.equal(noBranch.status, 409);
  assert.match(((await noBranch.json()) as { error: string }).error, /no branch yet/);

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const noGithub = await app.request(`/api/features/${feature.id}/publish`, { method: "POST" });
  assert.equal(noGithub.status, 409);
  assert.match(((await noGithub.json()) as { error: string }).error, /Settings, GitHub/);
});

/** A sprite's checkouts are exported through the driver, as a finished run's are. */
test("publishing on demand exports the card's sandbox when the driver keeps no host worktrees", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("sandbox-publish");
  await run("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/acme/sandbox-publish.git"]);
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Sandbox publish", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  const [repo] = await json<{ name: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));

  // An App installation, which githubConnectionFor answers before any token.
  await ctx.db.insert(organization).values({
    id: "sandbox-publish-org",
    name: "Sandbox Publish",
    slug: "sandbox-publish",
  });
  await ctx.db.update(projects).set({ organizationId: "sandbox-publish-org" }).where(eq(projects.id, project.id));
  await ctx.db.insert(githubInstallations).values({
    organizationId: "sandbox-publish-org",
    installationId: "sandbox-publish-installation",
    accountLogin: "acme",
    accountType: "Organization",
    installedBy: ctx.userId,
  });
  const feature = await createFeature(project.id, "Publish from the sandbox");
  const [stored] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(stored?.organizationId, "sandbox-publish-org", "the card inherits the project's organization");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const exported: string[] = [];
  let exportError: Error | null = null;
  const fakeDriver = {
    provider: "sprite",
    async provision(): Promise<never> {
      throw new Error("this test provisions nothing");
    },
    exec(): AsyncIterable<never> {
      throw new Error("this test execs nothing");
    },
    async destroy() {},
    async exportRepository(handle: SandboxHandle, name: string, base: string) {
      if (exportError) throw exportError;
      exported.push(`${handle.externalId}:${handle.workdir}:${name}->${base}`);
      return null;
    },
  };
  const previousDrivers = ctx.drivers;
  const previousGitHubApp = ctx.githubApp;
  ctx.drivers = singleDriver(fakeDriver as unknown as SandboxDriver);
  ctx.githubApp = {
    forInstallation(installationId: string) {
      assert.equal(installationId, "sandbox-publish-installation");
      return {
        async pushToken() {
          return "unused: nothing was committed, so nothing is pushed";
        },
        async ensurePullRequest() {
          assert.fail("nothing to publish means no pull request is opened");
        },
      };
    },
  } as unknown as NonNullable<AppContext["githubApp"]>;
  try {
    const noSandbox = await app.request(`/api/features/${feature.id}/publish`, { method: "POST" });
    assert.equal(noSandbox.status, 409);
    assert.match(((await noSandbox.json()) as { error: string }).error, /no sandbox yet/);

    await ctx.db.insert(sandboxes).values({
      projectId: project.id,
      featureId: feature.id,
      provider: "sprite",
      externalId: "sprite-publish-test",
      status: "hibernated",
      workdir: "/workspace",
    });
    const res = await app.request(`/api/features/${feature.id}/publish`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { published: [], failures: [], rebaseRun: null });
    assert.deepEqual(exported, [`sprite-publish-test:/workspace:${repo!.name}->main`]);

    exportError = new Error("the sandbox is gone");
    const dead = await app.request(`/api/features/${feature.id}/publish`, { method: "POST" });
    assert.equal(dead.status, 200);
    const body = (await dead.json()) as { published: unknown[]; failures: { name: string; reason: string }[] };
    assert.deepEqual(body.published, []);
    assert.equal(body.failures[0]?.name, repo!.name);
    assert.match(body.failures[0]?.reason ?? "", /the sandbox is gone/);
  } finally {
    ctx.drivers = previousDrivers;
    ctx.githubApp = previousGitHubApp;
  }
});

test("deleting an agent takes its runs with it", { timeout: 90_000 }, async () => {
  const { project, stages: pipelineStages } = await setupProject("Deletable agent");
  const feature = await createFeature(project.id, "Ran once");
  const profile = await fakeProfile("disposable");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await patchStage(pipelineStages[0]!.id, { defaultAgentProfileId: profile.id });
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(run.id, 90_000), "succeeded");

  const removed = await app.request(`/api/profiles/${profile.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(((await removed.json()) as { deletedRuns: number }).deletedRuns, 1, "it says what it took");

  const runs = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, run.id));
  assert.equal(runs.length, 0, "the run went with the agent");
  const events = await ctx.db.select().from(runEvents).where(eq(runEvents.runId, run.id));
  assert.equal(events.length, 0, "and so did its transcript");

  const pipeline = await json<{ stages: { id: string; defaultAgentProfileId: string | null }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.equal(pipeline.stages[0]?.defaultAgentProfileId, null);

  const history = await json<unknown[]>(await app.request(`/api/features/${feature.id}/history`));
  assert.ok(history.length > 0, "the card keeps its own history");
});

test("a card created by mistake can be deleted, and a repeat answers 404", async () => {
  const { project } = await setupProject("Deletable card");
  const feature = await createFeature(project.id, "Typo in the tilte");

  const deleted = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true });

  const listed = await json<{ id: string }[]>(await app.request(`/api/features?projectId=${project.id}`));
  assert.ok(!listed.some((f) => f.id === feature.id), "it is off the board, not filtered out of one view");
  assert.equal((await app.request(`/api/features/${feature.id}`)).status, 404);

  // 404 on a repeat, so the route does not confirm which ids exist.
  const again = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
  assert.equal(again.status, 404);
});

test("deleting a card whose driver is not configured does not ask for a retry", async () => {
  const { project } = await setupProject("Delete missing driver");
  const feature = await createFeature(project.id, "Sprite leftover");
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "sprite",
    externalId: `delete-sprite-${feature.id}`,
    status: "ready",
    workdir: "/workspace",
  });

  const deleted = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 409);
  const body = (await deleted.json()) as { error: string };
  assert.match(body.error, /No sprite driver is configured on this server/);
  assert.doesNotMatch(body.error, /try again/i);
  assert.equal((await app.request(`/api/features/${feature.id}`)).status, 200, "the card stays");
});

/** Transfer failures are 503 because a retry can work. A missing driver is not. */
test("attaching a file is refused when this server has no driver for the sandbox", async () => {
  const { project, stages } = await setupProject("Attach missing driver");
  const feature = await createFeature(project.id, "Attach");
  const profile = await fakeProfile("attach-missing-driver");
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stages[0]!.id,
    agentProfileId: profile.id,
    prompt: "work",
    status: "succeeded",
  });
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "sprite",
    externalId: `attach-sprite-${feature.id}`,
    status: "ready",
    workdir: "/workspace",
  });

  const res = await app.request(`/api/features/${feature.id}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "see attached",
      attachments: [{ name: "note.txt", mime: "text/plain", data: Buffer.from("hi").toString("base64") }],
    }),
  });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), {
    error: "This workspace cannot receive attachments from this server.",
  });
});

/**
 * Rows stored as docker are driven by local-process here, so the 501 names
 * that driver.
 */
test("rollback names the driver that was asked, and a missing driver is not unsupported rollback", async () => {
  const { project, stages } = await setupProject("Rollback driver");
  const feature = await createFeature(project.id, "Roll local");
  const profile = await fakeProfile("rollback-driver");
  const [dockerBox] = await ctx.db
    .insert(sandboxes)
    .values({
      projectId: project.id,
      featureId: feature.id,
      provider: "docker",
      externalId: `rollback-docker-${feature.id}`,
      status: "ready",
      workdir: "/workspace",
    })
    .returning();
  const [localRun] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stages[0]!.id,
      agentProfileId: profile.id,
      prompt: "work",
      status: "succeeded",
      sandboxId: dockerBox!.id,
      checkpointId: "snap-local",
    })
    .returning();

  const local = await app.request(`/api/runs/${localRun!.id}/rollback`, { method: "POST" });
  assert.equal(local.status, 501);
  const localBody = (await local.json()) as { error: string };
  assert.match(localBody.error, /local-process sandboxes do not support rollback/);

  const spriteFeature = await createFeature(project.id, "Roll sprite");
  const [spriteBox] = await ctx.db
    .insert(sandboxes)
    .values({
      projectId: project.id,
      featureId: spriteFeature.id,
      provider: "sprite",
      externalId: `rollback-sprite-${spriteFeature.id}`,
      status: "ready",
      workdir: "/workspace",
    })
    .returning();
  const [spriteRun] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: spriteFeature.id,
      stageId: stages[0]!.id,
      agentProfileId: profile.id,
      prompt: "work",
      status: "succeeded",
      sandboxId: spriteBox!.id,
      checkpointId: "snap-sprite",
    })
    .returning();

  const sprite = await app.request(`/api/runs/${spriteRun!.id}/rollback`, { method: "POST" });
  assert.equal(sprite.status, 501);
  const spriteBody = (await sprite.json()) as { error: string };
  assert.match(spriteBody.error, /no sprite driver configured on this server/);
  assert.doesNotMatch(spriteBody.error, /do not support rollback/);
});

test("tools treats a non-uuid projectId as no project and does not error", async () => {
  const plain = await app.request("/api/profiles/tools");
  assert.equal(plain.status, 200);
  const plainBody = await plain.json();

  const bad = await app.request("/api/profiles/tools?projectId=nope");
  assert.equal(bad.status, 200, "a non-uuid must not become an internal error");
  assert.deepEqual(await bad.json(), plainBody);

  const unknown = await app.request("/api/profiles/tools?projectId=22222222-2222-4222-8222-222222222222");
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), plainBody, "an unknown project uses the default driver");
});

test("deleting a worked card takes its runs, transcript and sandbox, and leaves the branch", { timeout: 90_000 }, async () => {
  const { project, stages: pipelineStages } = await setupProject("Deletable worked card");
  const feature = await createFeature(project.id, "Ran before it went");
  const profile = await fakeProfile("worked-then-deleted");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await patchStage(pipelineStages[0]!.id, { defaultAgentProfileId: profile.id });
  const started = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(started.id, 90_000), "succeeded");

  const { branchName } = await json<{ branchName: string }>(await app.request(`/api/features/${feature.id}`));
  const [sandboxRow] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, feature.id));
  assert.ok(sandboxRow, "the run left a sandbox row, which is the thing the delete has to clean up");

  // Watches the driver.destroy call instead of trusting the status code.
  const destroyed: SandboxHandle[] = [];
  const realDestroy = ctx.drivers.default.destroy.bind(ctx.drivers.default);
  ctx.drivers.default.destroy = async (handle: SandboxHandle) => {
    destroyed.push(handle);
    await realDestroy(handle);
  };
  try {
    const res = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
    assert.equal(res.status, 200);
  } finally {
    ctx.drivers.default.destroy = realDestroy;
  }

  assert.deepEqual(
    destroyed.map((h) => h.externalId),
    [sandboxRow!.externalId],
    "the machine is destroyed, not merely forgotten about",
  );
  assert.equal((await ctx.db.select().from(features).where(eq(features.id, feature.id))).length, 0);
  assert.equal((await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, feature.id))).length, 0);
  assert.equal(
    (await ctx.db.select().from(runEvents).where(eq(runEvents.runId, started.id))).length,
    0,
    "the transcript went with the run",
  );
  assert.equal((await ctx.db.select().from(featureEvents).where(eq(featureEvents.featureId, feature.id))).length, 0);
  assert.equal((await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, sandboxRow!.id))).length, 0);
  // A sandbox row without its card could never be found and would keep
  // billing.
  const orphans = await ctx.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.projectId, project.id), isNull(sandboxes.featureId)));
  assert.equal(orphans.length, 0, "no sandbox row is left pointing at nothing");

  const branches = await run("git", ["-C", repoDir, "branch", "--list", branchName]);
  assert.ok(branches.stdout.trim(), `the branch ${branchName} survives the card`);
});

/** Refused: a delete must not silently kill a running agent. */
test("a card an agent is working cannot be deleted", async () => {
  const { project, stages: pipelineStages } = await setupProject("Busy card");
  const feature = await createFeature(project.id, "Being worked right now");
  const profile = await fakeProfile("still-going");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  // A run row, not a live agent: the refusal reads the row's status.
  const [working] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: feature.id,
      stageId: pipelineStages[0]!.id,
      agentProfileId: profile.id,
      prompt: "",
      status: "running",
    })
    .returning();

  const refused = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
  assert.equal(refused.status, 409);
  // Its own sentence, not CARD_BUSY.
  assert.equal(((await refused.json()) as { error: string }).error, CARD_BUSY_DELETE);
  assert.equal((await app.request(`/api/features/${feature.id}`)).status, 200, "the card is where it was");
  assert.equal((await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, working!.id))).length, 1);

  // Queued counts as working, so run.execute never names a deleted run.
  await ctx.db.update(agentRuns).set({ status: "queued" }).where(eq(agentRuns.id, working!.id));
  assert.equal((await app.request(`/api/features/${feature.id}`, { method: "DELETE" })).status, 409);

  await ctx.db.update(agentRuns).set({ status: "cancelled" }).where(eq(agentRuns.id, working!.id));
  assert.equal((await app.request(`/api/features/${feature.id}`, { method: "DELETE" })).status, 200);
});

/** A deleted card with a running machine would bill with nothing to find it. */
test("a sandbox that will not die keeps its card", async () => {
  const { project } = await setupProject("Stubborn sandbox");
  const feature = await createFeature(project.id, "Has a machine that argues");
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "docker",
    externalId: "sandbox-that-will-not-die",
    status: "hibernated",
    workdir: "/workspace",
  });

  const realDestroy = ctx.drivers.default.destroy.bind(ctx.drivers.default);
  ctx.drivers.default.destroy = async () => {
    throw new Error("the machine did not answer");
  };
  let body: { error: string };
  try {
    const res = await app.request(`/api/features/${feature.id}`, { method: "DELETE" });
    assert.equal(res.status, 502);
    body = (await res.json()) as { error: string };
  } finally {
    ctx.drivers.default.destroy = realDestroy;
  }
  assert.match(body.error, /the machine did not answer/, "the reason reaches the person, not just the log");
  assert.match(body.error, /The card was not deleted/);

  assert.equal((await app.request(`/api/features/${feature.id}`)).status, 200, "nothing observable changed");
  const rows = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, feature.id));
  assert.equal(rows.length, 1, "and the row still points at the machine, so a retry can find it");
});

/** A start blocked on the delete's row lock wakes to a card that is gone. */
test("starting a run on a card that was deleted answers gone, not a foreign key error", async () => {
  const { project, stages: pipelineStages } = await setupProject("Gone card");
  const feature = await createFeature(project.id, "Deleted mid start");
  const profile = await fakeProfile("too-late");
  assert.equal((await app.request(`/api/features/${feature.id}`, { method: "DELETE" })).status, 200);

  const outcome = await startRunIfIdle(ctx.db, {
    featureId: feature.id,
    stageId: pipelineStages[0]!.id,
    agentProfileId: profile.id,
    prompt: "",
    executor: "server",
  });
  assert.equal(outcome, "gone");

  const created = await app.request("/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
  });
  assert.equal(created.status, 404);
  const message = await app.request(`/api/features/${feature.id}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "anybody there" }),
  });
  assert.equal(message.status, 404);
});

/** Uses `runsInContainer`, as the route does, so this holds inside Docker too. */
test("the settings route says whether a machine login can be shared", { timeout: 60_000 }, async () => {
  const settings = await json<{ canShareMachineLogin: boolean }>(await app.request("/api/settings"));
  assert.equal(typeof settings.canShareMachineLogin, "boolean", "the console gets an answer, not undefined");
  const shareable = !(await runsInContainer());
  assert.equal(
    settings.canShareMachineLogin,
    shareable,
    shareable
      ? "a server running on the host can offer its own login"
      : "a containerised server has no login to share",
  );
});

test("the commit identity can be set from the settings route", { timeout: 60_000 }, async () => {
  const before = await json<{ gitIdentity: { name: string } | null }>(await app.request("/api/settings"));
  void before;

  const saved = await app.request("/api/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ gitAuthorName: "Ada Lovelace", gitAuthorEmail: "ada@example.com" }),
  });
  assert.equal(saved.status, 200);

  const after = await json<{ gitAuthorName: string; gitAuthorEmail: string; gitIdentity: { name: string; email: string } | null }>(
    await app.request("/api/settings"),
  );
  assert.equal(after.gitAuthorName, "Ada Lovelace");
  assert.equal(after.gitAuthorEmail, "ada@example.com");

  const identity = await gitIdentityEnv(ctx);
  assert.equal(identity.GIT_AUTHOR_NAME, "Ada Lovelace");
  assert.equal(identity.GIT_AUTHOR_EMAIL, "ada@example.com");
  assert.equal(identity.GIT_COMMITTER_NAME, "Ada Lovelace", "the committer is set too, not just the author");

  // The setting alone decides. The environment must not outrank it.
  process.env.GIT_AUTHOR_NAME = "CI Runner";
  process.env.GIT_AUTHOR_EMAIL = "ci@example.com";
  try {
    const ignored = await gitIdentityEnv(ctx);
    assert.equal(ignored.GIT_AUTHOR_NAME, "Ada Lovelace", "the environment does not override the setting");
    assert.equal(ignored.GIT_AUTHOR_EMAIL, "ada@example.com");
  } finally {
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_AUTHOR_EMAIL;
  }

  await app.request("/api/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ gitAuthorName: "", gitAuthorEmail: "" }),
  });
  const cleared = await json<{ gitAuthorName: string }>(await app.request("/api/settings"));
  assert.equal(cleared.gitAuthorName, "");
});

/** Reordering carries the whole sequence: positions stay unique and contiguous. */
test("stages can be reordered, and a partial order is refused", { timeout: 60_000 }, async () => {
  const { project, stages: original } = await setupProject("Reordering");
  const pipeline = await json<{ id: string }>(await app.request(`/api/projects/${project.id}/pipeline`));

  const moved = [original.at(-1)!.id, ...original.slice(0, -1).map((s) => s.id)];
  const ok = await app.request("/api/stages/reorder", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pipelineId: pipeline.id, stageIds: moved }),
  });
  assert.equal(ok.status, 200);

  const after = await json<{ stages: { id: string; position: number }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.deepEqual(after.stages.map((s) => s.id), moved, "the pipeline reads back in the new order");
  assert.deepEqual(after.stages.map((s) => s.position), moved.map((_, i) => i), "positions stay contiguous");

  const partial = await app.request("/api/stages/reorder", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pipelineId: pipeline.id, stageIds: moved.slice(0, -1) }),
  });
  assert.equal(partial.status, 400);
  const repeated = await app.request("/api/stages/reorder", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pipelineId: pipeline.id, stageIds: [...moved.slice(0, -1), moved[0]!] }),
  });
  assert.equal(repeated.status, 400, "the same stage twice is not an order");

  const unchanged = await json<{ stages: { id: string }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.deepEqual(unchanged.stages.map((s) => s.id), moved);
});

/** Export and import carry a pipeline to another project. */
test("a pipeline exports to YAML and imports into another project", { timeout: 90_000 }, async () => {
  const source = await setupProject("Exporter");
  const agent = await fakeProfile("Pipeline Reviewer");
  await patchStage(source.stages.find((s) => s.slug === "code-review")!.id, {
    defaultAgentProfileId: agent.id,
    gateType: "auto",
    gateCriteria: [{ type: "checks_pass" }],
    createPr: false,
  });
  const [repo] = await json<{ id: string }[]>(
    await app.request(`/api/projects/${source.project.id}/repositories`),
  );
  await app.request(`/api/projects/${source.project.id}/repositories/${repo!.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupCommand: "npm ci", testCommand: "npm test" }),
  });
  const exported = await app.request(`/api/projects/${source.project.id}/pipeline/export`);
  assert.equal(exported.status, 200);
  const yaml = await exported.text();
  assert.match(yaml, /slug: code-review/);
  assert.match(yaml, /agent: Pipeline Reviewer/);
  assert.match(yaml, /setup: npm ci/);

  const target = await setupProject("Importer");
  const applied = await app.request(`/api/projects/${target.project.id}/pipeline/import`, {
    method: "POST",
    headers: { "content-type": "application/yaml" },
    body: yaml,
  });
  assert.equal(applied.status, 200);
  const result = (await applied.json()) as { stages: number; agents: number; skippedRepositories: string[] };
  assert.equal(result.stages, source.stages.length);
  assert.equal(result.agents, 1);
  assert.deepEqual(result.skippedRepositories, []);

  const pipeline = await json<{ stages: { slug: string; gateType: string; createPr: boolean; defaultAgentProfileId: string | null }[] }>(
    await app.request(`/api/projects/${target.project.id}/pipeline`),
  );
  const review = pipeline.stages.find((s) => s.slug === "code-review");
  assert.equal(review?.gateType, "auto");
  assert.equal(review?.createPr, false, "a stage turned off stays off through export and import");
  assert.ok(review?.defaultAgentProfileId, "the agent named in the file is assigned here too");

  const targetRepos = await json<{ setupCommand: string | null; testCommand: string | null }[]>(
    await app.request(`/api/projects/${target.project.id}/repositories`),
  );
  assert.equal(targetRepos[0]?.setupCommand, "npm ci");
  assert.equal(targetRepos[0]?.testCommand, "npm test");
});

/** The column default is on, but an omitted createPr must change nothing. */
test("re-importing a file without createPr keeps each stage's choice", { timeout: 90_000 }, async () => {
  const { project, stages: seeded } = await setupProject("Keeps PR choice");
  const plan = seeded.find((s) => s.slug === "engineering-requirements")!;
  await patchStage(plan.id, { createPr: false });

  const file = [
    "version: 1",
    "pipeline:",
    "  stages:",
    ...seeded.map((s) => `    - name: ${s.name}\n      slug: ${s.slug}`),
    "    - name: Release notes",
    "      slug: release-notes",
  ].join("\n");
  const applied = await app.request(`/api/projects/${project.id}/pipeline/import`, {
    method: "POST",
    headers: { "content-type": "application/yaml" },
    body: file,
  });
  assert.equal(applied.status, 200);

  const after = await json<{ stages: { slug: string; createPr: boolean }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  const flags = Object.fromEntries(after.stages.map((s) => [s.slug, s.createPr]));
  assert.equal(flags["engineering-requirements"], false, "the stage turned off stays off");
  assert.equal(flags["implementation"], true, "a matched stage that was on stays on");
  assert.equal(flags["release-notes"], true, "a stage new to the project gets the default");
});

test("an import that would delete an occupied stage is refused", { timeout: 90_000 }, async () => {
  const { project, stages: seeded } = await setupProject("Occupied");
  const feature = await createFeature(project.id, "Sitting in a stage");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const refused = await app.request(`/api/projects/${project.id}/pipeline/import`, {
    method: "POST",
    headers: { "content-type": "application/yaml" },
    body: "version: 1\npipeline:\n  stages:\n    - name: Only\n      slug: only-stage\n",
  });
  assert.equal(refused.status, 409);
  const body = (await refused.json()) as { error: string };
  assert.match(body.error, new RegExp(seeded[0]!.name));
  assert.match(body.error, /1 card is sitting in it/);

  const after = await json<{ stages: { id: string }[] }>(await app.request(`/api/projects/${project.id}/pipeline`));
  assert.equal(after.stages.length, seeded.length);
});

test("agents export to YAML and import updates by name", { timeout: 90_000 }, async () => {
  const created = await json<{ id: string }>(
    await app.request("/api/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Yaml Reviewer",
        cli: "fake",
        model: "fake-1",
        skill: "Review like a hawk.",
      }),
    }),
  );

  const exported = await app.request("/api/profiles/export");
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") ?? "", /yaml/);
  const yaml = await exported.text();
  assert.match(yaml, /name: Yaml Reviewer/);
  assert.match(yaml, /Review like a hawk/);

  const applied = await app.request("/api/profiles/import", {
    method: "POST",
    headers: { "content-type": "application/yaml" },
    body: `version: 1
agents:
  - name: Yaml Reviewer
    tool: fake
    model: fake-1
    skill: |
      Review twice.
  - name: Yaml Newcomer
    tool: fake
    model: fake-1
    skill: Fresh pairing.
`,
  });
  assert.equal(applied.status, 200);
  const result = (await applied.json()) as { agents: number };
  assert.equal(result.agents, 2);

  const listed = await json<{ id: string; name: string; skill: string | null }[]>(await app.request("/api/profiles"));
  const reviewer = listed.filter((p) => p.name === "Yaml Reviewer");
  assert.equal(reviewer.length, 1, "importing twice must edit rather than duplicate");
  assert.equal(reviewer[0]!.id, created.id);
  assert.match(reviewer[0]!.skill ?? "", /Review twice/);
  assert.ok(listed.some((p) => p.name === "Yaml Newcomer"));
});

test("an agents import with an impossible pairing is refused", { timeout: 60_000 }, async () => {
  const refused = await app.request("/api/profiles/import", {
    method: "POST",
    headers: { "content-type": "application/yaml" },
    body: `version: 1
agents:
  - name: Impossible Pair
    tool: claude-code
    model: composer-2.5
`,
  });
  assert.equal(refused.status, 400);
  const listed = await json<{ name: string }[]>(await app.request("/api/profiles"));
  assert.ok(!listed.some((p) => p.name === "Impossible Pair"));
});

test("a new project comes with an agent on every stage", { timeout: 60_000 }, async () => {
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Seeded", localPath: repoDir }),
    }),
  );
  const pipeline = await json<{ stages: { name: string; slug: string; createPr: boolean; defaultAgentProfileId: string | null }[] }>(
    await app.request(`/api/projects/${project.id}/pipeline`),
  );
  assert.equal(pipeline.stages.length, 3);
  for (const stage of pipeline.stages) {
    assert.ok(stage.defaultAgentProfileId, `${stage.name} should arrive with an agent`);
  }

  for (const stage of pipeline.stages) {
    assert.equal(stage.createPr, true, `${stage.slug} should open a pull request by default`);
  }

  const before = await json<{ id: string; name: string }[]>(await app.request("/api/profiles"));
  for (const name of ["Product Manager", "Product Designer", "QA Engineer"]) {
    assert.ok(before.some((profile) => profile.name === name), `${name} should be seeded`);
  }

  const second = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Seeded again", localPath: repoDir }),
    }),
  );
  const after = await json<{ id: string }[]>(await app.request("/api/profiles"));
  assert.equal(after.length, before.length, "the second project reused the agents already there");
  const secondPipeline = await json<{ stages: { defaultAgentProfileId: string | null }[] }>(
    await app.request(`/api/projects/${second.id}/pipeline`),
  );
  assert.ok(secondPipeline.stages[0]?.defaultAgentProfileId);
});

/** A sandbox has no language runtime. The setup command installs it, once. */
test("a repository's setup command runs before the agent, once per sandbox", { timeout: 120_000 }, async () => {
  const checkout = await fixtureRepo("setup-command");
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Toolchain", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  const [repo] = await json<{ id: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  const patched = await app.request(`/api/projects/${project.id}/repositories/${repo!.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupCommand: "printf 'ran\\n' >> setup-log.txt", testCommand: "true" }),
  });
  assert.equal(patched.status, 200);

  const feature = await createFeature(project.id, "Needs a toolchain");
  const profile = await fakeProfile("setup-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const first = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(first.id, 90_000), "succeeded");

  const transcript = await (await app.request(`/api/runs/${first.id}/transcript`)).text();
  assert.match(transcript, /Setting up .*: printf/, "the transcript says what ran");
  assert.match(transcript, /Setup for .* finished/);

  const logPath = path.join(ctx.worktrees.worktreePath(feature.id, repoNameOf(checkout)), "setup-log.txt");
  assert.equal(await readFile(logPath, "utf8"), "ran\n", "the command really ran, in the checkout");

  const second = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(await waitForRun(second.id, 90_000), "succeeded");
  assert.equal(await readFile(logPath, "utf8"), "ran\n", "the setup command did not run twice");
  const secondTranscript = await (await app.request(`/api/runs/${second.id}/transcript`)).text();
  assert.doesNotMatch(secondTranscript, /Setting up/);
});

test("a setup command that fails reaches the agent instead of preventing startup", { timeout: 120_000 }, async () => {
  const adapter = getAdapter("fake");
  const build = adapter.buildCommand.bind(adapter);
  const prompts: string[] = [];
  const spy = mock.method(adapter, "buildCommand", (input) => { prompts.push(input.prompt); return build(input); });
  try {
  const checkout = await fixtureRepo("setup-fails");
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Broken toolchain", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  const [repo] = await json<{ id: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  await app.request(`/api/projects/${project.id}/repositories/${repo!.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupCommand: "echo 'no such package' >&2; exit 7" }),
  });

  const feature = await createFeature(project.id, "Cannot build");
  const profile = await fakeProfile("setup-fail-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const started = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );

  assert.equal(await waitForRun(started.id, 90_000), "succeeded");
  const detail = await json<{ error: string | null }>(await app.request(`/api/runs/${started.id}`));
  assert.equal(detail.error, null);
  const transcript = await (await app.request(`/api/runs/${started.id}/transcript`)).text();
  assert.match(transcript, /no such package/, "the command's own output says why");
  assert.match(transcript, /Starting the agent with the error details/);
  assert.match(transcript, /Working on it/);
  assert.ok(prompts.some((prompt) => prompt.includes("no such package") && prompt.includes("Diagnose and repair")), "the agent receives setup diagnostics, not just the UI");
  } finally { spy.mock.restore(); }
});

test("a build-only setup command is deferred to agent checks", { timeout: 120_000 }, async () => {
  const checkout = await fixtureRepo("setup-build-only");
  const project = await json<{ id: string }>(await app.request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Deferred build", localPath: checkout }),
  }));
  await unassignStages(project.id);
  const [repo] = await json<{ id: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  await app.request(`/api/projects/${project.id}/repositories/${repo!.id}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupCommand: "turbo run build", testCommand: "pnpm test" }),
  });
  const adapter = getAdapter("fake"), build = adapter.buildCommand.bind(adapter);
  const prompts: string[] = [];
  const spy = mock.method(adapter, "buildCommand", (input) => { prompts.push(input.prompt); return build(input); });
  try {
    const feature = await createFeature(project.id, "Build after editing");
    const profile = await fakeProfile("deferred-build-fake");
    await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
    const started = await json<{ id: string }>(await app.request("/api/runs", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }));
    assert.equal(await waitForRun(started.id, 90_000), "succeeded");
    const transcript = await (await app.request(`/api/runs/${started.id}/transcript`)).text();
    assert.doesNotMatch(transcript, /Setting up .*: turbo/);
    assert.doesNotMatch(transcript, /The build or test command for/);
    assert.ok(prompts.some((prompt) => prompt.includes("turbo run build && pnpm test") && prompt.includes("Build and test after making your changes")));
    const followUp = await json<{ id: string }>(await app.request("/api/runs", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "Check again" }),
    }));
    assert.equal(await waitForRun(followUp.id, 90_000), "succeeded");
    const followUpTranscript = await (await app.request(`/api/runs/${followUp.id}/transcript`)).text();
    assert.doesNotMatch(followUpTranscript, /The build or test command for/);
    assert.match(prompts.at(-1)!, /turbo run build && pnpm test/);
    assert.match(prompts.at(-1)!, /Build and test after making your changes/);
  } finally { spy.mock.restore(); }
});

/** Write-ups stay on the local branch for the next stage to read. */
test("stage write-ups stay on the branch but out of the pull request", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-notes-remote-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("stage-notes");
  await run("git", ["-C", work, "push", bare, "main"]);

  const branch = "feature/with-notes";
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await mkdir(path.join(work, "docs/bento"), { recursive: true });
  await writeFile(path.join(work, "docs/bento/design.md"), "what the design stage decided\n");
  await writeFile(path.join(work, "src.js"), "the actual change\n");
  await run("git", ["-C", work, "add", "-A"]);
  await run("git", [
    "-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "work and notes",
  ]);

  const publisher = {
    async pushToken() {
      return "unused";
    },
    async ensurePullRequest(input: { owner: string; repo: string }) {
      return { prNumber: 7, url: `https://github.com/${input.owner}/${input.repo}/pull/7` };
    },
  };
  const { project } = await setupProject("Stage notes");
  const feature = await createFeature(project.id, "Notes stay home");
  const repositories = [
    { id: null, name: "notes", repoUrl: "https://github.com/acme/notes", defaultBranch: "main", worktreePath: work },
  ];

  const { failures } = await publishFeatureBranches(
    ctx.db,
    publisher,
    { featureId: feature.id, featureTitle: "Notes stay home", branch, repositories },
    { remoteUrl: () => bare },
  );
  assert.deepEqual(failures, []);

  const files = await run("git", ["-C", bare, "ls-tree", "-r", "--name-only", branch]);
  assert.match(files.stdout, /src\.js/, "the change itself is pushed");
  assert.doesNotMatch(files.stdout, /docs\/bento/, "the stage write-up is not in the pull request");
  const history = await run("git", ["-C", bare, "log", "--name-only", "--format=", branch]);
  assert.match(history.stdout, /docs\/bento\/design\.md/, "the write-up is still in the history");

  const local = await run("git", ["-C", work, "ls-tree", "-r", "--name-only", branch]);
  assert.match(local.stdout, /docs\/bento\/design\.md/, "the worktree keeps the write-up");

  await publishFeatureBranches(
    ctx.db,
    publisher,
    { featureId: feature.id, featureTitle: "Notes stay home", branch, repositories },
    { remoteUrl: () => bare, includeStageNotes: true },
  );
  const withNotes = await run("git", ["-C", bare, "ls-tree", "-r", "--name-only", branch]);
  assert.match(withNotes.stdout, /docs\/bento\/design\.md/, "the setting puts them back");
});

function repoNameOf(checkout: string): string {
  return checkout.replace(/\/+$/, "").split("/").pop()!;
}

test("a repository added by path keeps the GitHub remote its checkout has", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("has-origin");
  // The ssh form, to prove both spellings become one canonical URL.
  await run("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/has-origin.git"]);

  const project = await json<{ id: string; repoUrl: string | null }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Linked by path", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  assert.equal(project.repoUrl, "https://github.com/acme/has-origin");
  const rows = await json<{ repoUrl: string | null }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(rows[0]?.repoUrl, "https://github.com/acme/has-origin");
});

/** A blank base branch asks the checkout. A named one is checked against it. */
test("a repository's base branch comes from its checkout unless one is named", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("master-trunk");
  await run("git", ["-C", checkout, "branch", "-m", "main", "master"]);
  await run("git", ["-C", checkout, "branch", "release"]);

  const project = await json<{ id: string; defaultBranch: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Master trunk", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  assert.equal(project.defaultBranch, "master", "detected, not assumed");
  const [repo] = await json<{ id: string; defaultBranch: string }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(repo?.defaultBranch, "master");

  const patch = (body: unknown) =>
    app.request(`/api/projects/${project.id}/repositories/${repo!.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const missing = await patch({ defaultBranch: "develop" });
  assert.equal(missing.status, 400);
  assert.match(((await missing.json()) as { error: string }).error, /no branch named develop/);

  const renamed = await patch({ defaultBranch: "release" });
  assert.equal(renamed.status, 200);
  assert.equal((await json<{ defaultBranch: string }>(renamed)).defaultBranch, "release");
  const mirrored = await json<{ defaultBranch: string }>(await app.request(`/api/projects/${project.id}`));
  assert.equal(mirrored.defaultBranch, "release", "the project follows its first repository");

  const cleared = await patch({ defaultBranch: "" });
  assert.equal((await json<{ defaultBranch: string }>(cleared)).defaultBranch, "master", "blank asks the checkout again");

  const refused = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Wrong trunk", repositories: [{ localPath: checkout, defaultBranch: "main" }] }),
  });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /no branch named main/);

  const injected = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Odd trunk", repositories: [{ localPath: checkout, defaultBranch: "--upload-pack=x" }] }),
  });
  assert.equal(injected.status, 400, "a name git would read as an option never reaches it");
});

test("a new agent branches off origin's latest default branch in every repository", { timeout: 90_000 }, async () => {
  const behindOrigin = async (name: string, trunk: string) => {
    const upstream = await fixtureRepo(`${name}-upstream`);
    await run("git", ["-C", upstream, "branch", "-m", "main", trunk]);
    const checkout = await fixtureRepo(name);
    // No origin/HEAD, and a local main that is not the default branch.
    await run("git", ["-C", checkout, "remote", "add", "origin", upstream]);
    await run("git", ["-C", upstream, "-c", "user.name=T", "-c", "user.email=t@t.t", "commit", "--allow-empty", "-m", "newer"]);
    const { stdout } = await run("git", ["-C", upstream, "rev-parse", trunk]);
    return { checkout, tip: stdout.trim() };
  };
  const web = await behindOrigin("latest-web", "master");
  const api = await behindOrigin("latest-api", "trunk");
  const project = await json<{ id: string }>(await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Latest", repositories: [{ localPath: web.checkout }, { localPath: api.checkout }] }),
  }));
  const rows = await json<{ defaultBranch: string }[]>(await app.request(`/api/projects/${project.id}/repositories`));
  assert.deepEqual(rows.map((r) => r.defaultBranch), ["master", "trunk"]);

  const { featureId, run: started } = await json<{ featureId: string; run: { id: string } }>(
    await app.request(`/api/projects/${project.id}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cli: "fake", model: "fake-session-1", prompt: "Start from the latest" }),
    }),
  );
  assert.equal(await waitForRun(started.id), "succeeded");
  const [card] = await ctx.db.select().from(features).where(eq(features.id, featureId));
  for (const repo of [web, api]) {
    await run("git", ["-C", repo.checkout, "merge-base", "--is-ancestor", repo.tip, card!.branchName!]);
  }
});

test("two folders of one git repository are refused as two repositories", { timeout: 60_000 }, async () => {
  const mono = await fixtureRepo("mono");
  const [web, api] = [path.join(mono, "web"), path.join(mono, "api")];
  await mkdir(web);
  await mkdir(api);
  const create = (body: unknown) =>
    app.request("/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const both = await create({ name: "Mono", repositories: [{ localPath: web }, { localPath: api }] });
  assert.equal(both.status, 400);
  assert.match(((await both.json()) as { error: string }).error, /same git repository/);

  const project = await json<{ id: string }>(await create({ name: "Mono", localPath: web }));
  await unassignStages(project.id);
  const added = await app.request(`/api/projects/${project.id}/repositories`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ localPath: api }),
  });
  assert.equal(added.status, 409);
});

test("a repository stored without a remote is linked the next time it publishes", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("backfill");
  const project = await json<{ id: string; repoUrl: string | null }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Linked later", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  assert.equal(project.repoUrl, null);

  await run("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/acme/backfill.git"]);
  const stored = await ctx.db.select().from(repositories).where(eq(repositories.projectId, project.id));
  const linked = await linkGitHubRemotes(ctx.db, stored);
  assert.equal(linked[0]?.repoUrl, "https://github.com/acme/backfill");

  const reread = await ctx.db.select().from(repositories).where(eq(repositories.projectId, project.id));
  assert.equal(reread[0]?.repoUrl, "https://github.com/acme/backfill");
});

test("listing repositories links a GitHub remote added after the project", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("listed-later");
  const project = await json<{ id: string; repoUrl: string | null }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Listed later", localPath: checkout }),
    }),
  );
  await unassignStages(project.id);
  assert.equal(project.repoUrl, null);

  await run("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/listed-later.git"]);
  const rows = await json<{ repoUrl: string | null }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(rows[0]?.repoUrl, "https://github.com/acme/listed-later");

  const again = await json<{ repoUrl: string | null }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(again[0]?.repoUrl, "https://github.com/acme/listed-later");
});

test("the server pushes each repository the agent committed in", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-remote-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("publishing");
  await run("git", ["-C", work, "push", bare, "main"]);

  const branch = "feature/publish-me";
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await writeFile(path.join(work, "done.md"), "the agent's work\n");
  await run("git", ["-C", work, "add", "-A"]);
  await run("git", [
    "-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "agent work",
  ]);

  // An untouched repository must not get an empty pull request.
  const untouched = await fixtureRepo("untouched");

  // The agent-controlled origin is hostile. Publishing must never consult it.
  await run("git", ["-C", work, "remote", "add", "origin", "https://attacker.invalid/steal-token.git"]);
  await run("git", ["-C", untouched, "remote", "add", "origin", "https://attacker.invalid/steal-token.git"]);

  const asked: string[] = [];
  const publisher = {
    async pushToken() {
      return "not used by a path remote";
    },
    async ensurePullRequest(input: { owner: string; repo: string; head: string; base: string }) {
      asked.push(`${input.repo}:${input.head}->${input.base}`);
      return { prNumber: 42, url: `https://github.com/${input.owner}/${input.repo}/pull/42` };
    },
  };

  const { project } = await setupProject("Publishing");
  const feature = await createFeature(project.id, "Publish me");
  const repositories = [
    { id: null, name: "worked-in", repoUrl: "https://github.com/acme/worked-in", defaultBranch: "main", worktreePath: work },
    { id: null, name: "untouched", repoUrl: "https://github.com/acme/untouched", defaultBranch: "main", worktreePath: untouched },
  ];
  const { published, failures } = await publishFeatureBranches(ctx.db, publisher, {
    featureId: feature.id,
    featureTitle: "Publish me",
    branch,
    repositories,
  }, { remoteUrl: () => bare });

  assert.deepEqual(failures, [], "the push should succeed against a real remote");
  assert.deepEqual(published.map((p) => p.name), ["worked-in"]);
  assert.deepEqual(asked, ["worked-in:feature/publish-me->main"]);

  const remoteBranches = await run("git", ["-C", bare, "branch", "--list", branch]);
  assert.match(remoteBranches.stdout, /feature\/publish-me/, "the feature branch reached the remote");
  const remoteFile = await run("git", ["-C", bare, "show", `${branch}:done.md`]);
  assert.match(remoteFile.stdout, /the agent's work/);

  const rows = await ctx.db.select().from(featurePullRequests).where(eq(featurePullRequests.featureId, feature.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.number, 42);
  await publishFeatureBranches(ctx.db, publisher, {
    featureId: feature.id,
    featureTitle: "Publish me",
    branch,
    repositories,
  }, { remoteUrl: () => bare });
  const afterSecond = await ctx.db
    .select()
    .from(featurePullRequests)
    .where(eq(featurePullRequests.featureId, feature.id));
  assert.equal(afterSecond.length, 1, "a second stage reuses the pull request rather than opening another");

  const [mirrored] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(mirrored?.prNumber, 42);
});

test("a card's first push is its lease even when GitHub refused the pull request", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-remote-refused-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("publishing-refused");
  await run("git", ["-C", work, "push", bare, "main"]);
  const branch = "feature/refused";
  const commit = async (file: string) => {
    await writeFile(path.join(work, file), `${file}\n`);
    await run("git", ["-C", work, "add", "-A"]);
    await run("git", ["-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", file]);
  };
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await commit("first.md");

  const { project } = await setupProject("Refused");
  const feature = await createFeature(project.id, "Refused");
  const plan = {
    featureId: feature.id,
    featureTitle: "Refused",
    branch,
    repositories: [{ id: null, name: "app", repoUrl: "https://github.com/acme/app", defaultBranch: "main", worktreePath: work }],
  };
  const refusing = {
    async pushToken() {
      return "not used by a path remote";
    },
    async ensurePullRequest(): Promise<never> {
      throw new Error("Validation Failed: body is too long");
    },
  };
  const first = await publishFeatureBranches(ctx.db, refusing, plan, { remoteUrl: () => bare });
  assert.match(first.failures[0]?.reason ?? "", /body is too long/);
  const pushed = (await run("git", ["-C", bare, "rev-parse", branch])).stdout.trim();
  const [saved] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.deepEqual(saved?.pushedHeads, { [branch]: { "https://github.com/acme/app": pushed } });

  const theirs = await mkdtemp(path.join(tmpdir(), "bento-theirs-"));
  await run("git", ["clone", "-q", "--branch", branch, bare, theirs]);
  await writeFile(path.join(theirs, "review.md"), "review fix\n");
  await run("git", ["-C", theirs, "add", "-A"]);
  await run("git", ["-C", theirs, "-c", "user.email=r@bento.dev", "-c", "user.name=r", "commit", "-qm", "review"]);
  await run("git", ["-C", theirs, "push", "-q", "origin", branch]);
  const theirHead = (await run("git", ["-C", theirs, "rev-parse", "HEAD"])).stdout.trim();
  await commit("second.md");

  const retry = await publishFeatureBranches(ctx.db, refusing, plan, { remoteUrl: () => bare });
  assert.match(retry.failures[0]?.reason ?? "", /moved on GitHub since Bento last pushed it/);
  assert.equal((await run("git", ["-C", bare, "rev-parse", branch])).stdout.trim(), theirHead, "their commit is kept");
});

test("a branch the agent pushed itself is published over, because Bento's commit already holds it", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-remote-agent-push-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("publishing-agent-push");
  await run("git", ["-C", work, "push", bare, "main"]);
  const branch = "feature/agent-push";
  const commit = async (file: string) => {
    await writeFile(path.join(work, file), `${file}\n`);
    await run("git", ["-C", work, "add", "-A"]);
    await run("git", ["-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", file]);
  };
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await commit("first.md");

  const { project } = await setupProject("Agent push");
  const feature = await createFeature(project.id, "Agent push");
  const plan = {
    featureId: feature.id,
    featureTitle: "Agent push",
    branch,
    repositories: [{ id: null, name: "app", repoUrl: "https://github.com/acme/app", defaultBranch: "main", worktreePath: work }],
  };
  const github = {
    async pushToken() {
      return "not used by a path remote";
    },
    async ensurePullRequest() {
      return { prNumber: 15, url: "https://github.com/acme/app/pull/15" };
    },
  };
  const first = await publishFeatureBranches(ctx.db, github, plan, { remoteUrl: () => bare });
  assert.deepEqual(first.failures, []);

  await commit("second.md");
  await run("git", ["-C", work, "push", "-q", bare, branch]);
  await commit("third.md");
  const head = (await run("git", ["-C", work, "rev-parse", "HEAD"])).stdout.trim();

  const second = await publishFeatureBranches(ctx.db, github, plan, { remoteUrl: () => bare });
  assert.deepEqual(second.failures, [], "the agent's own push is not somebody else's commit");
  assert.equal((await run("git", ["-C", bare, "rev-parse", branch])).stdout.trim(), head);
});

test("a publish updates the card's open pull request, and refuses a branch whose pull request merged", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-remote-merged-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("publishing-merged");
  await run("git", ["-C", work, "push", bare, "main"]);
  const branch = "feature/merged";
  const commit = async (file: string) => {
    await writeFile(path.join(work, file), `${file}\n`);
    await run("git", ["-C", work, "add", "-A"]);
    await run("git", ["-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", file]);
  };
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await commit("first.md");

  const { project } = await setupProject("Merged publish");
  const feature = await createFeature(project.id, "Merged publish");
  let merged = false;
  let opened = 0;
  const github = {
    async pushToken() {
      return "not used by a path remote";
    },
    async getPullRequest() {
      return { title: "Merged publish", body: null, state: merged ? "closed" : "open", merged };
    },
    async ensurePullRequest() {
      opened += 1;
      return { prNumber: 15, url: "https://github.com/acme/app/pull/15" };
    },
  };
  const publish = () =>
    publishFeatureBranches(ctx.db, github as never, {
      featureId: feature.id,
      featureTitle: "Merged publish",
      branch,
      repositories: [{ id: null, name: "app", repoUrl: "https://github.com/acme/app", defaultBranch: "main", worktreePath: work }],
    }, { remoteUrl: () => bare });
  const remoteHead = async () => (await run("git", ["-C", bare, "rev-parse", branch])).stdout.trim();
  const localHead = async () => (await run("git", ["-C", work, "rev-parse", "HEAD"])).stdout.trim();

  assert.deepEqual((await publish()).failures, []);
  await commit("second.md");
  const updated = await publish();
  assert.equal(updated.published[0]?.prNumber, 15, "the same pull request is updated");
  assert.equal(await remoteHead(), await localHead());

  // The pull request merges on GitHub, which Bento's row has not heard.
  merged = true;
  const head = await remoteHead();
  await commit("third.md");
  const again = await publish();
  assert.deepEqual(again.published, []);
  assert.match(again.failures[0]?.reason ?? "", /pull request #15 was already merged/);
  assert.equal(await remoteHead(), head, "a merged pull request's branch takes no push");
  assert.equal(opened, 2, "and no second pull request is asked for");
});

test("publish succeeds when the feature branch forked before main moved forward", { timeout: 90_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-remote-behind-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "main"]);
  const work = await fixtureRepo("publishing-behind");
  await run("git", ["-C", work, "push", bare, "main"]);

  const branch = "feature/behind-main";
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await writeFile(path.join(work, "feature.txt"), "feature work\n");
  await run("git", ["-C", work, "add", "-A"]);
  await run("git", [
    "-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "feature work",
  ]);

  await run("git", ["-C", work, "checkout", "-q", "main"]);
  await writeFile(path.join(work, "main-moved.txt"), "main moved\n");
  await run("git", ["-C", work, "add", "-A"]);
  await run("git", [
    "-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "main moved",
  ]);
  await run("git", ["-C", work, "checkout", "-q", branch]);

  const baseSha = await resolvePublishBaseSha(work, "main");
  const { stdout: fork } = await run("git", ["-C", work, "merge-base", "main", branch]);
  assert.equal(baseSha, fork.trim());

  const publisher = {
    async pushToken() {
      return "unused";
    },
    async ensurePullRequest(input: { owner: string; repo: string; head: string; base: string }) {
      return { prNumber: 51, url: `https://github.com/${input.owner}/${input.repo}/pull/51` };
    },
  };
  const { project } = await setupProject("Behind main");
  const feature = await createFeature(project.id, "Behind main");
  const { published, failures } = await publishFeatureBranches(ctx.db, publisher, {
    featureId: feature.id,
    featureTitle: "Behind main",
    branch,
    repositories: [
      { id: null, name: "app", repoUrl: "https://github.com/acme/app", defaultBranch: "main", worktreePath: work },
    ],
  }, { remoteUrl: () => bare });

  assert.deepEqual(failures, []);
  assert.deepEqual(published.map((p) => p.name), ["app"]);
});

test("publishing refuses to push to a protected branch", { timeout: 60_000 }, async () => {
  const work = await fixtureRepo("protected");
  const { project } = await setupProject("Protected");
  const feature = await createFeature(project.id, "Do not merge me");

  let pushed = false;
  for (const branch of ["main", "master", "MAIN"]) {
    const { published, failures } = await publishFeatureBranches(
      ctx.db,
      {
        async pushToken() {
          pushed = true;
          return "t";
        },
        async ensurePullRequest() {
          pushed = true;
          return { prNumber: 1, url: "u" };
        },
      },
      {
        featureId: feature.id,
        featureTitle: "Do not merge me",
        branch,
        repositories: [
          { id: null, name: "repo", repoUrl: "https://github.com/acme/repo", defaultBranch: "main", worktreePath: work },
        ],
      },
    );
    assert.deepEqual(published, []);
    assert.match(failures[0]?.reason ?? "", /protected branch/);
  }
  assert.equal(pushed, false, "it refuses before asking for a credential, let alone using one");
});

/** git says "Remote branch main not found", which must be reported in plain words. */
test("a base branch the remote does not have is reported in words", { timeout: 60_000 }, async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "bento-no-main-remote-"));
  await run("git", ["-C", bare, "init", "--bare", "-b", "trunk"]);
  const work = await fixtureRepo("no-main");
  await run("git", ["-C", work, "push", "-q", bare, "main:trunk"]);

  const branch = "feature/no-base";
  await run("git", ["-C", work, "checkout", "-q", "-b", branch]);
  await writeFile(path.join(work, "done.md"), "the agent's work\n");
  await run("git", ["-C", work, "add", "-A"]);
  await run("git", [
    "-C", work, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "work",
  ]);

  const { project } = await setupProject("No base branch");
  const feature = await createFeature(project.id, "Nowhere to open it");
  const { published, failures } = await publishFeatureBranches(
    ctx.db,
    {
      async pushToken() {
        return "unused by a path remote";
      },
      async ensurePullRequest() {
        return { prNumber: 1, url: "u" };
      },
    },
    {
      featureId: feature.id,
      featureTitle: "Nowhere to open it",
      branch,
      repositories: [
        { id: null, name: "site", repoUrl: "https://github.com/acme/site", defaultBranch: "main", worktreePath: work },
      ],
    },
    { remoteUrl: () => bare },
  );

  assert.deepEqual(published, []);
  const reason = failures[0]?.reason ?? "";
  assert.match(reason, /acme\/site has no branch named main/, "it names the repository and the branch it looked for");
  assert.match(reason, /push a first commit/, "and what to do about it");
  assert.doesNotMatch(
    reason,
    /fatal:|credential\.helper|bento-publish-/,
    "git's own words, the credential helper and the temporary path stay out of it",
  );
});

async function fixtureRepo(label: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `bento-fixture-${label}-`));
  await run("git", ["-C", dir, "init", "-b", "main"]);
  await writeFile(path.join(dir, "README.md"), `${label}\n`);
  await run("git", ["-C", dir, "add", "-A"]);
  await run("git", ["-C", dir, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "init"]);
  return dir;
}

/** Only a shell expands `~`, so the server must store the expanded path. */
test("a repository path is stored expanded, not with the tilde as typed", { timeout: 60_000 }, async () => {
  const checkout = await fixtureRepo("tilde");
  mock.method(os, "homedir", () => path.dirname(checkout));
  try {
    const project = await json<{ id: string; localPath: string }>(
      await app.request("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Tilde", localPath: `~/${path.basename(checkout)}` }),
      }),
    );
    assert.equal(project.localPath, checkout, "the project mirrors the expanded path");

    const [repo] = await json<{ localPath: string }[]>(
      await app.request(`/api/projects/${project.id}/repositories`),
    );
    assert.equal(repo?.localPath, checkout, "the repository stores a path the filesystem can find");

    // A duplicate would create two .git mounts for one Docker sandbox.
    const duplicate = await app.request(`/api/projects/${project.id}/repositories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "again", localPath: `~/${path.basename(checkout)}` }),
    });
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json() as { error: string }).error, /already connected/);
    const saved = await json<{ localPath: string }[]>(
      await app.request(`/api/projects/${project.id}/repositories`),
    );
    assert.equal(saved.length, 1, "a repeated add does not create a second checkout");
  } finally {
    mock.restoreAll();
  }
});

test("concurrent adds cannot connect the same checkout twice", { timeout: 60_000 }, async () => {
  const { project } = await setupProject("Concurrent repository add");
  const checkout = await fixtureRepo("concurrent-add");
  const add = (name: string, localPath: string) =>
    app.request(`/api/projects/${project.id}/repositories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, localPath }),
    });
  const responses = await Promise.all([
    add("extra-one", checkout),
    add("extra-two", `${checkout}/`),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const saved = await json<{ localPath: string }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  assert.equal(
    saved.filter((row) => row.localPath.replace(/\/+$/, "") === checkout).length,
    1,
    "only one row is stored for the checkout",
  );
});

test("project creation refuses the same checkout twice", { timeout: 60_000 }, async () => {
  const response = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Duplicate checkout at creation",
      repositories: [{ localPath: repoDir }, { localPath: `${repoDir}/` }],
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json() as { error: string }).error, /same repository/);
});

/** Inside a container `~` is /root, so a path that resolves to nothing is refused. */
test("a checkout path that resolves to nothing is refused at once", { timeout: 60_000 }, async () => {
  const elsewhere = await mkdtemp(path.join(tmpdir(), "bento-not-home-"));
  mock.method(os, "homedir", () => elsewhere);
  try {
    const res = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Nowhere", localPath: "~/projects/absent" }),
    });
    assert.equal(res.status, 400, "a path pointing at nothing does not become a project");
    const { error } = (await res.json()) as { error: string };
    assert.match(error, /home/, "the refusal names the home the server actually has");
    assert.match(error, /~\/projects\/absent/, "and the path as it was typed");

    // Relative paths are refused: nothing resolves against the server's cwd.
    const relative = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Relative", localPath: "projects/app" }),
    });
    assert.equal(relative.status, 400, "a relative path is refused");

    const hostOnlyPath = path.join(elsewhere, "not-mounted");
    const hostOnly = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Not mounted", localPath: hostOnlyPath }),
    });
    assert.equal(hostOnly.status, 400, "an inaccessible checkout is refused");
    const hostOnlyError = (await hostOnly.json() as { error: string }).error;
    assert.match(hostOnlyError, /BENTO_REPOS/, "the error names the Compose mount setting");
    assert.match(hostOnlyError, /recreate the server container/, "the error says how to apply the mount");
  } finally {
    mock.restoreAll();
  }
});

const repoNames = async (projectId: string) =>
  (await json<{ name: string; position: number }[]>(await app.request(`/api/projects/${projectId}/repositories`))).map(
    (r) => [r.name, r.position] as const,
  );

test("removing a repository renumbers the rest and re-points the project", { timeout: 90_000 }, async () => {
  const [second, third, fourth] = await Promise.all([fixtureRepo("b"), fixtureRepo("c"), fixtureRepo("d")]);
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Renumbering",
        repositories: [
          { name: "one", localPath: repoDir },
          { name: "two", localPath: second },
          { name: "three", localPath: third },
        ],
      }),
    }),
  );
  await unassignStages(project.id);
  const idOf = async (index: number) =>
    (await json<{ id: string }[]>(await app.request(`/api/projects/${project.id}/repositories`)))[index]!.id;

  await app.request(`/api/projects/${project.id}/repositories/${await idOf(1)}`, { method: "DELETE" });
  assert.deepEqual(await repoNames(project.id), [
    ["one", 0],
    ["three", 1],
  ], "positions close up rather than leaving a hole");

  await app.request(`/api/projects/${project.id}/repositories`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "four", localPath: fourth }),
  });
  assert.deepEqual(await repoNames(project.id), [
    ["one", 0],
    ["three", 1],
    ["four", 2],
  ], "the added repository takes a position no other holds");

  await app.request(`/api/projects/${project.id}/repositories/${await idOf(0)}`, { method: "DELETE" });
  const after = await json<{ localPath: string }>(await app.request(`/api/projects/${project.id}`));
  assert.equal(after.localPath, third, "the project points at the repository that is now first");

  const gone = await app.request(`/api/projects/${project.id}/repositories/${await idOf(0)}`, { method: "DELETE" });
  assert.equal(gone.status, 200);
  const twice = await app.request(`/api/projects/${project.id}/repositories/${await idOf(0)}`, { method: "DELETE" });
  assert.equal(twice.status, 409, "the last one is still refused");
});

test("a repository removed from a project leaves the feature workspace", { timeout: 120_000 }, async () => {
  const second = await fixtureRepo("leaving");
  const project = await json<{ id: string }>(
    await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Shrinking",
        repositories: [
          { name: "kept", localPath: repoDir },
          { name: "dropped", localPath: second },
        ],
      }),
    }),
  );
  await unassignStages(project.id);
  const feature = await createFeature(project.id, "Spans two, then one");
  const profile = await fakeProfile("shrinking-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const runOnce = async () => {
    const started = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
      }),
    );
    assert.equal(await waitForRun(started.id), "succeeded");
  };
  const workspace = ctx.worktrees.workspacePath(feature.id);
  const checkedOut = async () =>
    (await readdir(workspace, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

  await runOnce();
  assert.deepEqual(await checkedOut(), ["dropped", "kept"]);

  const repos = await json<{ id: string; name: string }[]>(
    await app.request(`/api/projects/${project.id}/repositories`),
  );
  const dropped = repos.find((r) => r.name === "dropped")!;
  await app.request(`/api/projects/${project.id}/repositories/${dropped.id}`, { method: "DELETE" });

  await runOnce();
  assert.deepEqual(await checkedOut(), ["kept"], "the removed repository is no longer mounted for the agent");
  // The worktree is pruned, or git would refuse the branch elsewhere.
  const listed = await run("git", ["-C", second, "worktree", "list"]);
  assert.doesNotMatch(listed.stdout, new RegExp(feature.id), "git no longer lists a worktree for the feature");
});

/** Runs marked for a runner are never queued to the server's own worker. */
test("a runner executes work the server holds for it", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Runner project");
  await app.request(`/api/projects/${project.id}`, { method: "GET" });

  await ctx.db.execute(
    sql`update projects set executor = 'runner' where id = ${project.id}`,
  );

  const feature = await createFeature(project.id, "Runner feature");
  const profile = await fakeProfile("runner-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const created = await json<{ id: string; status: string; executor: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(created.executor, "runner");

  await new Promise((r) => setTimeout(r, 1500));
  const stillQueued = await json<{ status: string }>(await app.request(`/api/runs/${created.id}`));
  assert.equal(stillQueued.status, "queued", "runner work must wait to be claimed");

  const claimRes = await app.request("/api/runner/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: "test-laptop" }),
  });
  const claim = (await claimRes.json()) as {
    run: { id: string; prompt: string } | null;
    agent?: { cli: string; model: string };
    repositories?: { name: string; localPath: string }[];
    stagePrompt?: string;
  };
  assert.ok(claim.run, "a queued runner job should be claimable");
  assert.equal(claim.run.id, created.id);
  assert.equal(claim.agent?.cli, "fake");
  assert.equal(claim.repositories?.length, 1);
  assert.match(claim.stagePrompt ?? "", /Runner feature/);

  const second = (await (
    await app.request("/api/runner/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runnerId: "other-laptop" }),
    })
  ).json()) as { run: unknown };
  assert.equal(second.run, null, "a claimed run must not be handed out again");

  await app.request(`/api/runner/runs/${created.id}/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: "test-laptop",
      events: [
        { type: "init", sessionId: "runner-session-1" },
        { type: "message", role: "assistant", text: "Working locally." },
      ],
      sandbox: { provider: "docker", createdSandbox: true, provisionMs: 1200 },
    }),
  });
  const running = await json<{ status: string; sandboxProvider: string | null }>(
    await app.request(`/api/runs/${created.id}`),
  );
  assert.equal(running.status, "running", "events move a claimed run into running");
  assert.equal(running.sandboxProvider, "docker", "the provider the runner reported is the run's");

  const transcript = await (await app.request(`/api/runs/${created.id}/transcript`)).text();
  assert.match(transcript, /Working locally\./);

  await app.request(`/api/runner/runs/${created.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: "test-laptop", ok: true, sessionId: "runner-session-1", costUsd: 0.02, exitCode: 0 }),
  });
  const finished = await json<{ status: string; cliSessionId: string }>(
    await app.request(`/api/runs/${created.id}`),
  );
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.cliSessionId, "runner-session-1");

  const approved = await json<{ feature: { currentStageId: string } }>(
    await app.request(`/api/features/${feature.id}/approve`, { method: "POST" }),
  );
  assert.equal(approved.feature.currentStageId, stages[1]!.id);
});

test("a claimed OpenCode run receives its custom provider configuration and key", async () => {
  const { project } = await setupProject("Custom provider runner");
  await ctx.db.execute(sql`update projects set executor = 'runner' where id = ${project.id}`);
  const createProvider = await app.request("/api/custom-providers", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ slug: "runner-models", name: "Runner models", protocol: "openai", baseUrl: "https://models.example.test/v1", models: [{ id: "model-a", name: "Model A" }] }),
  });
  assert.equal(createProvider.status, 201);
  const provider = (await createProvider.json()) as { id: string };
  await app.request(`/api/custom-providers/${provider.id}/key`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "sk-runner-test-key", scope: "org" }),
  });
  const profile = await json<{ id: string }>(await app.request("/api/profiles", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Runner custom OpenCode", cli: "opencode", model: "runner-models/model-a" }),
  }));
  const feature = await createFeature(project.id, "Custom provider work");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const created = await json<{ id: string }>(await app.request("/api/runs", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
  }));
  const claim = await json<{ run: { id: string }; customProvider: { env: Record<string, string>; missingKey: boolean; selection: { slug: string; modelId: string } } }>(
    await app.request("/api/runner/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runnerId: "custom-runner" }) }),
  );
  assert.equal(claim.run.id, created.id);
  assert.equal(claim.customProvider.missingKey, false);
  assert.deepEqual({ slug: claim.customProvider.selection.slug, modelId: claim.customProvider.selection.modelId }, { slug: "runner-models", modelId: "model-a" });
  assert.equal(claim.customProvider.env.BENTO_CUSTOM_PROVIDER_API_KEY, "sk-runner-test-key");
  assert.match(claim.customProvider.env.OPENCODE_CONFIG_CONTENT ?? "", /runner-models/);
  assert.doesNotMatch(claim.customProvider.env.OPENCODE_CONFIG_CONTENT ?? "", /sk-runner-test-key/);
  const config = JSON.parse(claim.customProvider.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { provider?: Record<string, { npm?: string }> };
  assert.equal(config.provider?.["runner-models"]?.npm, "@ai-sdk/openai-compatible");
  await app.request(`/api/runner/runs/${created.id}/complete`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runnerId: "custom-runner", ok: false, error: "test complete" }),
  });
});

/** The server resolves the role, so a runner that ignores roles gets the right prompt. */
test("a judge run claimed by a runner is handed no stage prompt", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Judge on a runner");
  await ctx.db.execute(sql`update projects set executor = 'runner' where id = ${project.id}`);

  const feature = await createFeature(project.id, "Judged feature");
  const profile = await fakeProfile("judge-runner-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const created = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );

  await ctx.db.execute(
    sql`update agent_runs set role = 'judge', prompt = 'Decide whether this stage passed.' where id = ${created.id}`,
  );

  const claim = (await (
    await app.request("/api/runner/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runnerId: "judge-laptop" }),
    })
  ).json()) as {
    run: { id: string; role: string; prompt: string } | null;
    stagePrompt?: string;
    compactedConversation?: string;
  };
  assert.equal(claim.run?.id, created.id);
  assert.equal(claim.run?.role, "judge", "the role still travels for a runner that reads it");
  assert.equal(claim.run?.prompt, "Decide whether this stage passed.");
  assert.equal(claim.stagePrompt, "", "and the stage's instructions do not travel at all");
  assert.equal(claim.compactedConversation, "", "nor does a history a judge would never read");

  await app.request(`/api/runner/runs/${created.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: "judge-laptop", ok: true, exitCode: 0 }),
  });
});

test("a card with a run in flight refuses a second start", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Busy card");
  await ctx.db.execute(sql`update projects set executor = 'runner' where id = ${project.id}`);

  const feature = await createFeature(project.id, "Busy feature");
  const profile = await fakeProfile("busy-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const start = () =>
    app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    });
  const first = await json<{ id: string }>(await start());

  const duplicate = await start();
  assert.equal(duplicate.status, 409, "a second start must be refused while one run is in flight");
  const refusal = (await duplicate.json()) as { error: string };
  assert.match(refusal.error, /already working/);

  const detail = await json<{ runs: unknown[] }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(detail.runs.length, 1, "only one run may exist for the card");

  await app.request(`/api/runs/${first.id}/cancel`, { method: "POST" });
  const retry = await start();
  assert.equal(retry.status, 201, "a cancelled run no longer blocks the card");

  const opened = (await retry.json()) as { id: string };
  await app.request(`/api/runs/${opened.id}/cancel`, { method: "POST" });
});

test("only the machine that claimed a run may report on it", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Report guard");
  await ctx.db.execute(sql`update projects set executor = 'runner' where id = ${project.id}`);

  const feature = await createFeature(project.id, "Guarded feature");
  const profile = await fakeProfile("guard-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const created = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );

  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const unclaimed = await post(`/api/runner/runs/${created.id}/complete`, { runnerId: "attacker", ok: true });
  assert.equal(unclaimed.status, 409);

  await post("/api/runner/claim", { runnerId: "owner-laptop" });

  const wrongEvents = await post(`/api/runner/runs/${created.id}/events`, {
    runnerId: "attacker",
    events: [{ type: "message", role: "assistant", text: "injected" }],
  });
  assert.equal(wrongEvents.status, 409);

  const wrongComplete = await post(`/api/runner/runs/${created.id}/complete`, { runnerId: "attacker", ok: true });
  assert.equal(wrongComplete.status, 409);

  const stillRunning = await json<{ status: string }>(await app.request(`/api/runs/${created.id}`));
  assert.notEqual(stillRunning.status, "succeeded", "an unauthorized report must not finish the run");

  const transcript = await (await app.request(`/api/runs/${created.id}/transcript`)).text();
  assert.doesNotMatch(transcript, /injected/, "an unauthorized report must not reach the transcript");

  const allowed = await post(`/api/runner/runs/${created.id}/complete`, { runnerId: "owner-laptop", ok: true });
  assert.equal(allowed.status, 200);
});

test("server-executed runs cannot be reported by a runner", { timeout: 90_000 }, async () => {
  const { project } = await setupProject("Server executed");
  const feature = await createFeature(project.id, "Server feature");
  const profile = await fakeProfile("server-exec-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  const created = await json<{ id: string; executor: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id }),
    }),
  );
  assert.equal(created.executor, "server");
  await waitForRun(created.id);

  const res = await app.request(`/api/runner/runs/${created.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: "any-machine", ok: false, error: "hijack" }),
  });
  assert.equal(res.status, 409);
});

/** Cancelling is not a failure: it must not trip the gate or advance the card. */
test("a running agent can be cancelled", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Cancellable");
  const feature = await createFeature(project.id, "Stop me");
  const profile = await fakeProfile("slow-fake");
  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });

  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, prompt: "SLOW please wait" }),
    }),
  );

  const deadline = Date.now() + 20_000;
  let status = "queued";
  while (Date.now() < deadline && status !== "running") {
    await new Promise((r) => setTimeout(r, 200));
    status = (await json<{ status: string }>(await app.request(`/api/runs/${run.id}`))).status;
  }
  assert.equal(status, "running", "the agent should be running before we cancel it");

  const cancelled = await app.request(`/api/runs/${run.id}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 200);
  assert.equal((await json<{ status: string }>(cancelled)).status, "cancelled");

  const again = await app.request(`/api/runs/${run.id}/cancel`, { method: "POST" });
  assert.equal(again.status, 409);

  const after = await json<{ currentStageId: string; status: string }>(
    await app.request(`/api/features/${feature.id}`),
  );
  assert.equal(after.currentStageId, stages[0]!.id, "cancelling must not advance the card");
});

/** The approval belongs to the rejected attempt, not the card. */
test("a card can move back a stage, and its stale approval is discarded", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Reworkable");
  const feature = await createFeature(project.id, "Needs rework");
  await patchStage(stages[0]!.id, { gateType: "manual", gateCriteria: [] });
  await patchStage(stages[1]!.id, { gateType: "manual", gateCriteria: [] });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForStage(feature.id, stages[0]!.id);

  await app.request(`/api/features/${feature.id}/approve`, { method: "POST" });
  await waitForStage(feature.id, stages[1]!.id);
  const approved = await json<{ checks: { criterion: { type: string }; status: string }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );
  assert.ok(
    !approved.checks.some((c) => c.status === "passed"),
    "the new stage starts undecided, not carrying the last one's approval",
  );

  assert.equal((await app.request(`/api/features/${feature.id}/back`, { method: "POST" })).status, 200);
  assert.equal((await app.request(`/api/features/${feature.id}/back`, { method: "POST" })).status, 200);
  const inBacklog = await json<{ currentStageId: string | null }>(await app.request(`/api/features/${feature.id}`));
  assert.equal(inBacklog.currentStageId, null, "the first stage goes back to the backlog");

  const tooFar = await app.request(`/api/features/${feature.id}/back`, { method: "POST" });
  assert.equal(tooFar.status, 409, "a card in the backlog cannot go back further");

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await waitForStage(feature.id, stages[0]!.id);
  const afterRework = await json<{ checks: { criterion: { type: string }; status: string }[] }>(
    await app.request(`/api/features/${feature.id}/gate`),
  );
  assert.ok(
    !afterRework.checks.some((c) => c.criterion.type === "manual" && c.status === "passed"),
    "an approval given before rework must not survive the trip back",
  );
});



/** Stage moves and status changes share one ordered log. */
test("a feature's history records moves and status changes", { timeout: 90_000 }, async () => {
  const { project, stages } = await setupProject("Audited");
  const feature = await createFeature(project.id, "Track me");

  // The mode is set explicitly because stages default to manual.
  await patchStage(stages[0]!.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "false", timeoutSec: 30 }],
  });

  await app.request(`/api/features/${feature.id}/advance`, { method: "POST" });
  await app.request(`/api/features/${feature.id}/recheck`, { method: "POST" });
  await app.request(`/api/features/${feature.id}/back`, { method: "POST" });

  const history = await json<
    {
      kind: string;
      fromStageId: string | null;
      toStageId: string | null;
      toStatus: string | null;
      trigger: string;
      actorName: string | null;
      actorEmail: string | null;
      detail: { failedCriteria?: string[] } | null;
    }[]
  >(await app.request(`/api/features/${feature.id}/history`));

  const moves = history.filter((e) => e.kind === "stage_moved");
  assert.equal(moves.length, 2, "entering the first stage and going back are both moves");

  assert.equal(moves[0]!.fromStageId, null);
  assert.equal(moves[0]!.toStageId, stages[0]!.id);
  assert.equal(moves[0]!.trigger, "manual");
  assert.equal(moves[0]!.actorName, "Local User", "a named account is shown as their name");
  assert.equal(moves[0]!.actorEmail, "local@bento.dev");

  // Back to the backlog: no destination stage. The trigger gives the
  // direction.
  assert.equal(moves[1]!.fromStageId, stages[0]!.id);
  assert.equal(moves[1]!.toStageId, null, "returning to the backlog has no destination stage");
  assert.equal(moves[1]!.trigger, "manual_back");

  const held = history.find((e) => e.kind === "status_changed" && e.toStatus === "gated");
  assert.ok(held, "being held at a gate must appear in the history");
  assert.deepEqual(held.detail?.failedCriteria, ["command"], "the history should say which criterion held it");
  assert.equal(held.actorName, null, "a gate is not a person");

  const transitions = await app.request(`/api/features/${feature.id}/transitions`);
  assert.equal(transitions.status, 200);
});

/** Local and self-hosted installs load no cloud module. */
test("no billing surface exists on a local install", async () => {
  const plan = await app.request("/api/billing/plan");
  assert.equal(plan.status, 404);
  const checkout = await app.request("/api/billing/checkout", { method: "POST" });
  assert.equal(checkout.status, 404);
  assert.equal(ctx.entitlements, undefined, "no plan limits outside a cloud deployment");
});


test("a finished card's sandbox is destroyed, and only once it is really gone", async () => {
  const { project } = await setupProject("Reaper");
  const feature = await createFeature(project.id, "Card that ends");

  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "docker",
    externalId: "reaper-box",
    status: "ready",
    workdir: "/workspace",
  });

  const destroyed: string[] = [];
  let stillThere = true;
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver({
    ...previousDrivers.default,
    async destroy(handle: { externalId: string }) {
      destroyed.push(handle.externalId);
    },
    async exists() {
      return stillThere;
    },
  } as SandboxDriver);

  try {
    // A machine the driver says still exists must not be marked destroyed.
    await assert.rejects(() => reapSandbox(ctx, feature.id), /still there/);
    assert.deepEqual(destroyed, ["reaper-box"], "it did try");
    const [afterFailure] = await ctx.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.featureId, feature.id));
    assert.equal(afterFailure?.status, "ready", "a machine that survived is not recorded as gone");

    stillThere = false;
    await reapSandbox(ctx, feature.id);
    const [afterSuccess] = await ctx.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.featureId, feature.id));
    assert.equal(afterSuccess?.status, "destroyed");

    await reapSandbox(ctx, feature.id);
  } finally {
    ctx.drivers = previousDrivers;
  }
});

test("a sandbox with a run still working it is not reaped, and is not forgotten either", async () => {
  const { project, stages } = await setupProject("Reaper busy");
  const feature = await createFeature(project.id, "Card still working");
  const profile = await fakeProfile("reaper-busy-agent");
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, stageId: stages[0]!.id }),
    }),
  );
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "docker",
    externalId: "busy-box",
    status: "busy",
    workdir: "/workspace",
  });

  let destroyCalls = 0;
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver({
    ...previousDrivers.default,
    async destroy() {
      destroyCalls += 1;
    },
  } as SandboxDriver);
  try {
    await ctx.db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, run.id));
    await assert.rejects(() => reapSandbox(ctx, feature.id), /still working/);
    assert.equal(destroyCalls, 0, "the machine is not touched while an agent is on it");
  } finally {
    ctx.drivers = previousDrivers;
    await ctx.db.update(agentRuns).set({ status: "cancelled" }).where(eq(agentRuns.id, run.id));
  }
});


/** A stub stands in for the billing module. */
test("a finished run is announced once, and the card it belongs to is named at the door", async () => {
  const { project, stages } = await setupProject("Metering");
  const feature = await createFeature(project.id, "Card that costs");
  const profile = await fakeProfile("metering-agent");

  const finished: string[] = [];
  const asked: { organizationId: string; featureId?: string }[] = [];
  ctx.entitlements = {
    async canAddMember() {
      return null;
    },
    async canActivateFeature() {
      return null;
    },
    async canStartRun(organizationId, featureId) {
      asked.push({ organizationId, ...(featureId ? { featureId } : {}) });
      return null;
    },
    async onRunFinished(runId) {
      finished.push(runId);
    },
  };
  try {
    const run = await json<{ id: string }>(
      await app.request("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, stageId: stages[0]!.id }),
      }),
    );

    assert.equal(asked.length, 0, "no organization, no plan to check");

    await markCancelled(ctx, run.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(finished, [run.id], "the run that ended is the run announced");

    // The terminal write is a compare-and-set, so a second cancel is silent.
    finished.length = 0;
    await markCancelled(ctx, run.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(finished, [], "an already cancelled run is not announced again");
  } finally {
    delete ctx.entitlements;
  }
});

test("a run records who asked for it", async () => {
  const { project, stages } = await setupProject("Attribution");
  const feature = await createFeature(project.id, "Whose hours");
  const profile = await fakeProfile("attribution-agent");
  const run = await json<{ id: string }>(
    await app.request("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, stageId: stages[0]!.id }),
    }),
  );
  const [row] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, run.id));
  assert.equal(row?.startedBy, ctx.userId, "the person who clicked owns the hours");
});

/** The guard is on the automatic door only. */
test("the evaluator stops handing a card to a stage it has already retried", async () => {
  const { project, stages: pipelineStages } = await setupProject("Looping");
  const feature = await createFeature(project.id, "Card going round");
  const profile = await fakeProfile("looping-agent");
  const stage = pipelineStages[0]!;

  for (let i = 0; i < 3; i++) {
    await ctx.db.insert(agentRuns).values({
      type: "pipeline",
      featureId: feature.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "",
      status: "succeeded",
      startedAt: new Date(),
      endedAt: new Date(),
    });
  }
  await ctx.db
    .update(stages)
    .set({ defaultAgentProfileId: profile.id })
    .where(eq(stages.id, stage.id));

  const before = await runCount(feature.id);
  await moveFeatureTo(ctx, feature.id, stage.id, ctx.userId);
  const after = await runCount(feature.id);
  assert.equal(after, before, "a stage that has been round three times is not started again by itself");

  /** Runs carrying started_by must not count toward the guard. */
  const human = await createFeature(project.id, "Card someone talks to");
  for (let i = 0; i < 3; i++) {
    await ctx.db.insert(agentRuns).values({
      type: "pipeline",
      featureId: human.id,
      stageId: stage.id,
      agentProfileId: profile.id,
      prompt: "a chat message",
      status: "succeeded",
      startedBy: ctx.userId,
      startedAt: new Date(),
      endedAt: new Date(),
    });
  }
  const humanBefore = await runCount(human.id);
  await moveFeatureTo(ctx, human.id, stage.id, ctx.userId);
  const humanAfter = await runCount(human.id);
  assert.equal(humanAfter, humanBefore + 1, "three human runs do not count as a loop");

  const byHand = await app.request(`/api/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ featureId: feature.id, agentProfileId: profile.id, stageId: stage.id }),
  });
  assert.equal(byHand.status, 201, "a person can always start it themselves");
});

test("a move that cannot be recorded does not happen", async () => {
  const { project } = await setupProject("Atomic advance");
  const feature = await createFeature(project.id, "Stay put");

  /** A stranger's actor_user_id fails the history insert, so the move rolls back too. */
  await assert.rejects(() => advanceFeature(ctx, feature.id, "manual", "no-such-user", null));

  const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(row?.currentStageId, null, "the card must still be in the backlog");
  const history = await ctx.db
    .select({ id: featureEvents.id })
    .from(featureEvents)
    .where(eq(featureEvents.featureId, feature.id));
  assert.deepEqual(history, [], "a move that did not happen writes no history");
});

/** Skips advanceFeature, whose queued gate job would race these tests. */
async function placeOnStage(featureId: string, stageId: string) {
  await ctx.db
    .update(features)
    .set({ status: "active", currentStageId: stageId, updatedAt: new Date() })
    .where(eq(features.id, featureId));
}

test("a failed gate holds the card, writes the reason, and records history", async () => {
  const { project, stages } = await setupProject("Failed gate hold");
  const feature = await createFeature(project.id, "Hold me");
  const stage = stages[0]!;
  const profile = await fakeProfile("failed-gate-hold");
  await patchStage(stage.id, { gateType: "auto", gateCriteria: [{ type: "run_succeeded" }] });
  await placeOnStage(feature.id, stage.id);
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: profile.id,
    prompt: "work",
    status: "failed",
    executor: "server",
    error: "the agent failed",
  });

  await evaluateFeatureGate(ctx, feature.id);

  const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(row?.status, "gated");
  assert.equal(row?.currentStageId, stage.id, "the card stays on the stage that failed");

  const checks = await ctx.db
    .select({ status: gateChecks.status, criterion: gateChecks.criterion })
    .from(gateChecks)
    .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
  assert.equal(checks.length, 1);
  assert.equal(checks[0]?.status, "failed");
  assert.equal((checks[0]?.criterion as { type?: string } | null)?.type, "run_succeeded");

  const history = await ctx.db
    .select()
    .from(featureEvents)
    .where(eq(featureEvents.featureId, feature.id));
  const held = history.find((e) => e.kind === "status_changed" && e.toStatus === "gated");
  assert.ok(held, "the hold must appear in the history");
  assert.deepEqual((held.detail as { failedCriteria?: string[] } | null)?.failedCriteria, ["run_succeeded"]);
});

/** The command runs on the row's driver, which may not be configured. */
test("a command gate records a failure when the sandbox driver is not configured", async () => {
  const { project, stages } = await setupProject("Unconfigured command gate");
  const feature = await createFeature(project.id, "Sprite gate");
  const stage = stages[0]!;
  await patchStage(stage.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "true", timeoutSec: 30 }],
  });
  await placeOnStage(feature.id, stage.id);
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "sprite",
    externalId: `gate-sprite-${feature.id}`,
    status: "ready",
    workdir: "/workspace",
  });

  await evaluateFeatureGate(ctx, feature.id);

  const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(row?.status, "gated", "the card is held instead of staying active");
  assert.equal(row?.currentStageId, stage.id, "the command was not run on another machine");
  const checks = await ctx.db
    .select({ status: gateChecks.status, criterion: gateChecks.criterion, detail: gateChecks.detail })
    .from(gateChecks)
    .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, stage.id)));
  assert.equal(checks.length, 1);
  assert.equal(checks[0]?.status, "failed");
  assert.equal((checks[0]?.criterion as { type?: string } | null)?.type, "command");
  assert.match(
    (checks[0]?.detail as { message?: string } | null)?.message ?? "",
    /no sprite driver configured on this server/,
  );
});

test("a late failed gate does not drag a finished card back to gated", async () => {
  const { project, stages } = await setupProject("Late gate vs done");
  const feature = await createFeature(project.id, "Already finished");
  const stage = stages[0]!;
  const profile = await fakeProfile("late-gate-done");
  /** Sleeps in evaluateGate so finishFeature commits between its read and write. */
  await patchStage(stage.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "sleep 2; exit 1", timeoutSec: 30 }],
  });
  await placeOnStage(feature.id, stage.id);
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "docker",
    externalId: "late-gate-done",
    status: "ready",
    workdir: path.dirname(repoDir),
  });
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: profile.id,
    prompt: "work",
    status: "succeeded",
    executor: "server",
  });

  const evaluation = evaluateFeatureGate(ctx, feature.id);
  await new Promise((r) => setTimeout(r, 400));
  await finishFeature(ctx, feature.id, ctx.userId);
  await evaluation;

  const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(row?.status, "done", "a late gate must not drag a finished card back to gated");
  const held = await ctx.db
    .select({ id: featureEvents.id })
    .from(featureEvents)
    .where(and(eq(featureEvents.featureId, feature.id), eq(featureEvents.toStatus, "gated")));
  assert.deepEqual(held, [], "a hold that did not happen writes no history");
});

test("a late failed gate does not hold a card that has already left the stage", async () => {
  const { project, stages } = await setupProject("Late gate vs move");
  const feature = await createFeature(project.id, "Already moved");
  const stage = stages[0]!;
  const next = stages[1]!;
  const profile = await fakeProfile("late-gate-move");
  await patchStage(stage.id, {
    gateType: "auto",
    gateCriteria: [{ type: "command", cmd: "sleep 2; exit 1", timeoutSec: 30 }],
  });
  await placeOnStage(feature.id, stage.id);
  await ctx.db.insert(sandboxes).values({
    projectId: project.id,
    featureId: feature.id,
    provider: "docker",
    externalId: "late-gate-move",
    status: "ready",
    workdir: path.dirname(repoDir),
  });
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: profile.id,
    prompt: "work",
    status: "succeeded",
    executor: "server",
  });

  const evaluation = evaluateFeatureGate(ctx, feature.id);
  await new Promise((r) => setTimeout(r, 400));
  /** Written directly so the destination stage starts no evaluation of its own. */
  await ctx.db
    .update(features)
    .set({ status: "active", currentStageId: next.id, updatedAt: new Date() })
    .where(eq(features.id, feature.id));
  await evaluation;

  const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
  assert.equal(row?.currentStageId, next.id, "the card stays on the stage it was moved to");
  assert.equal(row?.status, "active", "a failure about the previous stage must not gate it");
  const held = await ctx.db
    .select({ id: featureEvents.id })
    .from(featureEvents)
    .where(and(eq(featureEvents.featureId, feature.id), eq(featureEvents.toStatus, "gated")));
  assert.deepEqual(held, [], "a hold that did not happen writes no history");
});

test("a hold that cannot be recorded does not happen", async () => {
  const { project, stages } = await setupProject("Atomic hold");
  const feature = await createFeature(project.id, "Stay active");
  const stage = stages[0]!;
  const profile = await fakeProfile("atomic-hold");
  await patchStage(stage.id, { gateType: "auto", gateCriteria: [{ type: "run_succeeded" }] });
  await placeOnStage(feature.id, stage.id);
  await ctx.db.insert(agentRuns).values({
    type: "pipeline",
    featureId: feature.id,
    stageId: stage.id,
    agentProfileId: profile.id,
    prompt: "work",
    status: "failed",
    executor: "server",
    error: "the agent failed",
  });

  /** The history insert fails, and the checks share its transaction. */
  await ctx.db.execute(sql`
    create or replace function bento_test_reject_feature_events() returns trigger as $$
    begin
      raise exception 'test: history insert rejected';
    end;
    $$ language plpgsql
  `);
  await ctx.db.execute(sql`
    create trigger bento_test_reject_feature_events
    before insert on feature_events
    for each row execute function bento_test_reject_feature_events()
  `);
  try {
    await assert.rejects(() => evaluateFeatureGate(ctx, feature.id));

    const [row] = await ctx.db.select().from(features).where(eq(features.id, feature.id));
    assert.equal(row?.status, "active", "the card must still be active");
    assert.equal(row?.currentStageId, stage.id);
    const checks = await ctx.db
      .select({ id: gateChecks.id })
      .from(gateChecks)
      .where(eq(gateChecks.featureId, feature.id));
    assert.deepEqual(checks, [], "a hold that did not happen writes no checks");
    const history = await ctx.db
      .select({ id: featureEvents.id })
      .from(featureEvents)
      .where(eq(featureEvents.featureId, feature.id));
    assert.deepEqual(history, [], "a hold that did not happen writes no history");
  } finally {
    await ctx.db.execute(sql`drop trigger if exists bento_test_reject_feature_events on feature_events`);
    await ctx.db.execute(sql`drop function if exists bento_test_reject_feature_events()`);
  }
});

async function runCount(featureId: string): Promise<number> {
  const rows = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, featureId));
  return rows.length;
}

async function createPart(projectId: string, title: string, parentId: string) {
  return app.request("/api/features", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId, title, description: "a part", parentId }),
  });
}

type RelatedPayload = {
  parent: { id: string; title: string };
  children: { id: string; title: string; status: string; stageName: string | null; costUsd: number | null }[];
  partOf?: { id: string; title: string } | null;
} | null;

test("a card can be split, and the group reads the same from either end", async () => {
  const { project } = await setupProject("split-group");
  const parent = await createFeature(project.id, "The large one");
  const first = await json<{ id: string; parentId: string | null }>(
    await createPart(project.id, "Part one", parent.id),
  );
  const second = await json<{ id: string }>(await createPart(project.id, "Part two", parent.id));
  assert.equal(first.parentId, parent.id, "the part remembers where it came from");

  const fromParent = await json<RelatedPayload>(await app.request(`/api/features/${parent.id}/related`));
  assert.ok(fromParent);
  assert.equal(fromParent.parent.id, parent.id);
  assert.deepEqual(
    fromParent.children.map((c) => c.id),
    [first.id, second.id],
    "in the order they were created",
  );

  const fromChild = await json<RelatedPayload>(await app.request(`/api/features/${first.id}/related`));
  assert.deepEqual(fromChild, fromParent);

  const alone = await createFeature(project.id, "An ordinary card");
  assert.equal(await json<RelatedPayload>(await app.request(`/api/features/${alone.id}/related`)), null);
});

test("a part that itself split is the parent of its own group", async () => {
  // Depth is allowed, but the view is one level.
  const { project } = await setupProject("split-mid-level");
  const root = await createFeature(project.id, "The large one");
  const mid = await json<{ id: string }>(await createPart(project.id, "A part that grew", root.id));
  const leaf = await json<{ id: string }>(await createPart(project.id, "A part of the part", mid.id));

  const fromMid = await json<RelatedPayload>(await app.request(`/api/features/${mid.id}/related`));
  assert.equal(fromMid?.parent.id, mid.id);
  assert.deepEqual(fromMid?.children.map((c) => c.id), [leaf.id]);
  assert.equal(fromMid?.partOf?.id, root.id, "and the card it came from is still named");

  const fromLeaf = await json<RelatedPayload>(await app.request(`/api/features/${leaf.id}/related`));
  assert.equal(fromLeaf?.parent.id, mid.id);
  assert.deepEqual(fromLeaf?.children.map((c) => c.id), [leaf.id]);
});

test("a finished part is still in the group", async () => {
  // A finished child must still appear in the related view.
  const { project } = await setupProject("split-finished");
  const parent = await createFeature(project.id, "The large one");
  const part = await json<{ id: string }>(await createPart(project.id, "Part one", parent.id));
  await app.request(`/api/features/${part.id}/finish`, { method: "POST" });

  const group = await json<RelatedPayload>(await app.request(`/api/features/${parent.id}/related`));
  assert.equal(group?.children.length, 1);
  assert.equal(group?.children[0]?.status, "done");
});

test("a part cannot belong to a card in another project", async () => {
  const a = await setupProject("split-here");
  const b = await setupProject("split-elsewhere");
  const parent = await createFeature(a.project.id, "The large one");
  const res = await createPart(b.project.id, "A part somewhere else", parent.id);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /not in this project/);
});

test("a parent nobody can see is a 404, not a hint that it exists", async () => {
  const { project } = await setupProject("split-unknown-parent");
  const res = await createPart(project.id, "An orphan", "00000000-0000-0000-0000-000000000000");
  assert.equal(res.status, 404);
});

test("splitting stops at a depth, and the chain cannot run away", async () => {
  const { project } = await setupProject("split-depth");
  const root = await createFeature(project.id, "Root");
  const child = await json<{ id: string }>(await createPart(project.id, "Child", root.id));
  const grandchild = await json<{ id: string }>(await createPart(project.id, "Grandchild", child.id));
  const tooDeep = await createPart(project.id, "Great grandchild", grandchild.id);
  assert.equal(tooDeep.status, 400);
  assert.match(((await tooDeep.json()) as { error: string }).error, /levels deep/);
});

test("one card cannot spawn an unbounded number of parts", async () => {
  const { project } = await setupProject("split-cap");
  const parent = await createFeature(project.id, "The large one");
  for (let i = 0; i < MAX_CHILDREN_PER_CARD; i += 1) {
    const res = await createPart(project.id, `Part ${i}`, parent.id);
    assert.equal(res.status, 201, `part ${i} should have been filed`);
  }
  const overflow = await createPart(project.id, "One too many", parent.id);
  assert.equal(overflow.status, 400);
  assert.match(((await overflow.json()) as { error: string }).error, /is the limit/);
});

test("deleting the card a split came from is refused, and the parts survive", async () => {
  const { project } = await setupProject("split-delete");
  const parent = await createFeature(project.id, "The large one");
  const part = await json<{ id: string }>(await createPart(project.id, "Part one", parent.id));

  const refused = await app.request(`/api/features/${parent.id}`, { method: "DELETE" });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /split into 1 other card/);
  assert.equal(
    (await app.request(`/api/features/${part.id}`)).status,
    200,
    "the part is untouched by the refusal",
  );

  assert.equal((await app.request(`/api/features/${part.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await app.request(`/api/features/${parent.id}`, { method: "DELETE" })).status, 200);
});

test("finishing the card a split came from leaves its parts alone", async () => {
  // Parent and parts do not affect each other's pipelines.
  const { project } = await setupProject("split-finish-parent");
  const parent = await createFeature(project.id, "The large one");
  const part = await json<{ id: string }>(await createPart(project.id, "Part one", parent.id));
  await app.request(`/api/features/${parent.id}/finish`, { method: "POST" });

  const stillThere = await json<{ status: string; parentId: string | null }>(
    await app.request(`/api/features/${part.id}`),
  );
  assert.notEqual(stillThere.status, "done", "the part did not finish because the parent did");
  assert.equal(stillThere.parentId, parent.id, "and it still knows where it came from");
});

/** Rows are keyed by branch, so a second publish does not overwrite the first. */
test("a card keeps every pull request it has opened, and answers only for the live one", async () => {
  const { project } = await setupProject("pr-history");
  const feature = await createFeature(project.id, "Ships more than once");
  const [repoRow] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, project.id));

  const shipped = "feature/ships-more-than-once";
  const now = "feature/ships-more-than-once-2";
  await ctx.db.update(features).set({ branchName: shipped }).where(eq(features.id, feature.id));
  await ctx.db.insert(featurePullRequests).values({
    featureId: feature.id,
    repositoryId: repoRow!.id,
    repoUrl: "https://github.com/acme/history",
    branch: shipped,
    number: 11,
    url: "https://github.com/acme/history/pull/11",
  });

  await ctx.db.update(features).set({ branchName: now, prNumber: null }).where(eq(features.id, feature.id));
  await ctx.db.insert(featurePullRequests).values({
    featureId: feature.id,
    repositoryId: repoRow!.id,
    repoUrl: "https://github.com/acme/history",
    branch: now,
    number: 12,
    url: "https://github.com/acme/history/pull/12",
  });

  const detail = await json<{
    pullRequests: { number: number }[];
    pullRequestHistory: { number: number; branch: string; current: boolean }[];
  }>(await app.request(`/api/features/${feature.id}`));

  assert.deepEqual(
    detail.pullRequests.map((pr) => pr.number),
    [12],
    "the card answers for the branch it is on, not the one it merged",
  );
  assert.deepEqual(
    detail.pullRequestHistory.map((pr) => ({ number: pr.number, branch: pr.branch, current: pr.current })),
    [
      { number: 12, branch: now, current: true },
      { number: 11, branch: shipped, current: false },
    ],
    "both are kept, newest first, and the live one says so",
  );

  // Without a GitHub connection the answer is "unknown".
  const states = await json<{ number: number; state: string }[]>(
    await app.request(`/api/features/${feature.id}/pull-request-status`),
  );
  assert.deepEqual(states, [
    { number: 12, url: "https://github.com/acme/history/pull/12", state: "unknown" },
    { number: 11, url: "https://github.com/acme/history/pull/11", state: "unknown" },
  ]);
  // Old branches can still have open PRs.
  for (const route of ["merge-status", "check-status"]) {
    const statuses = await json<{ number: number; state: string }[]>(
      await app.request(`/api/features/${feature.id}/${route}?history=all`),
    );
    assert.deepEqual(statuses.map((pr) => pr.number), [12, 11]);
    assert.ok(statuses.every((pr) => pr.state === "unknown"));
    const current = await json<{ number: number }[]>(await app.request(`/api/features/${feature.id}/${route}`));
    assert.deepEqual(current.map((pr) => pr.number), [12], "default status reads remain scoped to the current branch");
  }
});

test("PR status keeps a recorded merge scoped to its repository when PR numbers match", async () => {
  const { project } = await setupProject("pr-status-repos");
  const feature = await createFeature(project.id, "Publish to two repositories");
  const branch = "feature/publish-to-two-repositories";
  await ctx.db.update(features).set({ branchName: branch }).where(eq(features.id, feature.id));
  const number = 7;
  const api = "https://github.com/acme/api";
  const docs = "https://github.com/acme/docs";
  const apiPr = `${api}/pull/${number}`;
  const docsPr = `${docs}/pull/${number}`;
  await ctx.db.insert(featurePullRequests).values([
    { featureId: feature.id, branch, number, repoUrl: api, url: apiPr },
    { featureId: feature.id, branch, number, repoUrl: docs, url: docsPr },
  ]);
  const { recordEnded } = await import("./orchestrator/project-pulls.js");
  await recordEnded(ctx.db, feature.id, [apiPr], "merged");
  const states = await json<{ url: string; state: string }[]>(await app.request(`/api/features/${feature.id}/pull-request-status`));
  assert.deepEqual(Object.fromEntries(states.map((pr) => [pr.url, pr.state])), { [apiPr]: "merged", [docsPr]: "unknown" });
  const rows = await ctx.db.select().from(featurePullRequests).where(eq(featurePullRequests.featureId, feature.id));
  assert.equal(rows.find((pr) => pr.url === docsPr)?.state, "open");
});

/** A forwarded Anthropic credential would go to the server OLLAMA_BASE_URL names. */
test("an Ollama run on Claude Code gets Ollama's credentials and no Anthropic ones", async () => {
  await withEnv(
    {
      ANTHROPIC_API_KEY: "sk-ant-api-local",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-local",
      ANTHROPIC_BASE_URL: null,
      OLLAMA_API_KEY: "ollama-key",
      OLLAMA_BASE_URL: null,
    },
    async () => {
      const { env, missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter, "ollama/glm-5.1");
      assert.deepEqual(missing, []);
      assert.deepEqual(env, { OLLAMA_API_KEY: "ollama-key" });
    },
  );
});

test("Ollama Cloud without a key is missing it, and a server of your own is not", async () => {
  await withEnv({ OLLAMA_API_KEY: null, OLLAMA_BASE_URL: null }, async () => {
    const { missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter, "ollama/glm-5.1");
    assert.deepEqual(missing, ["OLLAMA_API_KEY"]);
  });
  await withEnv({ OLLAMA_API_KEY: null, OLLAMA_BASE_URL: "http://gpu-box:11434" }, async () => {
    const { env, missing } = await resolveAgentEnv(ctx, null, claudeCodeAdapter, "ollama/glm-5.1");
    assert.deepEqual(missing, []);
    assert.equal(env.OLLAMA_BASE_URL, "http://gpu-box:11434");
  });
});

test("a Docker sandbox reaches an Ollama server on this machine's loopback", async () => {
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver({ provider: "docker", workspace: "host" } as SandboxDriver);
  try {
    await withEnv({ OLLAMA_API_KEY: null, OLLAMA_BASE_URL: "http://localhost:11434" }, async () => {
      const { env } = await resolveAgentEnv(ctx, null, claudeCodeAdapter, "ollama/glm-5.1");
      assert.equal(env.OLLAMA_BASE_URL, "http://host.docker.internal:11434");
    });
  } finally {
    ctx.drivers = previousDrivers;
  }
});

/** "ollama" is also a provider opencode's own config can define. */
test("an opencode run keeps its own ollama provider until Ollama credentials are saved", async () => {
  await withEnv({ OLLAMA_API_KEY: null, OLLAMA_BASE_URL: null, ANTHROPIC_API_KEY: "sk-ant-api-local" }, async () => {
    const { env, missing, ollama } = await resolveAgentEnv(ctx, null, opencodeAdapter, "ollama/qwen3:8b");
    assert.equal(ollama, false);
    assert.deepEqual(missing, []);
    assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-api-local");
  });
  await withEnv(
    { OLLAMA_API_KEY: null, OLLAMA_BASE_URL: "http://gpu-box:11434", ANTHROPIC_API_KEY: "sk-ant-api-local" },
    async () => {
      const { env, missing, ollama } = await resolveAgentEnv(ctx, null, opencodeAdapter, "ollama/qwen3:8b");
      assert.equal(ollama, true);
      assert.deepEqual(missing, []);
      assert.deepEqual(env, { OLLAMA_BASE_URL: "http://gpu-box:11434" });
    },
  );
});

test("a cancellation during recovery identity persistence still stops the attached agent", { timeout: 30_000 }, async () => {
  const { project, stages: projectStages } = await setupProject("Cancelled identity recovery");
  const feature = await createFeature(project.id, "Cancelled during attach");
  const profile = await fakeProfile("cancel-identity-fake");
  const [sandbox] = await ctx.db.insert(sandboxes).values({
    projectId: project.id, featureId: feature.id, provider: "sprite", externalId: `bento-${feature.id}`,
    status: "busy", workdir: "/workspace",
  }).returning();
  const identity = { provider: "sprite" as const, id: "exact-cancelled-session", sandboxId: sandbox!.id, generation: sandbox!.generation };
  const [running] = await ctx.db.insert(agentRuns).values({
    type: "pipeline", featureId: feature.id, stageId: projectStages[0]!.id, agentProfileId: profile.id,
    prompt: "half finished work", status: "running", executor: "server", sandboxId: sandbox!.id,
    sandboxExecution: identity, startedAt: new Date(),
  }).returning();
  let stopped!: () => void;
  const drained = new Promise<void>((resolve) => { stopped = resolve; });
  let attached = 0;
  const previousDrivers = ctx.drivers;
  ctx.drivers = singleDriver({
    provider: "sprite",
    async provision() { throw new Error("recovery must not provision"); },
    exec() { throw new Error("recovery must not start an agent"); },
    async attach(_handle, _argv, opts) {
      attached += 1;
      assert.deepEqual(opts?.execution, identity);
      // Stop reaches the database before recovery registers its abort
      // controller.
      await ctx.db.update(agentRuns).set({ status: "cancelled" }).where(eq(agentRuns.id, running!.id));
      await opts!.onExecution!({ provider: "sprite", id: identity.id });
      return (async function* () {
        assert.equal(opts!.signal!.aborted, true, "recovery stops the agent rather than resuming output");
        stopped();
        yield { kind: "exit" as const, exitCode: -1 };
      })();
    },
    async destroy() {},
  } as SandboxDriver);
  try {
    await recoverInterruptedRuns(ctx);
    await drained;
    assert.equal(attached, 1);
    const [saved] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, running!.id));
    assert.equal(saved!.status, "cancelled");
  } finally { ctx.drivers = previousDrivers; }
});
