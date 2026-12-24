import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, asc, eq } from "drizzle-orm";
import { agentRuns, createDb, createPool, featurePullRequests, features, repositories, runEvents, runMigrations } from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import PgBoss from "pg-boss";
import pg from "pg";
import { createApp } from "../app.js";
import { DiskArtifactStore } from "../artifact-store.js";
import { ensureLocalUser, type AppContext } from "../context.js";
import { loadEnv } from "../env.js";
import { EventBus } from "../events.js";
import { SecretBox } from "../secrets.js";
import { finishMergedSessions } from "./project-pulls.js";
import { takeFollowUpBranch } from "./follow-up-branch.js";
import { publishCard } from "./publish-card.js";
import { registerJobs } from "./run-executor.js";
import { ownershipOf } from "./run-ownership.js";
import { singleDriver } from "./sandbox-driver.js";

/** A session whose pull request merged, driven through the message route and real worktrees. */
const run = promisify(execFile);
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "follow_up_branch_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let repoDir: string;

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  repoDir = await mkdtemp(path.join(tmpdir(), "bento-follow-up-repo-"));
  await run("git", ["-C", repoDir, "init", "-b", "main"]);
  await writeFile(path.join(repoDir, "README.md"), "fixture\n");
  await run("git", ["-C", repoDir, "add", "-A"]);
  await run("git", ["-C", repoDir, "-c", "user.email=test@bento.dev", "-c", "user.name=test", "commit", "-qm", "init"]);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-follow-up-data-"));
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
  app = createApp(ctx);
});

after(async () => {
  await ctx.boss.stop({ close: true, timeout: 1000 });
  await ctx.pool.end();
});

const git = async (...args: string[]) =>
  (await run("git", ["-c", "user.email=test@bento.dev", "-c", "user.name=test", ...args])).stdout.trim();

const post = (url: string, body: unknown) =>
  app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function runEnded(id: string): Promise<string> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const [row] = await ctx.db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, id));
    if (!ownershipOf(ctx).owned.has(id) && row && ["succeeded", "failed", "cancelled"].includes(row.status)) return row.status;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`run ${id} did not end`);
}

const cardOf = async (id: string) => (await ctx.db.select().from(features).where(eq(features.id, id)))[0]!;

/** Sends a message, waits for its run, and returns the system lines the run said. */
async function follow(featureId: string, text: string): Promise<string[]> {
  const sent = await post(`/api/features/${featureId}/message`, { text });
  assert.equal(sent.status, 201, await sent.clone().text());
  const { run: started } = (await sent.json()) as { run: { id: string } };
  assert.equal(await runEnded(started.id), "succeeded");
  const events = await ctx.db
    .select({ payload: runEvents.payload })
    .from(runEvents)
    .where(and(eq(runEvents.runId, started.id), eq(runEvents.type, "message")))
    .orderBy(asc(runEvents.seq));
  return events
    .map((event) => event.payload as { role: string; text: string; progress?: boolean })
    .filter((event) => event.role === "system" && !event.progress)
    .map((event) => event.text);
}

test("a merged session takes a new branch only once an answer changes files", { timeout: 120_000 }, async () => {
  const created = await post("/api/projects", { name: "Follow up", localPath: repoDir });
  assert.equal(created.status, 201, await created.clone().text());
  const { id: projectId } = (await created.json()) as { id: string };
  const session = await post(`/api/projects/${projectId}/sessions`, { prompt: "Write the file", cli: "fake", model: "fake-1" });
  assert.equal(session.status, 201, await session.clone().text());
  const [first] = await ctx.db.select().from(agentRuns);
  assert.equal(await runEnded(first!.id), "succeeded");
  const featureId = first!.featureId!;
  const shipped = (await cardOf(featureId)).branchName!;
  const [repo] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, projectId));
  const worktree = ctx.worktrees.worktreePath(featureId, repo!.name);

  // The merge. The fake agent writes the same file every time, so on this base it changes nothing.
  await git("-C", repoDir, "merge", "--squash", shipped);
  await git("-C", repoDir, "commit", "-qm", "Ship it");
  await ctx.db.update(repositories).set({ repoUrl: "https://github.com/acme/app" }).where(eq(repositories.id, repo!.id));
  await ctx.db.insert(featurePullRequests).values({
    featureId,
    repoUrl: "https://github.com/acme/app",
    branch: shipped,
    number: 7,
    url: "https://github.com/acme/app/pull/7",
    state: "merged",
  });
  await ctx.db.update(features).set({ prNumber: 7 }).where(eq(features.id, featureId));

  assert.deepEqual(await follow(featureId, "What did that do?"), [], "a question says nothing about branches");
  let card = await cardOf(featureId);
  assert.deepEqual([card.branchName, card.prNumber, card.followUpBranch], [shipped, 7, `${shipped}-2`]);
  assert.equal(await git("-C", worktree, "rev-parse", "HEAD"), await git("-C", repoDir, "rev-parse", "main"), "it was answered from the merged code");

  await finishMergedSessions(ctx);
  assert.notEqual((await cardOf(featureId)).status, "done", "the merge does not end a conversation that went on after it");

  // The base moves on, and drops the file, so the next answer has a change to commit.
  await git("-C", repoDir, "rm", "-q", ".bento-fake-output");
  await git("-C", repoDir, "commit", "-qm", "Drop it");
  assert.deepEqual(await follow(featureId, "Put it back."), [
    `Pull request #7 merged, so these changes are on a new branch, ${shipped}-2. The next publish opens a new pull request.`,
  ]);
  card = await cardOf(featureId);
  assert.deepEqual([card.branchName, card.prNumber, card.followUpBranch], [`${shipped}-2`, null, null]);
  assert.equal(await git("-C", worktree, "rev-parse", "--abbrev-ref", "HEAD"), `${shipped}-2`);
  assert.equal(await git("-C", worktree, "rev-parse", "HEAD~1"), await git("-C", repoDir, "rev-parse", "main"), "cut from the base as it is now");

  assert.deepEqual(await follow(featureId, "Thanks."), [], "said once");
  assert.equal((await cardOf(featureId)).branchName, `${shipped}-2`);
});

