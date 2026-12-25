import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { rm, mkdir, rename, access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { agentProfiles, agentRuns, createDb, createPool, featureMessages, featurePullRequests, features, projectCoordinators, projectSessions, pullRequestUpdates, runArtifacts, runEvents, runMigrations, sandboxes, stages } from "@bento/db";
import { LocalProcessDriver, WorktreeManager, type SandboxHandle } from "@bento/sandbox";
import PgBoss from "pg-boss";
import pg from "pg";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { loadEnv } from "./env.js";
import { EventBus } from "./events.js";
import { mintRunGrant } from "./mcp/grants.js";
import { MAX_UNATTENDED_TURNS, THREAD_REPORT_LEAD, THREAD_STARTED_PREFIX, THREAD_UPDATE_MAX, coordinatorFollowUp, memoryVersion, sessionOf, startThread, summaryOwed } from "./orchestrator/project-chat.js";
import { finishMergedSessions, refreshProjectPullRequests } from "./orchestrator/project-pulls.js";
import { projectContext, projectContextPrompt } from "./orchestrator/project-context.js";
import { buildCoordinatorPrompt } from "./orchestrator/project-chat-prompt.js";
import { registerJobs } from "./orchestrator/run-executor.js";
import { captureRunPullRequestDescription } from "./orchestrator/pull-request-description.js";
import { ownershipOf } from "./orchestrator/run-ownership.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { SecretBox } from "./secrets.js";
import { CONVERSATION_EVENTS_PER_RUN } from "./routes/features.js";

/**
 * Projects mode against a real server socket: the coordinator's agent reaches
 * its thread commands with curl, as a real harness does.
 */
const run = promisify(execFile);
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "project_chat_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let server: ServerType;
let serverUrl: string;
let repoDir: string;
let home: string;

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  repoDir = await mkdtemp(path.join(tmpdir(), "bento-chat-repo-"));
  await run("git", ["-C", repoDir, "init", "-b", "main"]);
  await writeFile(path.join(repoDir, "README.md"), "fixture\n");
  await run("git", ["-C", repoDir, "add", "-A"]);
  await run("git", ["-C", repoDir, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "init"]);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-chat-data-"));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_LIVE_IDLE_SEC: "0",
  } as NodeJS.ProcessEnv);
  const pool = createPool(testUrl);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: testUrl, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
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
    userId: await ensureLocalUser(db),
  };
  await registerJobs(ctx);
  // The app reads the home folder as it is made; skills must not land in this machine's own.
  home = await mkdtemp(path.join(tmpdir(), "bento-chat-home-"));
  const realHome = process.env.HOME;
  process.env.HOME = home;
  app = createApp(ctx);
  process.env.HOME = realHome;
  serverUrl = await new Promise<string>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(`http://127.0.0.1:${info.port}`));
  });
  ctx.env.BENTO_MCP_GATEWAY_URL = serverUrl;
});

after(async () => {
  server?.close();
  await ctx.boss.stop({ close: true, timeout: 1000 });
  await ctx.pool.end();
});

const post = (url: string, body: unknown, method = "POST") =>
  app.request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function until<T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// The status is written before the run hands over messages that arrived meanwhile. A message sent
// in between is answered 200 and queued, so a run has ended here only once this process lets it go.
const runEnded = (id: string) =>
  until(`run ${id} to end`, async () => {
    if (ownershipOf(ctx).owned.has(id)) return null;
    const [row] = await ctx.db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, id));
    return row && ["succeeded", "failed", "cancelled"].includes(row.status) ? row.status : null;
  });

async function project(name: string): Promise<string> {
  const res = await post("/api/projects", { name, localPath: repoDir });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { id: string }).id;
}

/** The whole prompt the fake agent was last started with on a card. */
async function lastPrompt(featureId: string): Promise<string> {
  const [sandbox] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, featureId));
  return (await readFile(path.join(sandbox!.workdir, "fake-prompt.txt"), "utf8")).trim();
}

interface ChatView {
  sessions: { id: string; featureId: string; title: string; agent: { model: string } | null; run: { id: string } | null }[];
  coordinatorAgent: { cli: string; model: string } | null;
  threadAgent: { cli: string; model: string } | null;
  maxThreads: number;
  files: { id: string; name: string }[];
  fileMaxBytes: number | null;
  threads: { id: string; title: string; state: string; startedByCoordinator: boolean; sessionId: string | null }[];
}
const chat = async (projectId: string) => (await (await app.request(`/api/projects/${projectId}/chat`)).json()) as ChatView;

