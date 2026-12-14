import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { eq } from "drizzle-orm";
import {
  agentRuns,
  createDb,
  createPool,
  runMigrations,
  sandboxes,
  swarmLandings,
  swarmTaskEvents,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import { LocalProcessDriver, SandboxImageLost, WorktreeManager, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import { singleDriver } from "../sandbox-driver.js";
import type { AppContext } from "../../context.js";
import { EventBus, type BoardEvent } from "../../events.js";
import { loadEnv } from "../../env.js";
import { taskTrailer, workerBranchName } from "./branches.js";
import { tickSwarm } from "./coordinator.js";
import { commitsForTask } from "./landing-git.js";
import { performLanding } from "./landing.js";
import { hibernateSandbox } from "../hibernate-sandbox.js";
import { swarmTaskWorkspaceKey, swarmWorkspaceKey } from "./sandbox.js";

/** The merge queue's rows after a landing. landing-git.test.ts proves the git. */
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "swarm_landing_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const PROJECT = "11111111-1111-1111-1111-111111111111";
const PROFILE = "22222222-2222-2222-2222-222222222222";

const exec = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], { env: { ...process.env, ...IDENTITY } });
  return stdout.trim();
}

let pool: ReturnType<typeof createPool>;
let db: Db;
let ctx: AppContext;
let emitted: BoardEvent[];
let queued: { queue: string; data: Record<string, unknown> }[];
let dataDir: string;
let repoPath: string;

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  pool = createPool(testUrl);
  db = createDb(pool);
  await pool.query(`insert into identity."user" (id,name,email) values ('u1','U','u@x.test')`);
  await pool.query(
    `insert into projects (id,owner_id,organization_id,name,default_branch) values ($1,'u1',null,'P','main')`,
    [PROJECT],
  );
  await pool.query(
    `insert into agent_profiles (id,owner_id,organization_id,name,cli,model) values ($1,'u1',null,'A','fake','fake-1')`,
    [PROFILE],
  );

  dataDir = await mkdtemp(path.join(tmpdir(), "bento-landing-e2e-"));
  repoPath = path.join(dataDir, "source");
  await exec("git", ["init", "--quiet", "-b", "main", repoPath]);
  await writeFile(path.join(repoPath, "shared.txt"), "one\ntwo\nthree\n");
  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "--quiet", "-m", "base"]);
  await pool.query(
    `insert into repositories (project_id,name,local_path,default_branch,position) values ($1,'app',$2,'main',0)`,
    [PROJECT, repoPath],
  );

  const bus = new EventBus();
  emitted = [];
  queued = [];
  ctx = {
    env: loadEnv({ BENTO_MODE: "local", DATABASE_URL: testUrl } as NodeJS.ProcessEnv),
    db,
    pool,
    bus,
    userId: "u1",
    worktrees: new WorktreeManager(dataDir),
    // Only the workspace is read, to refuse a driver with in-machine
    // checkouts.
    drivers: singleDriver({ provider: "docker", workspace: "host" } as unknown as SandboxDriver),
    boss: {
      send: async (queue: string, data: unknown) => {
        queued.push({ queue, data: data as Record<string, unknown> });
        return "job";
      },
      work: async () => "worker",
      offWork: async () => {},
      notifyWorker: () => {},
    },
    runWorkers: [],
  } as unknown as AppContext;
  bus.onBoardEvent(PROJECT, (event) => emitted.push(event));
});

after(async () => {
  await pool?.end();
  await rm(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await pool.query("delete from swarms");
  emitted.length = 0;
  queued.length = 0;
});

/**
 * A swarm, one leaf, and a landing row at the front of the queue, built
 * through the executor's WorktreeManager so the paths are a real run's.
 */
async function swarmWithLeaf(slug: string) {
  const [swarm] = await db
    .insert(swarms)
    .values({ projectId: PROJECT, slug, title: "S", plannerProfileId: PROFILE, workerProfileId: PROFILE, workerIsolation: "worktree", status: "running", branchName: `swarm/${slug}` })
    .returning();
  await git(repoPath, ["branch", `swarm/${slug}`, "main"]);
  const swarmTree = ctx.worktrees.worktreePath(swarmWorkspaceKey(swarm!.id), "app");
  await mkdir(path.dirname(swarmTree), { recursive: true });
  await git(repoPath, ["worktree", "add", "--quiet", swarmTree, `swarm/${slug}`]);

  const [task] = await db
    .insert(swarmTasks)
    .values({
      swarmId: swarm!.id,
      title: "Add the empty cart state",
      status: "working",
      report: "did it",
      // Accepted and told: the queue drops a row whose leaf is not accepted.
      flags: { accepted: true, plannerToldAt: "2026-01-01T00:00:00.000Z" },
    })
    .returning();
  const branch = workerBranchName(`swarm/${slug}`, task!.id);
  await db.update(swarmTasks).set({ branchName: branch }).where(eq(swarmTasks.id, task!.id));
  await git(repoPath, ["branch", branch, `swarm/${slug}`]);
  const workerTree = ctx.worktrees.worktreePath(swarmTaskWorkspaceKey(swarm!.id, task!.id), "app");
  await mkdir(path.dirname(workerTree), { recursive: true });
  await git(repoPath, ["worktree", "add", "--quiet", workerTree, branch]);

  return { swarm: swarm!, task: { ...task!, branchName: branch }, swarmTree, workerTree, branch };
}

async function queueLanding(swarmId: string, taskId: string, branch: string, position = 0) {
  const [row] = await db
    .insert(swarmLandings)
    .values({ swarmId, taskId, branchName: branch, position, status: "landing", attempt: 1 })
    .returning();
  return row!;
}

async function commitIn(tree: string, taskId: string, file: string, contents: string, subject = "work") {
  await writeFile(path.join(tree, file), contents);
  await git(tree, ["add", "."]);
  await git(tree, ["commit", "--quiet", "-m", `${subject}\n\n${taskTrailer(taskId)}`]);
}

const landingRow = async (id: string) =>
  (await db.select().from(swarmLandings).where(eq(swarmLandings.id, id)))[0];
const taskRow = async (id: string) => (await db.select().from(swarmTasks).where(eq(swarmTasks.id, id)))[0];

/** The latch that decides whether a leaf's news ever reaches a planner. */
const plannerToldAt = (task: typeof swarmTasks.$inferSelect) =>
  (task.flags as { plannerToldAt?: string }).plannerToldAt;

/**
 * Marks a leaf as told, as every leaf is when a landing fails. Otherwise a
 * test passes whether or not the failure path clears the latch.
 */
async function alreadyTold(taskId: string): Promise<void> {
  const row = await taskRow(taskId);
  await db
    .update(swarmTasks)
    .set({ flags: { ...row!.flags, plannerToldAt: "2026-01-01T00:00:00.000Z" } })
    .where(eq(swarmTasks.id, taskId));
}

async function gitDirOf(tree: string): Promise<string> {
  return git(tree, ["rev-parse", "--absolute-git-dir"]);
}

test("a leaf that lands is done, its branch is on the swarm's, and its machine is asked for", async () => {
  const fx = await swarmWithLeaf("clean");
  await commitIn(fx.workerTree, fx.task.id, "a.txt", "from a\n", "add a");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "landed");
  assert.deepEqual(result?.landed, ["app"]);

  assert.equal((await landingRow(landing.id))!.status, "landed");
  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "done", "the landing finishes the leaf, not the planner's acceptance");
  assert.ok(task!.endedAt);

  // The branch moved, and the trailer attributes the commit to the leaf.
  assert.equal(await git(fx.swarmTree, ["show", "HEAD:a.txt"]), "from a");
  const commits = await commitsForTask(repoPath, `swarm/clean`, fx.task.id);
  assert.equal(commits.length, 1);

  // The leaf's machine is queued for reaping by its own task id.
  assert.ok(
    queued.some((job) => job.queue === "sandbox.reap" && job.data.swarmTaskId === fx.task.id),
    "the worker's sandbox is asked for the moment its branch lands",
  );
  assert.ok(queued.some((job) => job.queue === "swarm.tick"));
});

