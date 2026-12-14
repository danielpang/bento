import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { eq } from "drizzle-orm";
import {
  agentProfiles,
  agentRuns,
  createDb,
  createPool,
  organization,
  projects,
  repositories,
  runMigrations,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import { LocalProcessDriver, ProvisionFailure, WorktreeManager, type ExecChunk } from "@bento/sandbox";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { SecretBox } from "./secrets.js";
import { ensureLocalUser, type AppContext, type Entitlements } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { executeRun, markCancelled } from "./orchestrator/run-executor.js";
import { SANDBOX_REFUSED_AGENT_PREFIX } from "./infra-failures.js";
import { tickSwarm } from "./orchestrator/swarm/coordinator.js";
import { SANDBOX_PROVISIONED_EVENT } from "./orchestrator/sandbox-metrics.js";
import { recordingAnalytics } from "./test-analytics.js";

/**
 * The Entitlements contract a cloud module is written against, checked with a
 * stub. canUseSwarms is asked before creation (402 PLAN_LIMIT). canStartRun
 * is asked wherever a run starts. A refusal pauses spawning and kills
 * nothing. onRunFinished fires exactly once per run.
 */
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "swarm_billing_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);
const exec = promisify(execFile);

const ORG = "org-with-a-plan";
const ORG_WITHOUT_SWARMS = "org-without-swarms";

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let db: Db;
let projectId: string;
let refusedProjectId: string;
let agents: { plannerProfileId: string; workerProfileId: string };

/** What the stub was asked, in order, so a missing question is visible. */
let asked: string[];
/** Run ids the deployment was told about, so a double announcement shows. */
let finished: string[];
/**
 * How many times the fake plan says yes. Creation spends two: the route's
 * pre-check and the planner's own door.
 */
let runLimit: number;
let permitted: number;

const entitlements: Entitlements = {
  async canAddMember() {
    return null;
  },
  async canActivateFeature() {
    return null;
  },
  async canUseSwarms(organizationId: string) {
    asked.push(`canUseSwarms:${organizationId}`);
    return organizationId === ORG_WITHOUT_SWARMS
      ? { reason: "Swarms are not on the Starter plan. Upgrading turns them on for this team." }
      : null;
  },
  async canStartRun(organizationId: string) {
    asked.push(`canStartRun:${organizationId}`);
    if (permitted >= runLimit) {
      return { reason: "This team has used the agent hours on its plan for this period." };
    }
    permitted += 1;
    return null;
  },
  async onRunFinished(runId: string) {
    finished.push(runId);
  },
};

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-swarm-billing-"));
  const env = loadEnv({
    BENTO_MODE: "local",
    // Started with beta features on, as the desktop app does.
    BENTO_BETA_FEATURES: "true",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
  } as NodeJS.ProcessEnv);

  const pool = createPool(testUrl);
  db = createDb(pool);
  const userId = await ensureLocalUser(db);

  ctx = {
    env,
    db,
    pool,
    boss: {
      send: async () => "job",
      work: async () => "worker",
      offWork: async () => {},
      notifyWorker: () => {},
      createQueue: async () => {},
      schedule: async () => {},
      unschedule: async () => {},
    } as unknown as AppContext["boss"],
    bus: new EventBus(),
    drivers: singleDriver(new LocalProcessDriver()),
    worktrees: new WorktreeManager(dataDir),
    secretBox: new SecretBox("test-encryption-key-at-least-32-chars"),
    artifacts: new DiskArtifactStore(dataDir),
    running: new Map(),
    liveInputs: new Map(),
    draining: false,
    userId,
    entitlements,
  };
  app = createApp(ctx);

  /* Two organizations: a module that refused everybody would pass with one. */
  await db.insert(organization).values([
    { id: ORG, name: "Team with swarms", slug: "team-with-swarms", createdAt: new Date() },
    { id: ORG_WITHOUT_SWARMS, name: "Team without", slug: "team-without", createdAt: new Date() },
  ]);
  const [project] = await db
    .insert(projects)
    .values({ ownerId: userId, organizationId: ORG, name: "Swarms", defaultBranch: "main" })
    .returning();
  projectId = project!.id;
  const repoPath = path.join(dataDir, "repo");
  await mkdir(repoPath);
  await exec("git", ["init", "-b", "main"], { cwd: repoPath });
  await writeFile(path.join(repoPath, "README.md"), "billing fixture\n");
  await exec("git", ["add", "README.md"], { cwd: repoPath });
  await exec(
    "git",
    ["-c", "user.name=Bento", "-c", "user.email=bento@example.test", "commit", "-m", "fixture"],
    { cwd: repoPath },
  );
  await db.insert(repositories).values({
    projectId,
    name: "app",
    localPath: repoPath,
    defaultBranch: "main",
    position: 0,
  });
  const [refused] = await db
    .insert(projects)
    .values({ ownerId: userId, organizationId: ORG_WITHOUT_SWARMS, name: "No swarms", defaultBranch: "main" })
    .returning();
  refusedProjectId = refused!.id;

  /* The agents carry the team: the run tenant trigger requires it. */
  const [planner] = await db
    .insert(agentProfiles)
    .values({ ownerId: userId, organizationId: ORG, name: "Team planner", cli: "fake", model: "fake-1" })
    .returning();
  const [worker] = await db
    .insert(agentProfiles)
    .values({ ownerId: userId, organizationId: ORG, name: "Team worker", cli: "fake", model: "fake-1" })
    .returning();
  agents = { plannerProfileId: planner!.id, workerProfileId: worker!.id };
});