test("a coordinator starts a thread with its command and hears how it ended", { timeout: 120_000 }, async () => {
  const projectId = await project("Chat");

  const settings = await post(
    `/api/projects/${projectId}/chat`,
    { coordinator: { cli: "fake", model: "fake-coordinator" }, thread: { cli: "fake", model: "fake-thread" }, maxThreads: 2 },
    "PATCH",
  );
  assert.equal(settings.status, 200, await settings.clone().text());

  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Please SPAWN_THREAD for the fake work", browser: "bento" });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  assert.equal(await runEnded(first.run.id), "succeeded");

  // A project holds several chats.
  const again = await post(`/api/projects/${projectId}/chat/start`, { prompt: "A second chat\nwith more lines" });
  assert.equal(again.status, 201, await again.clone().text());
  const second = (await again.json()) as { featureId: string; sessionId: string; run: { id: string } };
  assert.notEqual(second.featureId, first.featureId);
  await runEnded(second.run.id);

  const [coordinatorCard] = await ctx.db.select().from(features).where(eq(features.id, first.featureId));
  assert.equal(coordinatorCard?.kind, "coordinator");

  // The command reached the real route and made a thread on the thread agent.
  const thread = await until("the thread", async () => {
    const [row] = await ctx.db.select().from(features).where(and(eq(features.projectId, projectId), eq(features.kind, "card")));
    return row;
  });
  assert.equal(thread.title, "Fake thread");
  assert.equal(thread.standalone, true);
  assert.match(thread.description, /Do the fake work/);
  const [coordinator] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, projectId));
  assert.equal(thread.coordinatorId, coordinator?.id);
  const firstSession = await sessionOf(ctx.db, first.featureId);
  assert.equal(thread.projectSessionId, firstSession?.id, "a thread belongs to the chat that started it");
  assert.equal(thread.browser, "bento", "a thread gets the browser its chat was given");
  const [threadRun] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, thread.id));
  assert.ok(threadRun);
  assert.equal(await runEnded(threadRun.id), "succeeded");
  // The agent gets the brief and the rules, and the thread opens with what the person asked.
  assert.match(threadRun.prompt, /Do the fake work[\s\S]*handed to you by the project's coordinator/);
  const opening = await ctx.db
    .select({ payload: runEvents.payload })
    .from(runEvents)
    .where(and(eq(runEvents.runId, threadRun.id), eq(runEvents.type, "message"), sql`${runEvents.payload}->>'role' = 'user'`));
  assert.deepEqual(opening.map((e) => (e.payload as { text: string }).text), ["Please SPAWN_THREAD for the fake work"]);

  // Its ending is reported to the coordinator as a message no person wrote, which starts the coordinator again.
  const report = await until("the report", async () => {
    const [row] = await ctx.db
      .select()
      .from(featureMessages)
      .where(and(eq(featureMessages.featureId, first.featureId), eq(featureMessages.source, "thread")));
    return row;
  });
  assert.equal(report.sourceFeatureId, thread.id);
  assert.match(report.text, /No person wrote this/);
  assert.match(report.text, /Fake thread/);
  const resumed = await until("the coordinator's next run", async () => {
    const rows = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, first.featureId)).orderBy(asc(agentRuns.queuedAt));
    return rows.length >= 2 ? rows[1] : null;
  });
  assert.equal(await runEnded(resumed.id), "succeeded");
  assert.equal(resumed.cliSessionId, "fake-session-1");
  const prompts = await ctx.db.select({ payload: runEvents.payload }).from(runEvents).where(eq(runEvents.runId, resumed.id));
  const heard = prompts.map((p) => JSON.stringify(p.payload)).join("\n");
  assert.match(heard, /Report from Bento about your threads/);
  assert.doesNotMatch(heard, /SPAWN_THREAD/, "a wake carries the report, not the first prompt again");

  // One report per ending: the sweep finds nothing more to say.
  const { tellAllCoordinators } = await import("./orchestrator/project-chat.js");
  await tellAllCoordinators(ctx);
  const reports = await ctx.db
    .select({ id: featureMessages.id })
    .from(featureMessages)
    .where(and(eq(featureMessages.featureId, first.featureId), eq(featureMessages.source, "thread")));
  assert.equal(reports.length, 1);

  const view = await chat(projectId);
  assert.deepEqual(
    view.sessions.map((s) => [s.featureId, s.title, s.agent?.model]).sort(),
    [
      [first.featureId, "Please SPAWN_THREAD for the fake work", "fake-coordinator"],
      [second.featureId, "A second chat", "fake-coordinator"],
    ].sort(),
  );
  // No report went to the chat that did not start the thread.
  const misrouted = await ctx.db.select().from(featureMessages).where(and(eq(featureMessages.featureId, second.featureId), eq(featureMessages.source, "thread")));
  assert.equal(misrouted.length, 0);
  assert.equal(view.coordinatorAgent?.model, "fake-coordinator");
  assert.equal(view.threadAgent?.model, "fake-thread");
  assert.equal(view.maxThreads, 2);
  assert.deepEqual(
    view.threads.map((t) => [t.id, t.title, t.startedByCoordinator, t.sessionId]),
    [[thread.id, "Fake thread", true, firstSession?.id]],
  );

  // The coordinator's card is nobody's card: not on the board, not a session.
  const board = (await (await app.request(`/api/features?projectId=${projectId}`)).json()) as { id: string }[];
  assert.ok(!board.some((f) => f.id === first.featureId));
  const sessions = (await (await app.request(`/api/projects/${projectId}/sessions`)).json()) as { sessions: { featureId: string }[] };
  assert.deepEqual(sessions.sessions.map((s) => s.featureId), [thread.id]);
  await ctx.db.insert(runArtifacts).values({
    runId: first.run.id,
    type: "pipeline",
    featureId: first.featureId,
    stageSlug: "chat",
    stageName: "Chat",
    path: "artifacts/note.md",
    kind: "markdown",
    mime: "text/markdown",
    size: 4,
    content: "note",
  });
  assert.deepEqual(await (await app.request(`/api/projects/${projectId}/artifacts`)).json(), []);
});

test("a coordinator past its session ceiling starts a fresh session with the chat carried over", { timeout: 120_000 }, async () => {
  const projectId = await project("Rollover");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" }, maxThreads: 2 }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "What is in this repository?" });
  assert.equal(started.status, 201, await started.clone().text());
  const { featureId, run } = (await started.json()) as { featureId: string; run: { id: string } };
  const feature = { id: featureId };
  await runEnded(run.id);

  const since = async () =>
    (await sessionOf(ctx.db, featureId))?.sessionSince?.getTime();

  const say = async (text: string) => {
    const sessionBefore = await since();
    const before = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, feature.id));
    const res = await post(`/api/features/${feature.id}/message`, { text });
    assert.equal(res.status, 201, await res.clone().text());
    const next = await until("the follow-up run", async () => {
      const rows = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, feature.id));
      return rows.find((r) => !before.some((b) => b.id === r.id));
    });
    await runEnded(next.id);
    // A fresh session is quiet in the transcript; its start is the record.
    return (await since()) !== sessionBefore;
  };
  const opened = await since();
  assert.ok(opened, "the first run opens the session");
  assert.equal(await say("And the tests?"), false, "a small session is resumed");
  assert.equal(await since(), opened);

  // Planning a fresh session records nothing: a start that is then refused must roll over again.
  const [last] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, featureId)).orderBy(asc(agentRuns.queuedAt)).limit(1);
  const planned = await coordinatorFollowUp(ctx.db, { id: featureId, kind: "coordinator" }, { agentProfileId: last!.agentProfileId, cliSessionId: "fake-session-1" }, 1);
  assert.equal(planned.cliSessionId, null);
  assert.equal(await since(), opened);

  ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS = 1;
  try {
    assert.equal(await say("One more thing."), true, "a full session starts fresh");
  } finally {
    delete ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS;
  }
  assert.ok((await since())! > opened, "the new session's start is recorded");
  assert.equal(await say("Thanks."), false, "the fresh session is resumed until it fills");
});

test("a project's goal, links and files reach its coordinator's workspace and prompt", { timeout: 120_000 }, async () => {
  const projectId = await project("Context");
  const saved = await post(
    `/api/projects/${projectId}/chat`,
    {
      coordinator: { cli: "fake", model: "fake-coordinator" },
      goal: "Ship the public API by March.",
      links: [{ title: "Spec", url: "https://example.com/spec" }, { url: "https://example.com/bare" }],
    },
    "PATCH",
  );
  assert.equal(saved.status, 200, await saved.clone().text());
  const bad = await post(`/api/projects/${projectId}/chat`, { links: [{ url: "file:///etc/passwd" }] }, "PATCH");
  assert.equal(bad.status, 400);

  const body = Buffer.from("rate limits: 100 a minute\n").toString("base64");
  const up = await post(`/api/projects/${projectId}/chat/files`, { name: "../notes on limits.txt", mime: "text/plain", data: body });
  assert.equal(up.status, 201, await up.clone().text());
  const again = await post(`/api/projects/${projectId}/chat/files`, { name: "notes on limits.txt", mime: "text/plain", data: body });
  assert.equal(again.status, 201);
  const view = (await again.json()) as { goal: string; links: { title: string; url: string }[]; files: { id: string; name: string; sizeBytes: number }[] };
  assert.equal(view.goal, "Ship the public API by March.");
  assert.deepEqual(view.links, [{ title: "Spec", url: "https://example.com/spec" }, { title: "https://example.com/bare", url: "https://example.com/bare" }]);
  assert.deepEqual(view.files.map((f) => [f.name, f.sizeBytes]), [["notes_on_limits.txt", 26]], "a same named upload replaces the file");

  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "What is the limit?" });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  assert.equal(await runEnded(first.run.id), "succeeded");
  const [sandbox] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, first.featureId));
  assert.ok(sandbox);
  assert.equal(await readFile(path.join(sandbox.workdir, ".bento-project", "notes_on_limits.txt"), "utf8"), "rate limits: 100 a minute\n");

  const prompt = projectContextPrompt(await projectContext(ctx.db, projectId), "/w/.bento-project");
  assert.match(prompt, /goal, written by the person:\nShip the public API by March\./);
  assert.match(prompt, /- Spec: https:\/\/example\.com\/spec\n- https:\/\/example\.com\/bare/);
  assert.match(prompt, /in \/w\/\.bento-project\..*\n- notes_on_limits\.txt \(text\/plain, 1 KB\)/);

  const gone = await app.request(`/api/projects/${projectId}/chat/files/${view.files[0]!.id}`, { method: "DELETE" });
  assert.equal(gone.status, 200);
  assert.deepEqual(((await gone.json()) as { files: unknown[] }).files, []);

  // The next run takes the removed file out of the workspace.
  const said = await post(`/api/features/${first.featureId}/message`, { text: "And now?" });
  assert.equal(said.status, 201, await said.clone().text());
  const next = await until("the follow-up run", async () => {
    const rows = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, first.featureId));
    return rows.find((r) => r.id !== first.run.id);
  });
  await runEnded(next.id);
  await assert.rejects(access(path.join(sandbox.workdir, ".bento-project", "notes_on_limits.txt")));
});