test("running the same landing twice leaves one landing, which is what a restart does", async () => {
  const fx = await swarmWithLeaf("twice");
  await commitIn(fx.workerTree, fx.task.id, "b.txt", "from b\n", "add b");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const first = await performLanding(ctx, landing.id);
  assert.equal(first?.status, "landed");
  const head = await git(fx.swarmTree, ["rev-parse", "HEAD"]);

  /** A redelivered job (pg-boss delivers at least once) reads the row and stops. */
  const second = await performLanding(ctx, landing.id);
  assert.equal(second, null, "a landing that is over is not performed again");
  assert.equal(await git(fx.swarmTree, ["rev-parse", "HEAD"]), head);

  /** A crash after the fast forward: a re-run finishes the row, nothing twice. */
  await db.update(swarmLandings).set({ status: "landing" }).where(eq(swarmLandings.id, landing.id));
  const third = await performLanding(ctx, landing.id);
  assert.equal(third?.status, "landed", "the crashed landing completes");
  assert.equal(await git(fx.swarmTree, ["rev-parse", "HEAD"]), head, "and nothing was applied twice");
  assert.equal((await commitsForTask(repoPath, "swarm/twice", fx.task.id)).length, 1);
});

test("a conflict holds the queue, switches the leaf to merge, and has one resolver put on it", async () => {
  const fx = await swarmWithLeaf("conflict");

  // Another leaf already landed a change to the same lines.
  await commitIn(fx.swarmTree, "00000000-0000-0000-0000-000000000000", "shared.txt", "one\nFROM OTHER\nthree\n", "other leaf");
  await commitIn(fx.workerTree, fx.task.id, "shared.txt", "one\nFROM MINE\nthree\n", "my leaf");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "conflicted");

  const row = await landingRow(landing.id);
  assert.equal(row!.status, "conflicted", "which holds the queue: nothing may overtake a conflict");
  assert.match(row!.error ?? "", /conflict/i);

  const task = await taskRow(fx.task.id);
  assert.equal(task!.attention, "conflict");
  assert.equal(
    (task!.flags as { landPolicy?: string }).landPolicy,
    "merge",
    "the resolver puts the swarm's branch inside this branch, so the next landing is a merge",
  );

  /** The tick starts the resolver, because a start can be refused and retried. */
  assert.ok(queued.some((job) => job.queue === "swarm.tick" && job.data.swarmId === fx.swarm.id));
  const ticked = await tickSwarm(ctx, fx.swarm.id);
  assert.equal(ticked?.resolverRunIds.length, 1, "one agent, on the conflict the queue is held by");
  const resolverRunId = ticked!.resolverRunIds[0]!;
  assert.equal((await landingRow(landing.id))!.resolverRunId, resolverRunId);

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, resolverRunId));
  assert.equal(run!.role, "resolver");
  assert.equal(run!.swarmTaskId, fx.task.id);
  assert.ok(
    queued.some((job) => job.queue === "run.execute" && job.data.runId === resolverRunId),
    "and handed to the queue, because a run row with no job never starts",
  );

  // A second tick finds the resolver working and starts no other.
  const again = await tickSwarm(ctx, fx.swarm.id);
  assert.deepEqual(again?.resolverRunIds, []);
  assert.equal((await landingRow(landing.id))!.resolverRunId, resolverRunId);
});

test("a leaf whose resolver did not help fails, and the planner is actually told", async () => {
  const fx = await swarmWithLeaf("giveup");
  await commitIn(fx.swarmTree, "00000000-0000-0000-0000-000000000000", "shared.txt", "one\nOTHER\nthree\n", "other leaf");
  await commitIn(fx.workerTree, fx.task.id, "shared.txt", "one\nMINE\nthree\n", "my leaf");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  await alreadyTold(fx.task.id);

  await performLanding(ctx, landing.id);
  /** The whole loop: a resolver that reconciles nothing, a requeue, a final failure. */
  const started = await tickSwarm(ctx, fx.swarm.id);
  const resolverRunId = started!.resolverRunIds[0]!;
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, resolverRunId));
  const promoted = await tickSwarm(ctx, fx.swarm.id);
  assert.equal(promoted?.landingId, landing.id);
  assert.equal(promoted?.landingPromoted, true, "the reconciled branch is tried again");
  const second = await performLanding(ctx, landing.id);

  assert.equal(second?.status, "failed");
  assert.equal((await landingRow(landing.id))!.status, "failed");
  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "failed", "a failed leaf is what puts it in front of the planner");
  assert.equal(task!.attention, "conflict");
  /** The latch is cleared, or no wake would carry this failure to the planner. */
  assert.equal(plannerToldAt(task!), undefined, "the latch is cleared by the write that failed the leaf");
  const woken = await tickSwarm(ctx, fx.swarm.id);
  assert.ok(woken?.plannerRunId, "and the next tick really does wake the planner about it");
});

test("a landing for work somebody withdrew is cancelled rather than applied", async () => {
  const fx = await swarmWithLeaf("withdrawn");
  await commitIn(fx.workerTree, fx.task.id, "c.txt", "from c\n", "add c");
  await db.update(swarmTasks).set({ status: "cancelled" }).where(eq(swarmTasks.id, fx.task.id));
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const head = await git(fx.swarmTree, ["rev-parse", "HEAD"]);

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "cancelled");
  assert.equal(await git(fx.swarmTree, ["rev-parse", "HEAD"]), head, "nothing of a withdrawn leaf reaches the branch");
  // And its machine goes, because its branch will never land.
  assert.ok(
    queued.some((job) => job.queue === "sandbox.reap" && job.data.swarmTaskId === fx.task.id),
    "a withdrawn leaf's sandbox is asked for too",
  );
});