after(async () => {
  await ctx.pool.end();
});

beforeEach(async () => {
  await db.delete(swarms);
  ctx.running.clear();
  asked = [];
  finished = [];
  runLimit = 100;
  permitted = 0;
});

const post = (path: string, body?: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function createSwarm(project = projectId) {
  return await post("/api/swarms", {
    projectId: project,
    title: "Rewrite checkout",
    goal: "make it work",
    ...agents,
    // Room for every leaf, so the only ceiling a spawn can meet is the plan's.
    maxWorkers: 4,
  });
}

test("a team whose plan has no swarms is refused at creation, with the upgrade code", async () => {
  const res = await createSwarm(refusedProjectId);
  assert.equal(res.status, 402, await res.clone().text());
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, "PLAN_LIMIT", "the console turns this into an upgrade prompt, not an error");
  assert.match(body.error, /Upgrading/, "and the sentence says what to do about it");
  assert.ok(asked.includes(`canUseSwarms:${ORG_WITHOUT_SWARMS}`), "asked about the team whose project it is");

  const [none] = await db.select().from(swarms);
  assert.equal(none, undefined, "and nothing was written for a swarm that was refused");
});

test("a team whose plan has swarms is asked, and allowed", async () => {
  const res = await createSwarm();
  assert.equal(res.status, 201, await res.clone().text());
  assert.ok(asked.includes(`canUseSwarms:${ORG}`));
});

test("a zero-budget swarm is refused before a row is written", async () => {
  const res = await post("/api/swarms", {
    projectId,
    title: "No spend",
    goal: "wait for a budget",
    ...agents,
    budgetUsd: 0,
  });
  assert.equal(res.status, 402, await res.clone().text());
  assert.match((await res.json()).error, /\$0\.00 budget/);
  const rows = await db.select().from(swarms);
  assert.equal(rows.length, 0, "a refused budget does not leave an unstartable swarm behind");
});

test("a team with no agent hours left cannot create a swarm either", async () => {
  runLimit = 0;
  const res = await createSwarm();
  assert.equal(res.status, 402, await res.clone().text());
  assert.equal((await res.json()).code, "PLAN_LIMIT");
  assert.ok(
    asked.includes(`canStartRun:${ORG}`),
    "the hours are asked about before a swarm is written, not after",
  );
});