test("a local server takes a project file of any size as a stream, and it lands intact in the workspace", { timeout: 180_000 }, async () => {
  const projectId = await project("Big file");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  assert.equal((await chat(projectId)).fileMaxBytes, null);

  const big = randomBytes(8 * 1024 * 1024 + 5);
  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const up = await fetch(`${serverUrl}/api/projects/${projectId}/chat/files?name=${encodeURIComponent("big data.bin")}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: big,
  });
  assert.equal(up.status, 201, await up.clone().text());
  const view = (await up.json()) as { files: { name: string; mime: string; sizeBytes: number }[] };
  assert.deepEqual(view.files.map((f) => [f.name, f.mime, f.sizeBytes]), [["big_data.bin", "application/octet-stream", big.length]]);

  const unnamed = await fetch(`${serverUrl}/api/projects/${projectId}/chat/files`, { method: "POST", body: Buffer.from("x") });
  assert.equal(unnamed.status, 400);
  const empty = await fetch(`${serverUrl}/api/projects/${projectId}/chat/files?name=empty.txt`, { method: "POST", body: Buffer.alloc(0) });
  assert.equal(empty.status, 400);
  assert.equal((await chat(projectId)).files.length, 1, "a refused upload adds nothing");

  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Read the file." });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  assert.equal(await runEnded(first.run.id), "succeeded");
  const [sandbox] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, first.featureId));
  assert.ok(sandbox);
  assert.equal(sha(await readFile(path.join(sandbox.workdir, ".bento-project", "big_data.bin"))), sha(big));
});

test("the thread limit counts working threads, and the commands reach only threads", { timeout: 120_000 }, async () => {
  const projectId = await project("Limits");
  assert.equal((await chat(projectId)).maxThreads, 10);
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" }, maxThreads: 1 }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello." });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  await runEnded(first.run.id);
  const [coordinator] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, projectId));
  const [callerRun] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, first.run.id));
  assert.ok(coordinator && callerRun);

  const session = await sessionOf(ctx.db, first.featureId);
  assert.ok(session);
  const start = (title: string) => startThread(ctx, { coordinator, session, callerRun, title, brief: "Do the work." });
  const setStatus = (runId: string, status: "running" | "succeeded") => ctx.db.update(agentRuns).set({ status }).where(eq(agentRuns.id, runId));
  const one = await start("One");
  assert.ok(one.ok);
  await runEnded(one.run.id);

  // Held open between turns: an active run that is not working.
  await setStatus(one.run.id, "running");
  ctx.bus.deliverRunTurn(one.run.id, "waiting");
  const two = await start("Two");
  assert.ok(two.ok, "a waiting thread does not use up the limit");
  await runEnded(two.run.id);
  ctx.bus.deliverRunTurn(one.run.id, "working");
  const three = await start("Three");
  assert.ok(!three.ok);
  assert.match(three.reason, /1 threads are already working/);
  assert.equal((await ctx.db.select().from(features).where(and(eq(features.projectId, projectId), eq(features.title, "Three")))).length, 0);

  // The commands, as the coordinator's run calls them.
  await runEnded(
    (await until("the coordinator to settle", async () => {
      const rows = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, first.featureId)).orderBy(asc(agentRuns.queuedAt));
      return rows.at(-1);
    })).id,
  );
  await setStatus(first.run.id, "running");
  const token = await mintRunGrant(ctx, { runId: first.run.id, organizationId: null, actingUserId: null, serverIds: [], ttlMs: 60_000 });
  const call = async (tool: string, form: Record<string, string>) =>
    (await fetch(`${serverUrl}/api/project-tools/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: new URLSearchParams(form) })).text();
  try {
    ctx.bus.deliverRunTurn(one.run.id, "waiting");
    assert.equal((await call("check_view", { view: '<Card title="One">ok</Card>' })).trim(), "This view draws as written.");
    assert.match(await call("check_view", { view: "<Sparkle>no</Sparkle>" }), /Line 1: <Sparkle> is not a tag/);
    assert.match(await call("stop_thread", { id: one.feature.id }), /had finished its turn and was waiting/);
    await setStatus(one.run.id, "succeeded");

    assert.match(await call("read_thread", { id: two.feature.id }), /Thread .*: Two/);
    const [stage] = await ctx.db.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, two.feature.pipelineId)).limit(1);
    await ctx.db.update(features).set({ currentStageId: stage!.id }).where(eq(features.id, two.feature.id));
    assert.match(await call("read_thread", { id: two.feature.id }), /No thread in this project has that id/);
    assert.match(await call("message_thread", { id: two.feature.id, text: "hi" }), /Nothing was sent: no thread/);
    assert.match(await call("stop_thread", { id: two.feature.id }), /Nothing was stopped: no thread/);
  } finally {
    await setStatus(one.run.id, "succeeded");
    await setStatus(first.run.id, "succeeded");
  }
});