test("a worker that committed nothing lands as done with no commits", async () => {
  const fx = await swarmWithLeaf("empty");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "landed");
  assert.deepEqual(result?.landed, [], "no repository moved");
  assert.equal((await taskRow(fx.task.id))!.status, "done");
});

test("a deployment whose driver holds the checkouts in sandboxes lands through bundles", async () => {
  const fx = await swarmWithLeaf("sprite");
  await commitIn(fx.workerTree, fx.task.id, "e.txt", "from e\n", "add e");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const before = await git(fx.swarmTree, ["rev-parse", "HEAD"]);

  const [swarmSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "sprite",
      externalId: `sprite-swarm-${fx.swarm.id}`,
      status: "ready",
      workdir: "/workspace",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: swarmSandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  await db.insert(sandboxes).values({
    projectId: PROJECT,
    swarmId: fx.swarm.id,
    swarmTaskId: fx.task.id,
    provider: "sprite",
    externalId: `sprite-worker-${fx.task.id}`,
    status: "ready",
    workdir: "/workspace",
  });

  const original = ctx.drivers;
  const trees = new Map([
    [`sprite-swarm-${fx.swarm.id}`, fx.swarmTree],
    [`sprite-worker-${fx.task.id}`, fx.workerTree],
  ]);
  ctx.drivers = singleDriver({
    provider: "sprite",
    workspace: "clone",
    async exportRepository(handle, _name, baseBranch, options) {
      assert.equal(options?.selfContained, true, "remote landing snapshots must carry their own prerequisite objects");
      const tree = trees.get(handle.externalId)!;
      const baseSha = await git(tree, ["merge-base", baseBranch, "HEAD"]);
      const headSha = await git(tree, ["rev-parse", "HEAD"]);
      const file = path.join(dataDir, `${handle.externalId}.bundle`);
      await git(tree, ["bundle", "create", file, "HEAD"]);
      return { baseSha, headSha, data: await readFile(file) };
    },
    async importRepository(handle, _name, bundle, options) {
      const tree = trees.get(handle.externalId)!;
      assert.equal(await git(tree, ["symbolic-ref", "--short", "HEAD"]), options.branch);
      const actual = await git(tree, ["rev-parse", "HEAD"]);
      if (actual !== options.expectedHeadSha) {
        return { ok: false as const, reason: "moved" as const, detail: "the branch moved" };
      }
      const file = path.join(dataDir, `import-${fx.swarm.id}.bundle`);
      await writeFile(file, bundle.data);
      await git(tree, ["fetch", "--quiet", file, "+HEAD:refs/bento/test-landing"]);
      await git(tree, ["merge", "--ff-only", "refs/bento/test-landing"]);
      return { ok: true as const, headSha: await git(tree, ["rev-parse", "HEAD"]) };
    },
    async *exec() {
      yield { kind: "exit" as const, exitCode: 0 };
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as SandboxDriver);
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "landed");
    assert.deepEqual(result?.landed, ["app"]);

    const after = await git(fx.swarmTree, ["rev-parse", "HEAD"]);
    assert.notEqual(after, before);
    assert.equal(await git(fx.swarmTree, ["show", "HEAD:e.txt"]), "from e");

    // Crash window: the branch moved but the row did not, so the retry sees
    // the patch present and completes without another commit.
    await db.update(swarmLandings).set({ status: "landing" }).where(eq(swarmLandings.id, landing.id));
    const retried = await performLanding(ctx, landing.id);
    assert.equal(retried?.status, "landed");
    assert.equal(await git(fx.swarmTree, ["rev-parse", "HEAD"]), after);
  } finally {
    ctx.drivers = original;
  }
});

test("a worker made on Modal lands onto a swarm on a sprite", async () => {
  /** A Modal worker under a sprite swarm: each export uses its own driver. */
  const fx = await swarmWithLeaf("modal-under-sprite");
  await commitIn(fx.workerTree, fx.task.id, "m.txt", "from modal\n", "add m");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const before = await git(fx.swarmTree, ["rev-parse", "HEAD"]);

  const [swarmSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "sprite",
      externalId: `sprite-swarm-${fx.swarm.id}`,
      status: "ready",
      workdir: "/workspace",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: swarmSandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  await db.insert(sandboxes).values({
    projectId: PROJECT,
    swarmId: fx.swarm.id,
    swarmTaskId: fx.task.id,
    provider: "modal",
    externalId: `modal-worker-${fx.task.id}`,
    status: "ready",
    workdir: "/workspace",
  });

  const exported: string[] = [];
  const exportFrom = (provider: string, tree: string) =>
    async function exportRepository(handle: SandboxHandle, _name: string, baseBranch: string) {
      assert.equal(handle.provider, provider, `the ${provider} driver is asked for its own machine`);
      exported.push(`${provider}:${handle.externalId}`);
      const baseSha = await git(tree, ["merge-base", baseBranch, "HEAD"]);
      const headSha = await git(tree, ["rev-parse", "HEAD"]);
      const file = path.join(dataDir, `${handle.externalId}.bundle`);
      await git(tree, ["bundle", "create", file, "HEAD"]);
      return { baseSha, headSha, data: await readFile(file) };
    };
  const spriteDriver = {
    provider: "sprite",
    workspace: "clone",
    exportRepository: exportFrom("sprite", fx.swarmTree),
    async importRepository(handle: SandboxHandle, _name: string, bundle: { data: Buffer }, options: { branch: string; expectedHeadSha: string }) {
      assert.equal(handle.provider, "sprite", "the reconciled branch goes back into the swarm's own machine");
      const tree = fx.swarmTree;
      assert.equal(await git(tree, ["symbolic-ref", "--short", "HEAD"]), options.branch);
      if ((await git(tree, ["rev-parse", "HEAD"])) !== options.expectedHeadSha) {
        return { ok: false as const, reason: "moved" as const, detail: "the branch moved" };
      }
      const file = path.join(dataDir, `import-modal-${fx.swarm.id}.bundle`);
      await writeFile(file, bundle.data);
      await git(tree, ["fetch", "--quiet", file, "+HEAD:refs/bento/test-landing"]);
      await git(tree, ["merge", "--ff-only", "refs/bento/test-landing"]);
      return { ok: true as const, headSha: await git(tree, ["rev-parse", "HEAD"]) };
    },
    async *exec() {
      yield { kind: "exit" as const, exitCode: 0 };
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver;
  const modalDriver = {
    persistence: { hibernation: "filesystem-snapshot" },
    async hibernate() { throw new Error("unexpected hibernation during landing"); },
    provider: "modal",
    workspace: "clone",
    exportRepository: exportFrom("modal", fx.workerTree),
    async importRepository() {
      throw new Error("a worker's machine is never imported into");
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver;

  const original = ctx.drivers;
  ctx.drivers = {
    default: spriteDriver,
    get: (provider: string) => (provider === "sprite" ? spriteDriver : provider === "modal" ? modalDriver : undefined),
    selectable: () => ["sprite"],
  };
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "landed", result?.detail ?? "");
    assert.deepEqual(result?.landed, ["app"]);
    assert.deepEqual(exported.sort(), [`modal:modal-worker-${fx.task.id}`, `sprite:sprite-swarm-${fx.swarm.id}`]);
    assert.notEqual(await git(fx.swarmTree, ["rev-parse", "HEAD"]), before);
    assert.equal(await git(fx.swarmTree, ["show", "HEAD:m.txt"]), "from modal");
  } finally {
    ctx.drivers = original;
  }
});

test("a landing wakes hibernated machines rather than calling them unavailable", async () => {
  /** A hibernated machine still holds the branch: the landing boots it and lands. */
  const fx = await swarmWithLeaf("hibernated");
  await commitIn(fx.workerTree, fx.task.id, "h.txt", "from a sleeper\n", "add h");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const [swarmSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "modal",
      externalId: `bento-swarm-${fx.swarm.id}`,
      status: "hibernated",
      imageRef: "im-swarm",
      workdir: "/workspace",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: swarmSandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  const [workerSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      swarmTaskId: fx.task.id,
      provider: "modal",
      externalId: `bento-swarm-${fx.swarm.id}-${fx.task.id.slice(0, 8)}`,
      status: "hibernated",
      imageRef: "im-worker",
      workdir: "/workspace",
    })
    .returning();

  const trees = new Map([
    [swarmSandbox!.externalId, fx.swarmTree],
    [workerSandbox!.externalId, fx.workerTree],
  ]);
  const awake = new Set<string>();
  const woken: string[] = [];
  const running = (handle: SandboxHandle) => {
    if (!awake.has(handle.externalId)) throw new Error(`sandbox ${handle.externalId} is not running`);
    return trees.get(handle.externalId)!;
  };
  const modalDriver = {
    persistence: { hibernation: "filesystem-snapshot" },
    async hibernate() { throw new Error("unexpected hibernation during landing"); },
    provider: "modal",
    workspace: "clone",
    async wake(handle: SandboxHandle) {
      if (awake.has(handle.externalId)) return { booted: false };
      woken.push(`${handle.externalId}@${handle.imageRef}`);
      awake.add(handle.externalId);
      return { booted: true };
    },
    async exportRepository(handle: SandboxHandle, _name: string, baseBranch: string) {
      const tree = running(handle);
      const baseSha = await git(tree, ["merge-base", baseBranch, "HEAD"]);
      const headSha = await git(tree, ["rev-parse", "HEAD"]);
      const file = path.join(dataDir, `${handle.externalId}.bundle`);
      await git(tree, ["bundle", "create", file, "HEAD"]);
      return { baseSha, headSha, data: await readFile(file) };
    },
    async importRepository(handle: SandboxHandle, _name: string, bundle: { data: Buffer }, options: { branch: string; expectedHeadSha: string }) {
      const tree = running(handle);
      if ((await git(tree, ["rev-parse", "HEAD"])) !== options.expectedHeadSha) {
        return { ok: false as const, reason: "moved" as const, detail: "the branch moved" };
      }
      const file = path.join(dataDir, `import-hibernated-${fx.swarm.id}.bundle`);
      await writeFile(file, bundle.data);
      await git(tree, ["fetch", "--quiet", file, "+HEAD:refs/bento/test-landing"]);
      await git(tree, ["merge", "--ff-only", "refs/bento/test-landing"]);
      return { ok: true as const, headSha: await git(tree, ["rev-parse", "HEAD"]) };
    },
    async *exec() {
      yield { kind: "exit" as const, exitCode: 0 };
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver;

  const original = ctx.drivers;
  ctx.drivers = singleDriver(modalDriver);
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "landed", result?.reason ?? "");
    assert.deepEqual(result?.landed, ["app"]);
    assert.deepEqual(woken.sort(), [
      `${swarmSandbox!.externalId}@im-swarm`,
      `${workerSandbox!.externalId}@im-worker`,
    ].sort());
    assert.equal(await git(fx.swarmTree, ["show", "HEAD:h.txt"]), "from a sleeper");
    const rows = await db.select().from(sandboxes).where(eq(sandboxes.swarmId, fx.swarm.id));
    assert.deepEqual(rows.map((row) => row.status).sort(), ["ready", "ready"]);
    assert.equal(
      queued.filter(
        (job) =>
          job.queue === "sandbox.hibernate" &&
          (job.data.sandboxId === swarmSandbox!.id || job.data.sandboxId === workerSandbox!.id),
      ).length,
      2,
      "a woken machine is put back on the hibernation schedule",
    );
  } finally {
    ctx.drivers = original;
  }
});

async function hibernatedPair(slug: string) {
  const fx = await swarmWithLeaf(slug);
  const [swarmSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "modal",
      externalId: `bento-swarm-${fx.swarm.id}`,
      status: "hibernated",
      imageRef: "im-swarm",
      workdir: "/workspace",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: swarmSandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  const [workerSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      swarmTaskId: fx.task.id,
      provider: "modal",
      externalId: `bento-swarm-${fx.swarm.id}-${fx.task.id.slice(0, 8)}`,
      status: "hibernated",
      imageRef: "im-worker",
      workdir: "/workspace",
    })
    .returning();
  return { fx, swarmSandbox: swarmSandbox!, workerSandbox: workerSandbox! };
}

test("a sandbox that could not be started sends the landing back to the queue, then fails it plainly", async () => {
  const { fx } = await hibernatedPair("wake-fails");
  await commitIn(fx.workerTree, fx.task.id, "w.txt", "waiting\n", "add w");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const original = ctx.drivers;
  ctx.drivers = singleDriver({
    provider: "modal",
    workspace: "clone",
    async wake() {
      throw new Error("modal: UNAVAILABLE upstream connect error sb-internal-123");
    },
    async exportRepository() {
      throw new Error("never reached");
    },
    async importRepository() {
      throw new Error("never reached");
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver);
  const captured: { event?: string; exception?: string; properties?: Record<string, unknown> }[] = [];
  const originalAnalytics = ctx.analytics;
  ctx.analytics = {
    capture: (event) => void captured.push({ event: event.event, properties: event.properties ?? {} }),
    captureException: (err, _user, _org, properties) =>
      void captured.push({ exception: (err as Error).message, properties: properties ?? {} }),
  } as AppContext["analytics"];
  try {
    const first = await performLanding(ctx, landing.id);
    assert.equal(first?.status, "queued", "a provider blip is retried, not the end of the landing");
    assert.match(first?.reason ?? "", /could not be started/);
    assert.equal((await taskRow(fx.task.id))?.status === "failed", false);
    const waiting = await landingRow(landing.id);
    assert.ok(waiting?.notBefore && waiting.notBefore.getTime() > Date.now(), "and it waits before the next attempt");
    assert.ok(
      queued.some((job) => job.queue === "swarm.tick" && (job.data as { swarmId?: string }).swarmId === fx.swarm.id),
      "with a tick to wake it when the wait is over",
    );

    // Out of attempts: the task starts over by itself, once.
    await db.update(swarmLandings).set({ status: "landing", attempt: 5 }).where(eq(swarmLandings.id, landing.id));
    const restarted = await performLanding(ctx, landing.id);
    assert.equal(restarted?.status, "failed");
    const startingOver = await taskRow(fx.task.id);
    assert.equal(startingOver?.status, "assigned", "a machine that could not be started is answered with a new one");
    assert.equal((startingOver?.flags as { autoStartedOver?: boolean }).autoStartedOver, true);
    assert.ok(queued.some((job) => job.queue === "swarm.task-start-over"));

    // The second time it is a failure a person sees, with its code.
    const [again] = await db
      .insert(swarmLandings)
      .values({ swarmId: fx.swarm.id, taskId: fx.task.id, branchName: fx.branch, position: 1, status: "landing", attempt: 5 })
      .returning();
    await db.update(swarmTasks).set({ status: "landed" }).where(eq(swarmTasks.id, fx.task.id));
    const last = await performLanding(ctx, again!.id);
    assert.equal(last?.status, "failed");
    assert.match(last?.reason ?? "", /could not be started after 5 attempts/);
    assert.doesNotMatch(last?.reason ?? "", /sb-internal-123/, "the provider's words stay out of the leaf");
    assert.equal((await landingRow(again!.id))?.errorCode, "wake_failed");
    assert.equal(
      ((await taskRow(fx.task.id))?.flags as { landingErrorCode?: string }).landingErrorCode,
      "wake_failed",
      "the console reads the code to pick its sentence",
    );
    assert.ok(captured.some((row) => row.event === "swarm landing failed" && row.properties?.code === "wake_failed"));
    assert.ok(captured.some((row) => row.exception === "swarm landing failed: wake_failed"), "and error tracking hears of it");
  } finally {
    ctx.drivers = original;
    ctx.analytics = originalAnalytics;
  }
});

test("a machine a landing is using is not hibernated under it", async () => {
  const { fx, swarmSandbox, workerSandbox } = await hibernatedPair("landing-active");
  await db.update(sandboxes).set({ status: "ready" }).where(eq(sandboxes.swarmId, fx.swarm.id));
  const inFlight = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  await db.update(swarmLandings).set({ startedAt: new Date() }).where(eq(swarmLandings.id, inFlight.id));
  queued.length = 0;
  const activeDrivers = ctx.drivers;
  ctx.drivers = singleDriver({
    provider: "modal", workspace: "clone",
    persistence: { hibernation: "filesystem-snapshot" },
    async hibernate() { throw new Error("must not snapshot an active landing"); },
  } as unknown as SandboxDriver);
  try {
    await hibernateSandbox(ctx, swarmSandbox.id);
    await hibernateSandbox(ctx, workerSandbox.id);
  } finally {
    ctx.drivers = activeDrivers;
  }
  const rearmed = queued.filter((job) => job.queue === "sandbox.hibernate").map((job) => job.data.sandboxId);
  assert.deepEqual(
    rearmed.sort(),
    [swarmSandbox.id, workerSandbox.id].sort(),
    "both machines are left running and asked about again later",
  );
  const rows = await db.select().from(sandboxes).where(eq(sandboxes.swarmId, fx.swarm.id));
  assert.deepEqual(rows.map((row) => row.status), ["ready", "ready"]);

  // A landing whose job died long ago keeps nothing awake.
  await db
    .update(swarmLandings)
    .set({ startedAt: new Date(Date.now() - 31 * 60 * 1000) })
    .where(eq(swarmLandings.id, inFlight.id));
  queued.length = 0;
  const original = ctx.drivers;
  // A driver without the hibernation capability does not snapshot.
  ctx.drivers = singleDriver({ provider: "modal", workspace: "clone" } as unknown as SandboxDriver);
  try {
    await hibernateSandbox(ctx, swarmSandbox.id);
  } finally {
    ctx.drivers = original;
  }
  assert.equal(queued.filter((job) => job.queue === "sandbox.hibernate").length, 0, "the stale landing is not activity");
});

test("a landing onto a swarm whose machine is gone says which machine", async () => {
  const fx = await swarmWithLeaf("swarm-gone");
  await commitIn(fx.workerTree, fx.task.id, "g.txt", "lost\n", "add g");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const [swarmSandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "modal",
      externalId: `bento-swarm-gone-${fx.swarm.id}`,
      status: "destroyed",
      workdir: "/workspace",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: swarmSandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  const original = ctx.drivers;
  ctx.drivers = singleDriver({ provider: "modal", workspace: "clone" } as unknown as SandboxDriver);
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "failed");
    assert.match(result?.reason ?? "", /the swarm's sandbox is gone/);
  } finally {
    ctx.drivers = original;
  }
});

test("a swarm checkout somebody left dirty fails the leaf rather than looping", async () => {
  /** A dirty swarm checkout is not "the branch moved", and must not be requeued. */
  const fx = await swarmWithLeaf("dirty");
  await commitIn(fx.workerTree, fx.task.id, "shared.txt", "one\nFROM MINE\nthree\n", "my leaf");
  await writeFile(path.join(fx.swarmTree, "shared.txt"), "one\nLEFT BEHIND BY A TEST RUN\nthree\n");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  await alreadyTold(fx.task.id);

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "failed", "not queued: nothing about this gets better by being tried again");
  const row = await landingRow(landing.id);
  assert.equal(row!.status, "failed");
  assert.match(row!.error ?? "", /local changes/i, "and git's own words, which name the file");

  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "failed");
  assert.equal(task!.attention, "failed");
  assert.equal(plannerToldAt(task!), undefined);
  assert.ok((await tickSwarm(ctx, fx.swarm.id))?.plannerRunId, "the planner hears about it");
});

test("a landing the swarm's branch keeps refusing is retried, and then given up", async () => {
  /** A held index lock is retryable, but capped, and ends in a terminal state. */
  const fx = await swarmWithLeaf("stuck");
  await commitIn(fx.workerTree, fx.task.id, "h.txt", "from h\n", "add h");
  const lock = path.join(await gitDirOf(fx.swarmTree), "index.lock");
  await writeFile(lock, "");
  try {
    const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
    const early = await performLanding(ctx, landing.id);
    assert.equal(early?.status, "queued", "a locked checkout is somebody else's moment, not this branch's fault");
    assert.equal((await landingRow(landing.id))!.status, "queued");

    // The same landing, as promoted after five failed attempts.
    await db
      .update(swarmLandings)
      .set({ status: "landing", attempt: 5 })
      .where(eq(swarmLandings.id, landing.id));
    await alreadyTold(fx.task.id);
    const last = await performLanding(ctx, landing.id);
    assert.equal(last?.status, "failed", "the retries are bounded, so the loop ends");
    assert.match(last?.reason ?? "", /tried 5 times/);
    const task = await taskRow(fx.task.id);
    assert.equal(task!.status, "failed");
    assert.equal(plannerToldAt(task!), undefined);
    assert.ok((await tickSwarm(ctx, fx.swarm.id))?.plannerRunId, "and the planner is the one told");
  } finally {
    await rm(lock, { force: true });
  }
});

test("a landing another job already finished does not have its outcome written over", async () => {
  /**
   * Two jobs on one row (resumeClaimedLandings on a second machine): this
   * job's late "checks failed" must not send a landed, done leaf back to a
   * worker.
   */
  const fx = await swarmWithLeaf("raced");
  await commitIn(fx.workerTree, fx.task.id, "i.txt", "from i\n", "add i");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  // A check to run in a sandbox keeps this landing busy while the other job
  // ends.
  const [sandbox] = await db
    .insert(sandboxes)
    .values({ projectId: PROJECT, swarmId: fx.swarm.id, provider: "docker", externalId: "box-1", status: "ready" })
    .returning();
  await db.update(swarms).set({ sandboxId: sandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  await pool.query(`update repositories set test_command = 'pnpm test' where project_id = $1`, [PROJECT]);

  const driver = ctx.drivers.default as unknown as { exec?: unknown };
  driver.exec = () => ({
    async *[Symbol.asyncIterator]() {
      // The other job, finishing: the branch is in and the leaf is done.
      await db
        .update(swarmLandings)
        .set({ status: "landed", endedAt: new Date() })
        .where(eq(swarmLandings.id, landing.id));
      await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, fx.task.id));
      yield { kind: "stderr" as const, data: "1 test failed\n" };
      yield { kind: "exit" as const, exitCode: 1 };
    },
  });
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result, null, "a job that no longer holds the row says nothing about it");
  } finally {
    delete driver.exec;
    await pool.query(`update repositories set test_command = null where project_id = $1`, [PROJECT]);
  }

  assert.equal((await landingRow(landing.id))!.status, "landed", "the winner's answer stands");
  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "done", "and a leaf that has landed is not sent back to be worked");
  assert.equal(task!.attention, null);
});

test("a landing that is not at the front of the queue is not performed", async () => {
  const fx = await swarmWithLeaf("queued");
  await commitIn(fx.workerTree, fx.task.id, "d.txt", "from d\n", "add d");
  const [row] = await db
    .insert(swarmLandings)
    .values({ swarmId: fx.swarm.id, taskId: fx.task.id, branchName: fx.branch, position: 0, status: "queued" })
    .returning();
  const head = await git(fx.swarmTree, ["rev-parse", "HEAD"]);

  assert.equal(await performLanding(ctx, row!.id), null);
  assert.equal(await git(fx.swarmTree, ["rev-parse", "HEAD"]), head);
});

/* Test before landing, actually executed. */

/**
 * Runs a landing's checks for real on the local process driver. The provider
 * is that driver's own name, which a "docker" row would resolve to anyway.
 */
async function withLocalDriver<T>(run: () => Promise<T>): Promise<T> {
  const driver = ctx.drivers.default as unknown as { provider: string; exec?: unknown };
  const wasProvider = driver.provider;
  const local = new LocalProcessDriver();
  driver.provider = "local-process";
  driver.exec = local.exec.bind(local);
  try {
    return await run();
  } finally {
    driver.provider = wasProvider;
    delete driver.exec;
  }
}

/** The swarm's own workspace, where `repositoryPathIn(workdir, name)` looks. */
async function giveSwarmASandbox(swarmId: string): Promise<void> {
  const workdir = ctx.worktrees.workspacePath(swarmWorkspaceKey(swarmId));
  const [sandbox] = await db
    .insert(sandboxes)
    .values({ projectId: PROJECT, swarmId, provider: "docker", externalId: `local-${swarmId}`, status: "ready", workdir })
    .returning();
  await db.update(swarms).set({ sandboxId: sandbox!.id }).where(eq(swarms.id, swarmId));
}

async function setCheck(command: string | null): Promise<void> {
  await pool.query(`update repositories set test_command = $2 where project_id = $1`, [PROJECT, command]);
}

test("a branch that passes the swarm's own checks lands, and the checks really ran", async () => {
  const fx = await swarmWithLeaf("checks-pass");
  await commitIn(fx.workerTree, fx.task.id, "totals.txt", "1\n", "add totals");
  await giveSwarmASandbox(fx.swarm.id);

  /**
   * The command records the commit it ran on, which must be the fast
   * forwarded head: a check has to see the leaf's work on top of what landed
   * before.
   */
  const marker = path.join(dataDir, "checks-pass.ran");
  await setCheck(`git rev-parse HEAD > ${marker} && test -f totals.txt`);
  const before = await git(fx.swarmTree, ["rev-parse", "HEAD"]);
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const result = await withLocalDriver(() => performLanding(ctx, landing.id));
  await setCheck(null);

  assert.equal(result?.status, "landed");
  assert.equal((await taskRow(fx.task.id))!.status, "done");
  const ran = (await readFile(marker, "utf8")).trim();
  const after = await git(fx.swarmTree, ["rev-parse", "HEAD"]);
  assert.notEqual(after, before, "the fast forward happened");
  assert.equal(ran, after, "and the check ran in the swarm's checkout, after it");
});

test("a branch whose checks fail goes back to be worked, carrying the output, and is not rolled back", async () => {
  /**
   * On a failed check the branch stays put, because another landing may have
   * built on it. The leaf goes back to a worker with the failure.
   */
  const fx = await swarmWithLeaf("checks-fail");
  await commitIn(fx.workerTree, fx.task.id, "broken.txt", "nope\n", "add broken");
  await giveSwarmASandbox(fx.swarm.id);
  await alreadyTold(fx.task.id);
  await setCheck(`echo "totals_spec: 1 failed, 0 passed"; exit 3`);
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);

  const result = await withLocalDriver(() => performLanding(ctx, landing.id));
  await setCheck(null);

  assert.equal(result?.status, "failed");
  const row = await landingRow(landing.id);
  assert.equal(row!.status, "failed");
  assert.match(row!.error ?? "", /does not pass app's check/);
  assert.match(row!.error ?? "", /totals_spec: 1 failed, 0 passed/, "the runner's own words, not an exit code");

  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "assigned", "the leaf goes back to a worker rather than to a person");
  assert.equal(task!.attention, "failed");
  assert.equal(task!.report, null, "its old report is cleared, so the planner is not shown a stale one");
  const flags = task!.flags as { rejection?: string; accepted?: unknown };
  assert.match(flags.rejection ?? "", /totals_spec: 1 failed, 0 passed/);
  assert.equal(flags.accepted, undefined, "it is no longer an accepted leaf");
  assert.equal(plannerToldAt(task!), undefined, "and the planner will hear about it");

  // The branch keeps the work.
  assert.equal(
    await git(fx.swarmTree, ["show", "HEAD:broken.txt"]),
    "nope",
    "the swarm's branch is left where the fast forward put it",
  );
});