/** Every spawn has to ask, not only the swarm's creation. */
test("every spawn asks, and the swarm pauses on the leaf that was refused", async () => {
  /* Four: the pre-check, the planner, and two workers. The third leaf is refused. */
  runLimit = 4;
  const created = await createSwarm();
  assert.equal(created.status, 201, await created.clone().text());
  const swarm = (await created.json()) as { id: string; plannerRunId: string };

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, swarm.plannerRunId));
  const leaves = [];
  for (let n = 0; n < 4; n += 1) {
    const [leaf] = await db
      .insert(swarmTasks)
      .values({ swarmId: swarm.id, title: `Leaf ${n}`, status: "assigned", position: n })
      .returning();
    leaves.push(leaf!);
  }
  await db.update(swarms).set({ status: "running" }).where(eq(swarms.id, swarm.id));

  asked = [];
  const result = await tickSwarm(ctx, swarm.id);
  assert.ok(result);
  assert.equal(result.workerRunIds.length, 2, "two runs left on the plan, so two agents");
  assert.equal(
    asked.filter((question) => question.startsWith("canStartRun")).length,
    3,
    "and the third leaf asked too, which is how the swarm found out",
  );
  assert.ok(result.spawnRefusal, "the refusal is what stopped the loop");

  const third = (await db.select().from(swarmTasks).where(eq(swarmTasks.id, leaves[2]!.id)))[0]!;
  assert.equal(third.status, "assigned", "a refused leaf keeps its place rather than failing");
  assert.equal(third.attention, "plan_limit", "and the board says which ceiling it is waiting on");
  assert.match(
    String((third.flags as { spawnRefusal?: string }).spawnRefusal),
    /agent hours/,
    "in the deployment's own words",
  );

  const fourth = (await db.select().from(swarmTasks).where(eq(swarmTasks.id, leaves[3]!.id)))[0]!;
  assert.equal(fourth.attention, null, "the leaf behind it is not asked about, and not marked");

  /* Nothing running is killed, so the swarm pauses only once they finish. */
  assert.equal((await db.select().from(swarms).where(eq(swarms.id, swarm.id)))[0]!.status, "blocked");
  for (const runId of result.workerRunIds) {
    await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, runId));
  }
  await tickSwarm(ctx, swarm.id);
  const paused = (await db.select().from(swarms).where(eq(swarms.id, swarm.id)))[0]!;
  assert.equal(paused.status, "paused");
  assert.equal(paused.pausedReason, "plan_limit", "so the header can say why, and the banner can say what to do");

  runLimit = 100;
  const resumed = await tickSwarm(ctx, swarm.id);
  assert.equal(resumed?.workerRunIds.length, 2, "the two leaves that were waiting start, without anybody asking");
  const back = (await db.select().from(swarms).where(eq(swarms.id, swarm.id)))[0]!;
  assert.notEqual(back.status, "paused", "and the swarm is no longer waiting on the plan");
  assert.equal(back.pausedReason, null);
  /* Blocked: the first two workers never reported, so their leaves failed. */
  assert.equal(back.status, "blocked");
});

/** Hours are metered from this, on the executor's single terminal path. */
test("every swarm run is announced to the deployment exactly once", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };

  await markCancelled(ctx, swarm.plannerRunId);
  assert.deepEqual(finished, [swarm.plannerRunId], "a cancelled run still spent the time it spent");

  // The compare and set behind the announcement keeps two loops driving one
  // run from announcing it twice.
  await markCancelled(ctx, swarm.plannerRunId);
  assert.deepEqual(finished, [swarm.plannerRunId], "and the second attempt announces nothing");
});