test("the coordinator keeps a memory, starts threads on the project's thread agent, and writes a summary before its session is replaced", { timeout: 120_000 }, async () => {
  const projectId = await project("Memory");
  const saved = await post(
    `/api/projects/${projectId}/chat`,
    {
      coordinator: { cli: "fake", model: "fake-coordinator" },
      thread: { cli: "fake", model: "fake-thread" },
      memory: "- The person wants small pull requests.",
    },
    "PATCH",
  );
  assert.equal(saved.status, 200, await saved.clone().text());
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello." });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  await runEnded(first.run.id);
  const firstPrompt = await lastPrompt(first.featureId);
  assert.match(firstPrompt, /The project's memory, kept by you and the person:\n- The person wants small pull requests\./);
  assert.doesNotMatch(firstPrompt, /agent=NAME/);

  await ctx.db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, first.run.id));
  const token = await mintRunGrant(ctx, { runId: first.run.id, organizationId: null, actingUserId: null, serverIds: [], ttlMs: 60_000 });
  const call = async (tool: string, form: Record<string, string> = {}) =>
    (await (await fetch(`${serverUrl}/api/project-tools/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: new URLSearchParams(form) })).text()).trim();
  type View = ChatView & {
    memory: string | null;
    usage: { costUsd: number | null; runs: number; agentSeconds: number };
    threads: (ChatView["threads"][number] & { costUsd: number | null; agent: { model: string } | null })[];
  };
  try {
    assert.match(await call("remember", { note: "Rate limits live in\nlimits.ts." }), /Remembered/);
    const both = "- The person wants small pull requests.\n- Rate limits live in limits.ts.";
    assert.equal(await call("read_memory"), `${both}\n\n(version ${memoryVersion(both)}: pass it to write_memory)`);
    assert.match(await call("remember", { note: "x".repeat(1001) }), /Nothing was remembered/);
    assert.match(await call("write_memory", { text: "- Only this." }), /Nothing was written/, "a rewrite names the version it read");
    assert.match(await call("write_memory", { version: memoryVersion("- The person wants small pull requests."), text: "- Only this." }), /Nothing was written/, "nor one read before a note was added");
    assert.match(await call("write_memory", { version: memoryVersion(both), text: "- Only this." }), /rewritten/);
    assert.match(await call("read_memory"), /^- Only this\.\n/);
    const stale = await post(`/api/projects/${projectId}/chat`, { memory: "- Mine.", memoryBase: both }, "PATCH");
    assert.equal(stale.status, 409, "a person's edit over the coordinator's newer copy is refused");
    const threadPrompt = projectContextPrompt(await projectContext(ctx.db, projectId), null, true);
    assert.match(threadPrompt, /Notes the project's coordinator and the person keep about this project:\n- Only this\./);
    assert.equal(projectContextPrompt(await projectContext(ctx.db, projectId), null), "", "the coordinator's own prompt carries the memory");

    assert.match(await call("start_thread", { title: "Small", brief: "Do it." }), /Started thread/);
    assert.match(await call("start_thread", { title: "Usual", brief: "Do it." }), /Started thread/);
    const lines = await ctx.db.select({ payload: runEvents.payload }).from(runEvents).where(eq(runEvents.runId, first.run.id)).orderBy(asc(runEvents.seq));
    const told = lines.map((l) => (l.payload as { role?: string; text?: string })).filter((p) => p.role === "system" && p.text?.startsWith(THREAD_STARTED_PREFIX));
    assert.deepEqual(told.map((p) => p.text), [`${THREAD_STARTED_PREFIX}Small`, `${THREAD_STARTED_PREFIX}Usual`], "the chat names each thread it started, for the Mac to link");
    const view = await until("both threads to finish", async () => {
      const v = (await chat(projectId)) as View;
      return v.threads.length === 2 && v.threads.every((t) => t.costUsd !== null) ? v : null;
    });
    assert.deepEqual(
      view.threads.map((t) => [t.title, t.agent?.model, t.costUsd]).sort(),
      [["Small", "fake-thread", 0.01], ["Usual", "fake-thread", 0.01]],
    );
    const merge = await post(`/api/features/${view.threads[0]!.id}/merge`, {});
    assert.equal(merge.status, 409, "a thread with no pull request has nothing to merge");
    assert.equal(view.memory, "- Only this.");
    assert.ok(view.usage.runs >= 3);
    assert.ok(Math.abs((view.usage.costUsd ?? 0) - 0.01 * view.usage.runs) < 0.02, JSON.stringify(view.usage));

    // The summary: owed until this session writes one, and stale once a later session starts.
    const owed = async () => summaryOwed((await ctx.db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId)))[0]!);
    assert.equal(await owed(), true);
    assert.match(await call("write_summary", { text: "" }), /Nothing was saved/);
    assert.match(await call("write_summary", { text: "The person is shipping the API." }), /Saved/);
    assert.equal(await owed(), false);
    await ctx.db.update(projectSessions).set({ sessionSince: new Date(Date.now() + 60_000) }).where(eq(projectSessions.projectId, projectId));
    assert.equal(await owed(), true);
  } finally {
    await ctx.db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, first.run.id));
  }

  const prompt = buildCoordinatorPrompt({
    projectName: "Memory",
    repositories: [],
    instructions: null,
    threadAgent: null,
    memory: null,
    summary: "The person is shipping the API.",
    maxThreads: 10,
    toolsReachable: true,
  });
  assert.match(prompt, /The summary that session wrote for you:\nThe person is shipping the API\./);
  assert.match(prompt, /send you an update while it works.*Pass it on to the person at once/);
});

test("a coordinator close to its ceiling is asked for a summary, once", { timeout: 120_000 }, async () => {
  const projectId = await project("Summary");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello." });
  const { featureId, run } = (await started.json()) as { featureId: string; run: { id: string } };
  await runEnded(run.id);
  const tokens = (await import("./orchestrator/project-chat.js")).coordinatorSessionTokens;
  const fillTo = async (share: number) => {
    const [row] = await ctx.db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId));
    ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS = Math.ceil((await tokens(ctx.db, featureId, row!.sessionSince)) / share);
  };

  const say = async (text: string) => {
    const before = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, featureId));
    assert.equal((await post(`/api/features/${featureId}/message`, { text })).status, 201);
    const next = await until("the follow-up run", async () => {
      const rows = await ctx.db.select({ id: agentRuns.id, cliSessionId: agentRuns.cliSessionId }).from(agentRuns).where(eq(agentRuns.featureId, featureId));
      return rows.find((r) => !before.some((b) => b.id === r.id));
    });
    await runEnded(next.id);
    return lastPrompt(featureId);
  };

  try {
    const edited = await post(`/api/projects/${projectId}/chat`, { memory: "- Never touch billing.", memoryBase: null }, "PATCH");
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.match(await say("Noted?"), /The person edited the project's memory\. It now reads, in place of any earlier copy:\n- Never touch billing\./);
    assert.doesNotMatch(await say("Still?"), /edited the project's memory/, "an edit is told once");

    await fillTo(0.85);
    const heard = await say("More.");
    assert.match(heard, /write_summary/);
    assert.match(heard, /will soon replace it/);
    await ctx.db.update(projectSessions).set({ summary: "Carried.", summaryAt: new Date() }).where(eq(projectSessions.projectId, projectId));
    await fillTo(0.85);
    assert.doesNotMatch(await say("Again."), /write_summary/, "a session that wrote its summary is not asked twice");
    ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS = 1;
    const fresh = await say("And now?");
    assert.match(fresh, /The summary that session wrote for you:\nCarried\./);
  } finally {
    delete ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS;
  }
});

test("a thread opens its own pull request, and the project lists what its threads opened", { timeout: 120_000 }, async () => {
  const projectId = await project("Pulls");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello." });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  await runEnded(first.run.id);
  assert.match(await lastPrompt(first.featureId), /open_pull_request.*id=THREAD_ID/);
  const [coordinator] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, projectId));
  const [callerRun] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, first.run.id));
  const session = await sessionOf(ctx.db, first.featureId);
  const thread = await startThread(ctx, { coordinator: coordinator!, session: session!, callerRun: callerRun!, title: "Ship it", brief: "Do the work." });
  assert.ok(thread.ok);
  await runEnded(thread.run.id);
  assert.match(await lastPrompt(thread.feature.id), /BENTO_PROJECT_URL\/open_pull_request.*description@.*pull-request\.md/);
  assert.match(await lastPrompt(thread.feature.id), /## How can we test the changes\?/);
  assert.match(await lastPrompt(thread.feature.id), /BENTO_PROJECT_URL\/tell_coordinator.*text=YOUR UPDATE/);
  // A thread is taught views: the reference is in its workspace, and the command checks one.
  const reference = /Read (\S+\.bento-views\/views\.md) before your first one/.exec(await lastPrompt(thread.feature.id))?.[1];
  assert.ok(reference && existsSync(reference), `the views reference at ${reference}`);
  assert.match(await lastPrompt(thread.feature.id), /BENTO_PROJECT_URL\/check_view.*view@\S+\/\.bento-views\/draft\.md/);

  const setStatus = (status: "running" | "succeeded") => ctx.db.update(agentRuns).set({ status }).where(eq(agentRuns.id, thread.run.id));
  await setStatus("running");
  const token = await mintRunGrant(ctx, { runId: thread.run.id, organizationId: null, actingUserId: null, serverIds: [], ttlMs: 60_000 });
  const call = async (tool: string) =>
    (await fetch(`${serverUrl}/api/project-tools/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).text();
  try {
    // No GitHub connection here: the refusal is in words, and no other command answers a thread.
    assert.match(await call("open_pull_request"), /No pull request was opened: no GitHub connection/);
    const checked = await fetch(`${serverUrl}/api/project-tools/check_view`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: new URLSearchParams({ view: "<Tabs>" }) });
    assert.match(await checked.text(), /<Tabs> has no <\/Tabs>/);
    // A description sent with the command waits for the pull request it will open.
    const described = await fetch(`${serverUrl}/api/project-tools/open_pull_request`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ description: "## What changes does this PR add?\nA search box." }),
    });
    assert.match(await described.text(), /No pull request was opened/);
    const kept = await ctx.db.select().from(pullRequestUpdates).where(eq(pullRequestUpdates.featureId, thread.feature.id));
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.kind, "description");
    assert.equal(kept[0]!.body, "## What changes does this PR add?\nA search box.");
    assert.equal(kept[0]!.appliedAt, null);
    assert.equal(kept[0]!.title, null, "without a title the pull request takes the thread's");
    await fetch(`${serverUrl}/api/project-tools/open_pull_request`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title: "Add search\nto the header" }),
    });
    const [titled] = await ctx.db.select().from(pullRequestUpdates).where(eq(pullRequestUpdates.featureId, thread.feature.id));
    assert.equal(titled!.title, "Add search to the header");
    assert.match(titled!.body, /A search box/, "a title alone keeps the description");
    // The same text read back from the workspace as the run ends is not kept twice.
    const workdir = await mkdtemp(path.join(tmpdir(), "bento-pr-file-"));
    await writeFile(path.join(workdir, "pull-request.md"), "## What changes does this PR add?\nA search box.\n");
    const handle = { externalId: "local", provider: "local-process", workdir } as SandboxHandle;
    assert.equal(await captureRunPullRequestDescription(ctx, { driver: ctx.drivers.default, handle, feature: thread.feature, runId: thread.run.id }), false);
    await assert.rejects(access(path.join(workdir, "pull-request.md")));
    await writeFile(path.join(workdir, "pull-request.md"), "## What changes does this PR add?\nA search box, and filters.\n");
    assert.equal(await captureRunPullRequestDescription(ctx, { driver: ctx.drivers.default, handle, feature: thread.feature, runId: thread.run.id }), true);
    const amended = await ctx.db.select().from(pullRequestUpdates).where(eq(pullRequestUpdates.featureId, thread.feature.id));
    assert.equal(amended.length, 1);
    assert.match(amended[0]!.body, /and filters/);
    assert.match(await call("start_thread"), /Unknown command/);
    assert.match(await call("list_threads"), /Unknown command/);

    const todos = (items: string, grant = token) => fetch(`${serverUrl}/api/project-tools/update_todos`, {
      method: "POST", headers: { authorization: `Bearer ${grant}` }, body: new URLSearchParams({ items }),
    });
    assert.match(await lastPrompt(thread.feature.id), /BENTO_PROJECT_URL\/update_todos/);
    assert.doesNotMatch(await lastPrompt(first.featureId), /BENTO_PROJECT_URL\/update_todos/);
    assert.equal((await todos("[]", "bmg_nothing")).status, 404);
    const pending = [{ text: "Test the change", done: false }];
    const done = [{ text: "Test the change", done: true }];
    const updates: unknown[] = [];
    const unsub = ctx.bus.onRunEvent(thread.run.id, ({ event }) => {
      if (event.type === "thread_todos") updates.push(event.items);
    });
    try {
      assert.match(await (await todos('[{"text":"Test the change","done":"yes"}]')).text(), /No todo list was updated/);
      for (const items of [pending, done]) {
        assert.match(await (await todos(JSON.stringify(items))).text(), /Updated this thread's todo list/);
      }
      assert.deepEqual(updates, [pending, done]);
    } finally {
      unsub();
    }
    const savedTodos = await ctx.db.select({ payload: runEvents.payload }).from(runEvents)
      .where(and(eq(runEvents.runId, thread.run.id), eq(runEvents.type, "thread_todos"))).orderBy(asc(runEvents.seq));
    assert.deepEqual(savedTodos.map((r) => r.payload), [pending, done].map((items) => ({ type: "thread_todos", items })));

    // An update the thread pushes mid turn reaches its chat's coordinator at once, as a report.
    const tell = async (text: string) =>
      (await fetch(`${serverUrl}/api/project-tools/tell_coordinator`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: new URLSearchParams({ text }) })).text();
    assert.match(await tell("  "), /Nothing was sent: the update is empty/);
    assert.match(await tell("x".repeat(THREAD_UPDATE_MAX + 1)), /at most/);
    const before = (await sessionOf(ctx.db, first.featureId))!.unattendedTurns;
    assert.match(await tell("Main is broken by the copy step. Do not tag a release."), /^Sent\./);
    const pushed = await ctx.db.select().from(featureMessages).where(and(eq(featureMessages.featureId, first.featureId), eq(featureMessages.source, "thread")));
    const update = pushed.find((m) => m.text.includes("sent an update while it works"));
    assert.ok(update, "the update is a message on the coordinator's card");
    assert.ok(update!.text.startsWith(THREAD_REPORT_LEAD));
    assert.match(update!.text, /Do not tag a release\./);
    assert.equal(update!.sourceFeatureId, thread.feature.id);
    assert.equal((await sessionOf(ctx.db, first.featureId))!.unattendedTurns, before + 1);
    // Past the unattended ceiling it waits for a person, and the thread is told to report it at the end of its turn.
    await ctx.db.update(projectSessions).set({ unattendedTurns: MAX_UNATTENDED_TURNS }).where(eq(projectSessions.featureId, first.featureId));
    assert.match(await tell("Another."), /Not sent now/);
    await ctx.db.update(projectSessions).set({ unattendedTurns: 0 }).where(eq(projectSessions.featureId, first.featureId));
  } finally {
    await setStatus("succeeded");
  }

  const conversation = async () => {
    const res = await app.request(`/api/features/${thread.feature.id}/conversation`);
    assert.equal(res.status, 200);
    const { blocks } = await res.json();
    return blocks.find((b: { runId: string }) => b.runId === thread.run.id);
  };
  const short = await conversation();
  assert.equal(short.olderTodos, undefined, "an inline checklist does not need a snapshot");
  const [last] = await ctx.db.select({ seq: runEvents.seq }).from(runEvents)
    .where(eq(runEvents.runId, thread.run.id)).orderBy(desc(runEvents.seq)).limit(1);
  const afterSeq = last!.seq;
  const output = { type: "message", role: "assistant", text: "More output" };
  await ctx.db.insert(runEvents).values(Array.from({ length: CONVERSATION_EVENTS_PER_RUN }, (_, i) => ({
    runId: thread.run.id, seq: afterSeq + i + 1, type: output.type, payload: output,
  })));
  const long = await conversation();
  assert.equal(long.firstSeq, afterSeq + 1);
  assert.equal(long.earlier, short.earlier + short.events.length);
  assert.equal(long.events.length, CONVERSATION_EVENTS_PER_RUN);
  assert.ok(long.events.every((e: { type: string }) => e.type !== "thread_todos"));
  const older = await app.request(`/api/runs/${thread.run.id}/events/before?seq=${long.firstSeq}`);
  assert.equal(older.status, 200);
  const { events } = await older.json();
  const latestTodo = events.findLast((e: { type: string }) => e.type === "thread_todos");
  assert.ok(latestTodo, "the original update is still available through pagination");
  assert.deepEqual(long.olderTodos.items, [{ text: "Test the change", done: true }]);
  assert.deepEqual(long.olderTodos.items, latestTodo.items);
  assert.ok(long.olderTodos.seq < long.firstSeq);

  const branch = thread.feature.branchName!;
  await ctx.db.insert(featurePullRequests).values([
    { featureId: thread.feature.id, repoUrl: "https://github.com/acme/app", branch, number: 7, url: "https://github.com/acme/app/pull/7" },
    { featureId: thread.feature.id, repoUrl: "https://github.com/acme/docs", branch, number: 3, url: "https://github.com/acme/docs/pull/3" },
  ]);
  type Pull = { number: number; state: string; checks: string | null; mergeable: string | null; title: string; thread: boolean; featureId: string };
  const list = async () => (await (await app.request(`/api/projects/${projectId}/chat/pull-requests`)).json()) as Pull[];
  const listed = await list();
  assert.deepEqual(listed.map((p) => [p.number, p.state, p.title, p.thread]).sort(), [[3, "open", "Ship it", true], [7, "open", "Ship it", true]]);

  const github = (merged: number[]) => ({
    getPullRequest: async (ref: { prNumber: number }) => ({ title: `PR ${ref.prNumber}`, body: null, state: merged.includes(ref.prNumber) ? "closed" : "open", merged: merged.includes(ref.prNumber) }),
    checks: async () => ({ passed: 1, failed: 1, pending: 0 }) as never,
    mergeState: async () => ({ state: "conflicted" }) as never,
  });
  assert.equal(await refreshProjectPullRequests(ctx, projectId, callerRun!.startedBy!, github([7])), true);
  const after = await list();
  assert.deepEqual(after.find((p) => p.number === 7), { ...after.find((p) => p.number === 7), state: "merged", checks: null, title: "PR 7" });
  assert.deepEqual(after.find((p) => p.number === 3), { ...after.find((p) => p.number === 3), state: "open", checks: "failed", mergeable: "conflicted" });
  const status = async () => (await ctx.db.select({ status: features.status }).from(features).where(eq(features.id, thread.feature.id)))[0]!.status;
  assert.notEqual(await status(), "done", "one repository's pull request is still open");

  await ctx.db.update(featurePullRequests).set({ stateCheckedAt: null }).where(eq(featurePullRequests.featureId, thread.feature.id));
  await refreshProjectPullRequests(ctx, projectId, callerRun!.startedBy!, github([7, 3]));
  assert.equal(await status(), "done", "a thread whose pull requests all merged on GitHub is finished");

  // Merged while its agent was mid turn: the refresh lets it be, and the reap's sweep finishes it once the turn is over.
  await ctx.db.update(features).set({ status: "running" }).where(eq(features.id, thread.feature.id));
  await ctx.db.update(featurePullRequests).set({ state: "open", stateCheckedAt: null }).where(eq(featurePullRequests.featureId, thread.feature.id));
  await setStatus("running");
  try {
    ctx.bus.deliverRunTurn(thread.run.id, "working");
    await refreshProjectPullRequests(ctx, projectId, callerRun!.startedBy!, github([7, 3]));
    assert.equal(await status(), "running", "an agent mid turn is not cut off");
    await finishMergedSessions(ctx);
    assert.equal(await status(), "running");
    const board = async () => (await app.request(`/api/projects/${projectId}/board/plain`)).text();
    assert.doesNotMatch(await board(), /^waiting\|/m, "an agent mid turn is working");
    ctx.bus.deliverRunTurn(thread.run.id, "waiting");
    assert.match(await board(), new RegExp(`^waiting\\|${thread.feature.id}$`, "m"), "the board says a held agent waits");
    ctx.bus.deliverRunTurn(thread.run.id, "working");
  } finally {
    await setStatus("succeeded");
  }
  await finishMergedSessions(ctx);
  assert.equal(await status(), "done", "a merged thread whose agent is done is finished by the sweep");

  // A message reopens it, and the agent takes the message.
  const sent = await post(`/api/features/${thread.feature.id}/message`, { text: "One more thing." });
  assert.equal(sent.status, 201, await sent.clone().text());
  assert.notEqual(await status(), "done");
  const [next] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.featureId, thread.feature.id)).orderBy(desc(agentRuns.queuedAt)).limit(1);
  assert.notEqual(next!.id, thread.run.id, "the message started a run");
  await runEnded(next!.id);
});