test("a configured landing check cannot silently pass without a swarm sandbox", async () => {
  const fx = await swarmWithLeaf("check-no-sandbox");
  await commitIn(fx.workerTree, fx.task.id, "unchecked.txt", "must be checked\n");
  await alreadyTold(fx.task.id);
  await setCheck("test -f unchecked.txt");
  try {
    const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "failed");
    assert.match(result?.reason ?? "", /has no sandbox/);
    const task = await taskRow(fx.task.id);
    assert.equal(task!.status, "failed");
    assert.equal(task!.attention, "failed");
    assert.equal(plannerToldAt(task!), undefined, "the planner is told that the gate could not run");
  } finally {
    await setCheck(null);
  }
});

test("a configured landing check cannot silently pass in a destroyed swarm sandbox", async () => {
  const fx = await swarmWithLeaf("check-destroyed-sandbox");
  await commitIn(fx.workerTree, fx.task.id, "unchecked.txt", "must be checked\n");
  const [sandbox] = await db
    .insert(sandboxes)
    .values({
      projectId: PROJECT,
      swarmId: fx.swarm.id,
      provider: "docker",
      externalId: `destroyed-${fx.swarm.id}`,
      status: "destroyed",
    })
    .returning();
  await db.update(swarms).set({ sandboxId: sandbox!.id }).where(eq(swarms.id, fx.swarm.id));
  await setCheck("test -f unchecked.txt");
  try {
    const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "failed");
    assert.match(result?.reason ?? "", /sandbox is unavailable/);
    assert.equal((await landingRow(landing.id))!.status, "failed");
  } finally {
    await setCheck(null);
  }
});