test("a Sprite provider failure before the agent starts is neither charged nor announced", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };
  const workingDrivers = ctx.drivers;
  const failingDriver = new LocalProcessDriver();
  failingDriver.provision = async () => {
    const outage = new Error("control plane unavailable");
    outage.name = "APIError";
    throw outage;
  };
  ctx.drivers = singleDriver(failingDriver);
  try {
    await executeRun(ctx, swarm.plannerRunId);
  } finally {
    ctx.drivers = workingDrivers;
  }

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  assert.equal(run!.status, "failed");
  assert.equal(run!.billable, false);
  assert.equal(run!.costUsd, null);
  assert.equal(run!.costTier, null);
  assert.deepEqual(finished, [], "the agent-hour meter is not told about work that never started");

  const [uncharged] = await db.select().from(swarms).where(eq(swarms.id, swarm.id));
  assert.equal(Number(uncharged!.spentMeasuredUsd), 0);
  assert.equal(Number(uncharged!.spentEstimatedUsd), 0);
  assert.equal(Number(uncharged!.spentAssumedUsd), 0);
});

test("a checkout git refused is the project's, so it is billed", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };
  const workingDrivers = ctx.drivers;
  const failingDriver = new LocalProcessDriver();
  failingDriver.provision = async () => {
    const stderr = "remote: Repository not found.\nfatal: repository 'https://github.com/acme/app.git/' not found";
    throw new ProvisionFailure(
      "local-process",
      "checkout",
      "project",
      Object.assign(new Error(`could not prepare app: ${stderr}`), { stderr }),
    );
  };
  ctx.drivers = singleDriver(failingDriver);
  try {
    await executeRun(ctx, swarm.plannerRunId);
  } finally {
    ctx.drivers = workingDrivers;
  }

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  assert.equal(run!.status, "failed");
  assert.match(run!.error ?? "", /Repository not found/, "the record says what git said");
  assert.equal(run!.billable, true, "GitHub refusing the repository is not a sandbox failure");
  assert.deepEqual(finished, [swarm.plannerRunId]);
});

test("a sandbox whose stream breaks under the agent is not billed", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };
  const workingDrivers = ctx.drivers;
  const breakingDriver = new LocalProcessDriver();
  const exec = breakingDriver.exec.bind(breakingDriver);
  breakingDriver.exec = (handle, argv, opts) => {
    // Only the agent's exec carries the run as its session key.
    if (opts?.sessionKey !== swarm.plannerRunId) return exec(handle, argv, opts);
    return (async function* () {
      throw new Error("the exec socket closed");
    })();
  };
  ctx.drivers = singleDriver(breakingDriver);
  try {
    await executeRun(ctx, swarm.plannerRunId);
  } finally {
    ctx.drivers = workingDrivers;
  }

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  assert.equal(run!.status, "failed");
  assert.match(run!.error ?? "", /^exec failed: /);
  assert.equal(run!.billable, false);
  assert.deepEqual(finished, [], "the agent-hour meter is not told about a machine that failed");
});

/** Runs the planner against a driver whose agent exec plays `chunks`. */
async function runPlannerOn(chunks: ExecChunk[]) {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };
  const workingDrivers = ctx.drivers;
  const scripted = new LocalProcessDriver();
  const exec = scripted.exec.bind(scripted);
  scripted.exec = (handle, argv, opts) => {
    if (opts?.sessionKey !== swarm.plannerRunId) return exec(handle, argv, opts);
    return (async function* () {
      yield* chunks;
    })();
  };
  ctx.drivers = singleDriver(scripted);
  try {
    await executeRun(ctx, swarm.plannerRunId);
  } finally {
    ctx.drivers = workingDrivers;
  }
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  return run!;
}

const REFUSED_WORDS = "the sandbox did not accept the exec connection, and it stayed that way through the retries";

test("a sandbox that says it never started the agent is not billed", async () => {
  const run = await runPlannerOn([
    { kind: "stderr", data: REFUSED_WORDS },
    { kind: "exit", exitCode: -1, neverStarted: "refused" },
  ]);
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", new RegExp(`^${SANDBOX_REFUSED_AGENT_PREFIX}`));
  assert.equal(run.billable, false);
  assert.deepEqual(finished, []);
});