test("a thread's session gets a reminder only when its commands are missing or outdated", { timeout: 120_000 }, async () => {
  const projectId = await project("Reminders");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello." });
  assert.equal(started.status, 201, await started.clone().text());
  const first = (await started.json()) as { featureId: string; run: { id: string } };
  await runEnded(first.run.id);
  const [coordinator] = await ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, projectId));
  const [callerRun] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, first.run.id));
  const thread = await startThread(ctx, { coordinator: coordinator!, session: (await sessionOf(ctx.db, first.featureId))!, callerRun: callerRun!, title: "Remind", brief: "Do the work." });
  assert.ok(thread.ok);
  await runEnded(thread.run.id);
  const [opened] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, thread.run.id));
  assert.equal(opened!.threadTools, true);
  assert.ok(opened!.cliSessionId, "the fake agent reports a session to resume");
  assert.ok(opened!.threadToolsVersion > 1);

  const followUp = async (text: string) => {
    const before = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, thread.feature.id));
    assert.equal((await post(`/api/features/${thread.feature.id}/message`, { text })).status, 201);
    const next = await until("the follow-up run", async () => {
      const rows = await ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.featureId, thread.feature.id));
      return rows.find((r) => !before.some((b) => b.id === r.id));
    });
    await runEnded(next.id);
    const [row] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, next.id));
    return { run: row!, prompt: await lastPrompt(thread.feature.id) };
  };
  const resumed = await followUp("Keep going.");
  assert.equal(resumed.run.cliSessionId, opened!.cliSessionId);
  assert.doesNotMatch(resumed.prompt, /BENTO_PROJECT_URL/, "a session that has its commands is not told them again");
  assert.match(resumed.prompt, /run your open_pull_request command, and again after each later commit/, "but every resumed turn says who publishes");
  assert.equal(resumed.run.threadTools, true);

  // A pre-upgrade run knew the old commands but not update_todos.
  await ctx.db.update(agentRuns).set({ threadToolsVersion: 0 }).where(eq(agentRuns.id, resumed.run.id));
  const reminded = await followUp("And more.");
  assert.match(reminded.prompt, /BENTO_PROJECT_URL\/open_pull_request/);
  assert.match(reminded.prompt, /BENTO_PROJECT_URL\/tell_coordinator/);
  assert.match(reminded.prompt, /BENTO_PROJECT_URL\/update_todos/);
  assert.equal(reminded.run.threadToolsVersion, opened!.threadToolsVersion);
  const afterUpgrade = await followUp("Carry on.");
  assert.equal(afterUpgrade.run.cliSessionId, opened!.cliSessionId);
  assert.doesNotMatch(afterUpgrade.prompt, /BENTO_PROJECT_URL\/update_todos/);

  await ctx.db.update(agentRuns).set({ threadTools: false, threadToolsVersion: 0 }).where(eq(agentRuns.id, afterUpgrade.run.id));
  const afterUnreachable = await followUp("Finish up.");
  assert.match(afterUnreachable.prompt, /BENTO_PROJECT_URL\/update_todos/);
});