test("a project with no configured landing check lands without a swarm sandbox", async () => {
  /** No check is not a check that could not run. Only the latter blocks. */
  const fx = await swarmWithLeaf("checks-none");
  await commitIn(fx.workerTree, fx.task.id, "fine.txt", "fine\n", "add fine");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const result = await withLocalDriver(() => performLanding(ctx, landing.id));
  assert.equal(result?.status, "landed");
});

/**
 * A row that says ready while its machine is gone: the wake marks it, and the
 * landing takes the path for a machine that is gone.
 */
test("a landing that finds the swarm's sprite gone under a ready row says the swarm's machine is gone", async () => {
  const { fx, swarmSandbox, workerSandbox } = await hibernatedPair("sprite-vanished");
  await db
    .update(sandboxes)
    .set({ provider: "sprite", status: "ready", imageRef: null })
    .where(eq(sandboxes.swarmId, fx.swarm.id));
  await commitIn(fx.workerTree, fx.task.id, "v.txt", "vanished\n", "add v");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const exported: string[] = [];
  const original = ctx.drivers;
  ctx.drivers = singleDriver({
    provider: "sprite",
    workspace: "clone",
    async exists(handle: SandboxHandle) {
      return handle.externalId !== swarmSandbox.externalId;
    },
    async exportRepository(handle: SandboxHandle) {
      exported.push(handle.externalId);
      throw new Error(`sandbox ${handle.externalId} is not running`);
    },
    async importRepository() {
      throw new Error("never reached");
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver);
  try {
    const result = await performLanding(ctx, landing.id);
    assert.equal(result?.status, "failed");
    assert.match(result?.reason ?? "", /the swarm's sandbox is gone/);
    assert.equal((await landingRow(landing.id))?.errorCode, "swarm_sandbox_gone");
    assert.deepEqual(exported, [], "nothing is exec'd into a machine that is not there");
    const [swarmRow] = await db.select().from(sandboxes).where(eq(sandboxes.id, swarmSandbox.id));
    const [workerRow] = await db.select().from(sandboxes).where(eq(sandboxes.id, workerSandbox.id));
    assert.equal(swarmRow?.status, "destroyed", "the row says what the provider said");
    assert.equal(workerRow?.status, "ready", "and only that row");
  } finally {
    ctx.drivers = original;
  }
});

test("a landing that finds the worker's Modal box gone with no snapshot reads the worker's branch elsewhere", async () => {
  const { fx, swarmSandbox, workerSandbox } = await hibernatedPair("modal-vanished");
  await db.update(sandboxes).set({ status: "ready" }).where(eq(sandboxes.swarmId, fx.swarm.id));
  await commitIn(fx.workerTree, fx.task.id, "m.txt", "vanished\n", "add m");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const original = ctx.drivers;
  ctx.drivers = singleDriver({
    provider: "modal",
    workspace: "clone",
    async wake(handle: SandboxHandle) {
      if (handle.externalId === workerSandbox.externalId) throw new SandboxImageLost(handle.externalId);
      return { booted: false };
    },
    async exportRepository() {
      throw new Error("never reached");
    },
    async importRepository() {
      throw new Error("never reached");
    },
    async provision() {
      throw new Error("unused");
    },
    async destroy() {},
  } as unknown as SandboxDriver);
  try {
    const result = await performLanding(ctx, landing.id);
    // Nothing was pushed for this task, so the landing says its machine is
    // gone.
    assert.equal(result?.status, "failed");
    assert.match(result?.reason ?? "", /this task's sandbox is gone/);
    assert.equal((await landingRow(landing.id))?.errorCode, "task_sandbox_gone");
    const [workerRow] = await db.select().from(sandboxes).where(eq(sandboxes.id, workerSandbox.id));
    const [swarmRow] = await db.select().from(sandboxes).where(eq(sandboxes.id, swarmSandbox.id));
    assert.equal(workerRow?.status, "destroyed");
    assert.equal(swarmRow?.status, "ready");
  } finally {
    ctx.drivers = original;
  }
});

/** A slow landing must not overwrite a person who marked the leaf done. */
test("a landing outcome on a leaf a person marked done meanwhile leaves the leaf as they left it", async () => {
  const fx = await swarmWithLeaf("person-done");
  await commitIn(fx.swarmTree, "00000000-0000-0000-0000-000000000000", "shared.txt", "one\nOTHER\nthree\n", "other leaf");
  await commitIn(fx.workerTree, fx.task.id, "shared.txt", "one\nMINE\nthree\n", "my leaf");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  await db.update(swarmTasks).set({ status: "done", attention: null }).where(eq(swarmTasks.id, fx.task.id));

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "cancelled", "no resolver is asked for a leaf nobody is waiting on");
  assert.equal((await landingRow(landing.id))!.status, "cancelled");
  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "done");
  assert.equal(task!.attention, null, "the conflict is not written on a finished leaf");
});

test("a branch that lands on a leaf a person marked done is recorded, and the leaf is not touched", async () => {
  const fx = await swarmWithLeaf("person-done-landed");
  await commitIn(fx.workerTree, fx.task.id, "k.txt", "from k\n", "add k");
  const landing = await queueLanding(fx.swarm.id, fx.task.id, fx.branch);
  const endedAt = new Date("2026-01-02T00:00:00.000Z");
  await db.update(swarmTasks).set({ status: "done", endedAt }).where(eq(swarmTasks.id, fx.task.id));

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "landed", "the branch did land, and the row says so");
  const task = await taskRow(fx.task.id);
  assert.equal(task!.status, "done");
  assert.equal(task!.endedAt?.toISOString(), endedAt.toISOString(), "the person's ending stands");
  const log = await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, fx.task.id));
  assert.ok(!log.some((event) => event.kind === "landed"), "and the leaf's log does not say the landing finished it");
});