test("an agent that prints the sandbox's words is still billed", async () => {
  const run = await runPlannerOn([
    { kind: "stderr", data: REFUSED_WORDS },
    { kind: "exit", exitCode: -1 },
  ]);
  assert.equal(run.status, "failed");
  assert.doesNotMatch(run.error ?? "", new RegExp(`^${SANDBOX_REFUSED_AGENT_PREFIX}`));
  assert.equal(run.billable, true, "only the driver's exit can say the agent never started");
});

test("a CLI the sandbox does not have is not billed, and an agent that worked and exited 127 is", async () => {
  const missing = await runPlannerOn([{ kind: "exit", exitCode: 127 }]);
  assert.match(missing.error ?? "", /is not installed/);
  assert.equal(missing.billable, false);

  const worked = await runPlannerOn([
    { kind: "stdout", data: '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Working on it."}]}}\n' },
    { kind: "stderr", data: "sh: 1: some-tool: not found" },
    { kind: "exit", exitCode: 127 },
  ]);
  assert.doesNotMatch(worked.error ?? "", /is not installed/);
  assert.equal(worked.billable, true, "the agent ran, so its exit status is the work's");
});

test("a swarm run records the provider that made its machine", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };
  const recorded = recordingAnalytics();
  const previousAnalytics = ctx.analytics;
  ctx.analytics = recorded.analytics;
  try {
    await executeRun(ctx, swarm.plannerRunId);
  } finally {
    ctx.analytics = previousAnalytics;
  }

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  assert.equal(run!.type, "swarm");
  assert.equal(run!.sandboxProvider, "local-process");
  const provisioned = recorded.events.filter((e) => e.event === SANDBOX_PROVISIONED_EVENT);
  assert.equal(provisioned.length, 1);
  assert.equal(provisioned[0]?.properties?.run_id, swarm.plannerRunId);
  assert.equal(provisioned[0]?.properties?.role, "planner");
  assert.equal(provisioned[0]?.properties?.run_type, "swarm");
  assert.equal(provisioned[0]?.properties?.swarm_id, swarm.id);
});

/** A stopped run's cost must reach the ledger, as its hours do. */
test("a stopped run with no reported cost stays unreported", async () => {
  const created = await createSwarm();
  const swarm = (await created.json()) as { id: string; plannerRunId: string };

  await markCancelled(ctx, swarm.plannerRunId);

  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, swarm.plannerRunId));
  assert.equal(run!.status, "cancelled");
  assert.equal(run!.costTier, null);
  assert.equal(run!.costUsd, null, "unknown cost is distinct from a measured zero");

  const [charged] = await db.select().from(swarms).where(eq(swarms.id, swarm.id));
  assert.equal(Number(charged!.spentAssumedUsd), 0);

  // Once: the same compare and set guards it.
  await markCancelled(ctx, swarm.plannerRunId);
  const [again] = await db.select().from(swarms).where(eq(swarms.id, swarm.id));
  assert.equal(Number(again!.spentAssumedUsd), 0, "a second stop does not add a charge");
});

/** Local mode has no organization, so the plan is asked nothing. */
test("a project with no organization asks the plan nothing", async () => {
  const [personal] = await db
    .insert(projects)
    .values({ ownerId: ctx.userId!, organizationId: null, name: "Personal", defaultBranch: "main" })
    .returning();
  await db.insert(repositories).values({
    projectId: personal!.id,
    name: "app",
    localPath: "/tmp/personal",
    defaultBranch: "main",
    position: 0,
  });

  asked = [];
  const res = await post("/api/swarms", { projectId: personal!.id, title: "Mine", goal: "just me" });
  assert.equal(res.status, 201, await res.clone().text());
  assert.deepEqual(asked, [], "nothing to charge, and nobody to charge it to");
});