test("a plain session's run reaches only its own pull request command", { timeout: 120_000 }, async () => {
  const projectId = await project("Tools");
  const call = (token: string, tool = "list_threads") =>
    fetch(`${serverUrl}/api/project-tools/${tool}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal((await call("bmg_nothing")).status, 404);
  assert.equal((await fetch(`${serverUrl}/api/project-tools/list_threads`, { method: "POST" })).status, 404);

  // A session's grant opens its own pull request and nothing of a coordinator's.
  const session = await post(`/api/projects/${projectId}/sessions`, { cli: "fake", model: "fake-1", prompt: "SPAWN_THREAD from a plain session" });
  assert.equal(session.status, 201, await session.clone().text());
  const { run: sessionRun } = (await session.json()) as { run: { id: string } };
  assert.equal(await runEnded(sessionRun.id), "succeeded");
  const cards = await ctx.db.select({ id: features.id }).from(features).where(eq(features.projectId, projectId));
  assert.equal(cards.length, 1, "a session cannot start a thread");
  assert.match(await lastPrompt(cards[0]!.id), /BENTO_PROJECT_URL\/open_pull_request/, "a session outside a workstream is given the publishing command");
  assert.doesNotMatch(await lastPrompt(cards[0]!.id), /BENTO_PROJECT_URL\/update_todos/);

  await ctx.db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, sessionRun.id));
  const token = await mintRunGrant(ctx, { runId: sessionRun.id, organizationId: null, actingUserId: null, serverIds: [], ttlMs: 60_000 });
  for (const tool of ["list_threads", "read_memory", "start_thread", "tell_coordinator"]) {
    const answer = await call(token, tool);
    assert.equal(answer.status, 200);
    assert.match(await answer.text(), /Unknown command\. The commands are open_pull_request, save_skill and check_view\./, `${tool} is not a plain session's`);
  }
  assert.equal((await call(token, "update_todos")).status, 404);
  assert.match(await (await call(token, "open_pull_request")).text(), /No pull request was opened/);
  await ctx.db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, sessionRun.id));
});