/** Every handover that fails a leaf takes the planner's acceptance with it, and says it in the merge queue's words. */
test("a leaf whose conflict could not be resolved loses its acceptance and carries the merge queue's code", async () => {
  const fx = await swarmWithLeaf("unresolved");
  await commitIn(fx.swarmTree, "00000000-0000-0000-0000-000000000000", "shared.txt", "one\nOTHER\nthree\n", "other leaf");
  await commitIn(fx.workerTree, fx.task.id, "shared.txt", "one\nMINE\nthree\n", "my leaf");
  const [resolver] = await db
    .insert(agentRuns)
    .values({ type: "swarm", swarmId: fx.swarm.id, swarmTaskId: fx.task.id, role: "resolver", agentProfileId: PROFILE, prompt: "", status: "succeeded" })
    .returning();
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: fx.swarm.id, taskId: fx.task.id, branchName: fx.branch, status: "landing", attempt: 2, resolverRunId: resolver!.id })
    .returning();

  const result = await performLanding(ctx, landing!.id);
  assert.equal(result?.status, "failed");
  const task = await taskRow(fx.task.id);
  const flags = task!.flags as { accepted?: boolean; landingError?: string; landingErrorCode?: string };
  assert.equal(task!.status, "failed");
  assert.equal(flags.accepted, undefined, "a failed leaf is not one the planner has accepted");
  assert.equal(flags.landingErrorCode, "conflict_unresolved");
  assert.match(flags.landingError ?? "", /conflict|CONFLICT|shared\.txt/i);
});