test("work a cancelled run left is found, and publishing with none is refused", { timeout: 120_000 }, async () => {
  const [card] = await ctx.db.select().from(features);
  const branch = card!.branchName!;
  const [repo] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, card!.projectId));
  const worktree = ctx.worktrees.worktreePath(card!.id, repo!.name);
  const token = await post("/api/secrets", { name: "GITHUB_TOKEN", value: "ghp_test" });
  assert.ok(token.ok, await token.clone().text());

  await git("-C", repoDir, "merge", "--squash", branch);
  await git("-C", repoDir, "commit", "-qm", "Ship it again");
  await ctx.db.insert(featurePullRequests).values({
    featureId: card!.id,
    repoUrl: "https://github.com/acme/app",
    branch,
    number: 8,
    url: "https://github.com/acme/app/pull/8",
    state: "merged",
  });
  await follow(card!.id, "Anything left?");
  const next = (await cardOf(card!.id)).followUpBranch!;
  assert.match(next, /-3$/);

  await writeFile(path.join(worktree, "scratch.txt"), "left lying around\n");
  const refused = await post(`/api/features/${card!.id}/publish`, {});
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /already merged and nothing has been committed since/);
  assert.equal((await cardOf(card!.id)).branchName, branch);

  // As a run cut off before its end leaves it.
  await writeFile(path.join(worktree, "README.md"), "edited\n");
  assert.deepEqual(await follow(card!.id, "Go on."), [
    `Pull request #8 merged, so these changes are on a new branch, ${next}. The next publish opens a new pull request.`,
  ]);
  assert.equal((await cardOf(card!.id)).branchName, next);
});

test("the merged branch's own commits are not follow-up work", async () => {
  const [card] = await ctx.db.select().from(features);
  const [repo] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, card!.projectId));
  const worktree = ctx.worktrees.worktreePath(card!.id, repo!.name);
  await git("-C", worktree, "commit", "--allow-empty", "-qam", "Shipped by a squash merge");
  const waiting = `${card!.branchName}-next`;
  await ctx.db.update(features).set({ followUpBranch: waiting }).where(eq(features.id, card!.id));

  // As a run that failed before its checkout moved leaves it.
  const taken = await takeFollowUpBranch(ctx, ctx.db, { featureId: card!.id, driver: ctx.drivers.default, repositories: [repo!] });
  assert.equal(taken, null);
  assert.equal((await cardOf(card!.id)).followUpBranch, waiting);
});

test("a publish inside a request's transaction leaves the card free for the push to record", async () => {
  const [card] = await ctx.db.select().from(features);
  const [repo] = await ctx.db.select().from(repositories).where(eq(repositories.projectId, card!.projectId));
  // No remote, so the publish stops before it reaches GitHub.
  await ctx.db.update(repositories).set({ repoUrl: "" }).where(eq(repositories.id, repo!.id));
  await git("-C", ctx.worktrees.worktreePath(card!.id, repo!.name), "checkout", "-qb", card!.followUpBranch!);
  await ctx.db.transaction(async (tx) => {
    await publishCard(ctx, tx as never, card!, ctx.userId, () => {});
    assert.equal((await cardOf(card!.id)).branchName, card!.followUpBranch);
  });
});