test("the chat is open without beta features", async () => {
  const projectId = await project("Open");
  assert.ok(!ctx.env.BENTO_BETA_FEATURES);
  assert.equal((await app.request(`/api/projects/${projectId}/chat`)).status, 200);
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  const started = await post(`/api/projects/${projectId}/chat/start`, { prompt: "hi" });
  assert.equal(started.status, 201, await started.clone().text());
  await runEnded(((await started.json()) as { run: { id: string } }).run.id);
});

test("the pull request template is Bento's until someone writes their own, and empty puts it back", async () => {
  const read = async () => (await (await app.request("/api/github/settings")).json()) as { pullRequestTemplate: string; defaultPullRequestTemplate: string };
  const first = await read();
  assert.equal(first.pullRequestTemplate, first.defaultPullRequestTemplate);
  assert.match(first.pullRequestTemplate, /How can we test the changes\?/);

  const saved = await post("/api/github/settings", { pullRequestTemplate: "## Summary\n\n## Risk\n" }, "PATCH");
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(((await saved.json()) as { pullRequestTemplate: string }).pullRequestTemplate, "## Summary\n\n## Risk");
  assert.equal((await read()).pullRequestTemplate, "## Summary\n\n## Risk");

  await post("/api/github/settings", { pullRequestTemplate: null }, "PATCH");
  assert.equal((await read()).pullRequestTemplate, first.defaultPullRequestTemplate);
});