test("a landing in a project with no repositories fails its leaf rather than only its row", async () => {
  const project = "33333333-3333-3333-3333-333333333333";
  await pool.query(
    `insert into projects (id,owner_id,organization_id,name,default_branch) values ($1,'u1',null,'Empty','main') on conflict do nothing`,
    [project],
  );
  const [swarm] = await db
    .insert(swarms)
    .values({ projectId: project, slug: "no-repos", title: "S", plannerProfileId: PROFILE, workerProfileId: PROFILE, workerIsolation: "worktree", status: "running" })
    .returning();
  const [task] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm!.id, title: "T", status: "working", report: "r", flags: { accepted: true, plannerToldAt: "2026-01-01T00:00:00.000Z" } })
    .returning();
  const landing = await queueLanding(swarm!.id, task!.id, "swarm/no-repos/t");

  const result = await performLanding(ctx, landing.id);
  assert.equal(result?.status, "failed");
  const row = await taskRow(task!.id);
  assert.equal(row!.status, "failed", "the leaf is told, not only the row");
  assert.equal((row!.flags as { landingErrorCode?: string }).landingErrorCode, "no_repositories");
  assert.equal(plannerToldAt(row!), undefined, "and the planner will hear of it");
});

/** Keyed per landing: the queue drops a send whose key is already waiting. */
test("two landings backing off in one swarm each get the tick that ends their wait", async () => {
  const fx = await swarmWithLeaf("backoffs");
  await commitIn(fx.workerTree, fx.task.id, "j.txt", "from j\n", "add j");
  const [second] = await db
    .insert(swarmTasks)
    .values({ swarmId: fx.swarm.id, title: "second", status: "working", report: "r", flags: { accepted: true, plannerToldAt: "2026-01-01T00:00:00.000Z" } })
    .returning();
  const secondBranch = workerBranchName("swarm/backoffs", second!.id);
  await db.update(swarmTasks).set({ branchName: secondBranch }).where(eq(swarmTasks.id, second!.id));
  await git(repoPath, ["branch", secondBranch, "swarm/backoffs"]);
  const secondTree = ctx.worktrees.worktreePath(swarmTaskWorkspaceKey(fx.swarm.id, second!.id), "app");
  await mkdir(path.dirname(secondTree), { recursive: true });
  await git(repoPath, ["worktree", "add", "--quiet", secondTree, secondBranch]);
  await commitIn(secondTree, second!.id, "l.txt", "from l\n", "add l");

  const sends: { queue: string; options?: { singletonKey?: string; startAfter?: Date } }[] = [];
  const boss = ctx.boss as unknown as { send: (queue: string, data: unknown, options?: unknown) => Promise<string> };
  const real = boss.send;
  boss.send = async (queue, data, options) => {
    sends.push({ queue, options: options as { singletonKey?: string; startAfter?: Date } });
    return real(queue, data);
  };
  const lock = path.join(await gitDirOf(fx.swarmTree), "index.lock");
  await writeFile(lock, "");
  try {
    const first = await queueLanding(fx.swarm.id, fx.task.id, fx.branch, 0);
    assert.equal((await performLanding(ctx, first.id))?.status, "queued");
    const other = await queueLanding(fx.swarm.id, second!.id, secondBranch, 1);
    assert.equal((await performLanding(ctx, other.id))?.status, "queued");

    const backoffs = sends.filter((send) => send.queue === "swarm.tick" && send.options?.startAfter);
    assert.equal(backoffs.length, 2, "one tick per wait");
    assert.notEqual(backoffs[0]!.options!.singletonKey, backoffs[1]!.options!.singletonKey, "under keys that cannot swallow each other");
    for (const [index, id] of [first.id, other.id].entries()) {
      const row = await landingRow(id);
      assert.ok(
        backoffs[index]!.options!.startAfter!.getTime() >= row!.notBefore!.getTime(),
        "and none fires before the row it is for is due",
      );
    }
  } finally {
    boss.send = real;
    await rm(lock, { force: true });
  }
});