test("/agent-<name> starts a thread on that agent in a chat, and hands a session to it", { timeout: 120_000 }, async () => {
  const projectId = await project("Named agents");
  await post(`/api/projects/${projectId}/chat`, { coordinator: { cli: "fake", model: "fake-coordinator" } }, "PATCH");
  const opened = await post(`/api/projects/${projectId}/chat/start`, { prompt: "Hello" });
  assert.equal(opened.status, 201, await opened.clone().text());
  const chatStart = (await opened.json()) as { featureId: string; run: { id: string } };
  await runEnded(chatStart.run.id);
  const session = await sessionOf(ctx.db, chatStart.featureId);

  const saved = async (name: string, model: string, skill: string) => {
    const res = await post("/api/profiles", { name, cli: "fake", model, skill });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { id: string }).id;
  };
  const reviewer = await saved("Reviewer", "fake-review", "Review closely.");
  const twin = await saved("Terse reviewer", "fake-review", "Be terse.");

  // In a chat: a thread on the named agent, the chat's own, with the message as its brief.
  const unknown = await post(`/api/projects/${projectId}/chat/threads`, { session: session!.id, agentProfileId: crypto.randomUUID(), prompt: "Look" });
  assert.equal(unknown.status, 400);
  const asked = await post(`/api/projects/${projectId}/chat/threads`, { session: session!.id, agentProfileId: reviewer, prompt: "Review the login change" });
  assert.equal(asked.status, 201, await asked.clone().text());
  const thread = (await asked.json()) as { featureId: string; run: { id: string; agentProfileId: string } };
  assert.equal(thread.run.agentProfileId, reviewer);
  const [threadCard] = await ctx.db.select().from(features).where(eq(features.id, thread.featureId));
  assert.equal(threadCard?.projectSessionId, session!.id);
  assert.match(threadCard!.description, /Review the login change/);
  await runEnded(thread.run.id);
  assert.match(await lastPrompt(thread.featureId), /Review closely\./);

  // A new workstream that opens with the command: the chat starts, and the named agent takes the brief as a thread.
  const bare = await post(`/api/projects/${projectId}/chat/start`, { prompt: "/agent-reviewer", agentProfileId: reviewer });
  assert.equal(bare.status, 400);
  assert.match(((await bare.json()) as { error: string }).error, /What should Reviewer work on/);
  const fresh = await post(`/api/projects/${projectId}/chat/start`, { prompt: "/agent-reviewer Investigate the slow login", agentProfileId: reviewer });
  assert.equal(fresh.status, 201, await fresh.clone().text());
  const freshStart = (await fresh.json()) as { featureId: string; run: { id: string }; thread: { featureId?: string; error?: string } };
  assert.ok(freshStart.thread.featureId, freshStart.thread.error);
  const [freshThread] = await ctx.db.select().from(features).where(eq(features.id, freshStart.thread.featureId!));
  assert.equal(freshThread?.projectSessionId, (await sessionOf(ctx.db, freshStart.featureId))!.id);
  assert.match(freshThread!.description, /Investigate the slow login/);
  const [freshChat] = await ctx.db.select().from(features).where(eq(features.id, freshStart.featureId));
  assert.equal(freshChat?.title, "Investigate the slow login");
  const [coordinatorRun] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, freshStart.run.id));
  assert.equal(coordinatorRun?.prompt, "/agent-reviewer Investigate the slow login", "the chat shows what the person typed");
  await runEnded(freshStart.run.id);

  // A thread that cannot start takes the new chat with it, so no coordinator is told of a thread that is not there.
  const absent = await saved("Absent", "fake-review", "Never runs.");
  await ctx.db.update(agentProfiles).set({ cli: "codex", model: "gpt-5.5" }).where(eq(agentProfiles.id, absent));
  const chatsBefore = (await ctx.db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId))).length;
  const refused = await post(`/api/projects/${projectId}/chat/start`, { prompt: "/agent-absent Look at the login", agentProfileId: absent });
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal((await ctx.db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId))).length, chatsBefore);

  // In a session: the named agent answers from then on.
  const begun = await post(`/api/projects/${projectId}/sessions`, { cli: "fake", model: "fake-1", prompt: "Find the login flow" });
  assert.equal(begun.status, 201, await begun.clone().text());
  const conversation = (await begun.json()) as { featureId: string; run: { id: string } };
  await runEnded(conversation.run.id);

  const message = (body: object) => post(`/api/features/${conversation.featureId}/message`, body);
  assert.equal((await message({ text: "hi", agentProfileId: crypto.randomUUID() })).status, 400);

  // Another model cannot continue the session: a fresh one, with the conversation compacted into it.
  const moved = await message({ text: "Review what you found", agentProfileId: reviewer });
  assert.equal(moved.status, 201, await moved.clone().text());
  const movedRun = ((await moved.json()) as { run: { id: string; agentProfileId: string; cliSessionId: string | null } }).run;
  assert.equal(movedRun.agentProfileId, reviewer);
  assert.equal(movedRun.cliSessionId, null);
  await runEnded(movedRun.id);
  const movedPrompt = await lastPrompt(conversation.featureId);
  assert.match(movedPrompt, /Previous conversation on this card, compacted/);
  assert.match(movedPrompt, /Review closely\./);

  // The same tool and model keep the session, and hear the new agent's instructions.
  const [after] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, movedRun.id));
  const kept = await message({ text: "Shorter please", agentProfileId: twin });
  assert.equal(kept.status, 201, await kept.clone().text());
  const keptRun = ((await kept.json()) as { run: { id: string; cliSessionId: string | null } }).run;
  assert.equal(keptRun.cliSessionId, after?.cliSessionId);
  await runEnded(keptRun.id);
  assert.match(await lastPrompt(conversation.featureId), /Be terse\./);

  // A later message without a command stays with the agent it was handed to.
  const next = await message({ text: "And the tests?" });
  const nextRun = ((await next.json()) as { run: { id: string; agentProfileId: string } }).run;
  assert.equal(nextRun.agentProfileId, twin);
  await runEnded(nextRun.id);
});

test("a skill an agent suggests is written only when the person saves it, as they reviewed it", { timeout: 120_000 }, async () => {
  const projectId = await project("Skills");
  const suggest = async (prompt: string) => {
    const session = await post(`/api/projects/${projectId}/sessions`, { cli: "fake", model: "fake-1", prompt });
    assert.equal(session.status, 201, await session.clone().text());
    const { featureId, run } = (await session.json()) as { featureId: string; run: { id: string } };
    assert.equal(await runEnded(run.id), "succeeded");
    return { featureId, runId: run.id, url: `/api/features/${featureId}/skill-proposals` };
  };
  const waiting = async (url: string) =>
    (await (await app.request(url)).json()) as { id: string; name: string; description: string; instructions: string; replaces: boolean }[];
  const file = path.join(home, ".agents/skills/release-notes/SKILL.md");

  const first = await suggest("SUGGEST_SKILL from this work");
  assert.match(await lastPrompt(first.featureId), /save_skill" -H/, "a session is told the command");
  const [proposal, ...rest] = await waiting(first.url);
  assert.ok(proposal);
  assert.equal(rest.length, 0);
  assert.equal(proposal.replaces, false);
  await assert.rejects(access(file), "nothing is written before the person saves");
  const said = await ctx.db.select({ payload: runEvents.payload }).from(runEvents).where(eq(runEvents.runId, first.runId));
  assert.ok(said.some((e) => (e.payload as { text?: string }).text === "Suggested a skill: release-notes"));

  const other = await suggest("plain work");
  assert.equal((await post(`${other.url}/${proposal.id}/save`, proposal)).status, 404, "a suggestion belongs to its own conversation");
  const saved = await post(`${first.url}/${proposal.id}/save`, { ...proposal, instructions: "Edited by the person." });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.match(await readFile(file, "utf8"), /Edited by the person\.\n$/);
  assert.deepEqual(await waiting(first.url), []);
  assert.equal((await post(`${first.url}/${proposal.id}/save`, proposal)).status, 404, "one suggestion saves once");

  // The same name again replaces the skill, unless its file changed after the suggestion.
  const second = await suggest("SUGGEST_SKILL again");
  const [change] = await waiting(second.url);
  assert.equal(change!.replaces, true);
  await writeFile(file, "---\nname: release-notes\ndescription: mine\n---\nMine.\n");
  const refused = await post(`${second.url}/${change!.id}/save`, change);
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /suggest it again/);
  assert.match(await readFile(file, "utf8"), /Mine\./);
  assert.equal((await waiting(second.url)).length, 1, "a refused save keeps the suggestion");
  assert.equal((await post(`${second.url}/${change!.id}/dismiss`, {})).status, 200);
  assert.deepEqual(await waiting(second.url), []);

  // A skill only Claude Code has is replaced where it is.
  const claudeFile = path.join(home, ".claude/skills/release-notes/SKILL.md");
  await rm(path.dirname(claudeFile));
  await rename(path.dirname(file), path.dirname(claudeFile));
  const third = await suggest("SUGGEST_SKILL again");
  const [inClaude] = await waiting(third.url);
  assert.equal((await post(`${third.url}/${inClaude!.id}/save`, { ...inClaude, instructions: "For Claude." })).status, 200);
  assert.match(await readFile(claudeFile, "utf8"), /For Claude\.\n$/);
  await assert.rejects(access(file));

  // Two different skills of that name: a suggestion cannot say which it replaces.
  await mkdir(path.dirname(file));
  await writeFile(file, "---\nname: release-notes\ndescription: mine\n---\nMine.\n");
  assert.deepEqual(await waiting((await suggest("SUGGEST_SKILL again")).url), []);
});
