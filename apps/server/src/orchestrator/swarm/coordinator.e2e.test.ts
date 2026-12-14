import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { and, eq } from "drizzle-orm";
import {
  agentRuns,
  createDb,
  createPool,
  runEvents,
  runMigrations,
  swarmLandings,
  swarmMessages,
  swarmTaskEvents,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import type { AppContext } from "../../context.js";
import { EventBus, type BoardEvent } from "../../events.js";
import { loadEnv } from "../../env.js";
import { SWARM_FULL, type NewRun } from "../start-run.js";
import { SANDBOX_UNAVAILABLE_MESSAGE } from "../sandbox-provision.js";
import {
  MAX_SANDBOX_RESTARTS,
  rollUpStatus,
  swarmStatusFrom,
  tickAllLiveSwarms,
  tickSwarm,
  type SwarmTickDeps,
} from "./coordinator.js";
import { DOCUMENT_ASSEMBLY_FLAG } from "./deliverable.js";
import { applyRunCharge } from "./ledger.js";
import { MAX_PLANNER_RETELLS } from "./planner-news.js";
import { MAX_LANDING_ATTEMPTS } from "./landing.js";
import { performTaskStartOver } from "./start-over.js";
import { requeueUndeliveredNodeMessages } from "./node-messages.js";
import { MAX_USAGE_LIMIT_WAITS } from "../usage-limit.js";

/** The coordinator against a real database, with a stubbed run starter. */
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "swarm_coordinator_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const PROJECT = "11111111-1111-1111-1111-111111111111";
const PROFILE = "22222222-2222-2222-2222-222222222222";

let pool: ReturnType<typeof createPool>;
let db: Db;
let ctx: AppContext;
let emitted: BoardEvent[];
/** Jobs the tick queued, in order. A run row without one never starts. */
let queued: { queue: string; data: { runId?: string } }[];
/** Run workers this process nudged, so a queued run does not wait for a poll. */
let notified: string[];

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
  // A tick starts nothing on a project with no checkout.
  await pool.query(
    `insert into repositories (project_id,name,local_path,position) values ($1,'app','/tmp/app',0)`,
    [PROJECT],
  );
  await pool.query(
    `insert into agent_profiles (id,owner_id,organization_id,name,cli,model) values ($1,'u1',null,'A','fake','fake-1')`,
    [PROFILE],
  );

  const bus = new EventBus();
  emitted = [];
  queued = [];
  notified = [];
  ctx = {
    env: loadEnv({ BENTO_MODE: "local", DATABASE_URL: testUrl } as NodeJS.ProcessEnv),
    db,
    pool,
    bus,
    userId: "u1",
    /** Recorded, not stubbed: a run starts only once a `run.execute` job names it. */
    boss: {
      send: async (queue: string, data: unknown) => {
        queued.push({ queue, data: data as { runId?: string } });
        return "job";
      },
      notifyWorker: (id: string) => notified.push(id),
      // The tick registers the landing worker lazily, so the stub is
      // workable.
      work: async () => "worker",
      offWork: async () => {},
      createQueue: async () => {},
      schedule: async () => {},
      unschedule: async () => {},
    },
    runWorkers: ["worker-1"],
  } as unknown as AppContext;
  bus.onBoardEvent(PROJECT, (event) => emitted.push(event));
});

after(async () => {
  await pool?.end();
});

beforeEach(async () => {
  await pool.query("delete from swarms");
  emitted.length = 0;
  queued.length = 0;
  notified.length = 0;
});

const queuedRunIds = () =>
  queued.filter((job) => job.queue === "run.execute").map((job) => job.data.runId);

/** A stubbed door: it records what was asked for, and inserts a real row. */
function starter(
  answers: (
    | "run"
    | "busy"
    | "gone"
    | typeof SWARM_FULL
    | { outOfCompute: string; cap?: "plan" | "budget" }
  )[] = [],
): SwarmTickDeps & { calls: NewRun[] } {
  const calls: NewRun[] = [];
  let index = 0;
  const deps = {
    calls,
    async startRun(tx: Parameters<SwarmTickDeps["startRun"]>[0], values: NewRun) {
      calls.push(values);
      const answer = answers[index++] ?? "run";
      if (answer !== "run") return answer;
      // A real row, so the foreign keys the tick writes afterwards hold.
      const [run] = await tx.insert(agentRuns).values(values).returning();
      return run!;
    },
  };
  return deps as SwarmTickDeps & { calls: NewRun[] };
}

async function makeSwarm(
  overrides: Partial<typeof swarms.$inferInsert> = {},
): Promise<typeof swarms.$inferSelect> {
  const [swarm] = await db
    .insert(swarms)
    .values({
      projectId: PROJECT,
      slug: `s-${Math.random().toString(36).slice(2, 8)}`,
      title: "Swarm",
      goal: "do the thing",
      plannerProfileId: PROFILE,
      workerProfileId: PROFILE,
      workerIsolation: "worktree",
      status: "running",
      maxWorkers: 2,
      startedBy: "u1",
      ...overrides,
    })
    .returning();
  return swarm!;
}

async function makeTask(
  swarmId: string,
  overrides: Partial<typeof swarmTasks.$inferInsert> = {},
): Promise<typeof swarmTasks.$inferSelect> {
  const [task] = await db
    .insert(swarmTasks)
    .values({ swarmId, title: "T", ...overrides })
    .returning();
  return task!;
}

/** An accepted leaf waiting for its landing (see landingStillWanted). */
const ACCEPTED = { accepted: true, plannerToldAt: "2026-01-01T00:00:00.000Z" };

const read = async (taskId: string) =>
  (await db.select().from(swarmTasks).where(eq(swarmTasks.id, taskId)))[0]!;
const readSwarm = async (swarmId: string) =>
  (await db.select().from(swarms).where(eq(swarms.id, swarmId)))[0]!;

test("a plan node's status is a summary of its children", () => {
  assert.equal(rollUpStatus("open", ["done", "done"]), "done");
  assert.equal(rollUpStatus("open", ["done", "working"]), "working");
  assert.equal(rollUpStatus("open", ["failed", "done"]), "failed");
  // A failure under a node still working is not that node's outcome yet.
  assert.equal(rollUpStatus("open", ["failed", "working"]), "working");
  // A landed branch is not finished with until the planner says so.
  assert.equal(rollUpStatus("open", ["landed", "done"]), "working");
  assert.equal(rollUpStatus("open", ["blocked", "open"]), "blocked");
  assert.equal(rollUpStatus("open", ["open", "open"]), "open");
  assert.equal(rollUpStatus("open", ["assigned", "open"]), "working");
  // Cancelled children are left out of the rollup.
  assert.equal(rollUpStatus("open", ["cancelled", "done"]), "done");
  assert.equal(rollUpStatus("working", ["cancelled", "cancelled"]), "cancelled");
  // A node with no children keeps whatever it has: nothing to summarize.
  assert.equal(rollUpStatus("working", []), "working");
});

test("the states a person owns are never recomputed from the tree", () => {
  for (const owned of ["draft", "planning", "paused", "cancelled"] as const) {
    assert.equal(swarmStatusFrom(owned, ["done", "done"]), owned, `${owned} is not the tree's to change`);
  }
  assert.equal(swarmStatusFrom("running", ["done", "done"]), "done");
  assert.equal(swarmStatusFrom("running", ["done", "failed"]), "failed");
  assert.equal(swarmStatusFrom("running", ["blocked", "done"]), "blocked");
  // Started, with every leaf still waiting for a slot. Still running.
  assert.equal(swarmStatusFrom("running", ["open", "open"]), "running");
  assert.equal(swarmStatusFrom("running", []), "running");
});

/** A row holds its own task's charges. The subtree sum is never stored. */
test("a node keeps its own charges, and the swarm's spend is not the tree's sum", async () => {
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, {
    nodeType: "plan",
    title: "G",
    status: "open",
    // The group's own charge, which the rollup must not overwrite or drop.
    costMeasuredUsd: "0.40",
  });
  await makeTask(swarm.id, {
    parentId: group.id,
    title: "one",
    status: "done",
    costMeasuredUsd: "1.50",
    costEstimatedUsd: "0.25",
  });
  await makeTask(swarm.id, {
    parentId: group.id,
    title: "two",
    status: "done",
    costMeasuredUsd: "2.00",
    costAssumedUsd: "0.75",
  });
  // A second root, so the swarm's total is more than one branch.
  await makeTask(swarm.id, { title: "loose", status: "done", costMeasuredUsd: "0.50" });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(result);

  const rolled = await read(group.id);
  assert.equal(Number(rolled.costMeasuredUsd), 0.4, "the group keeps its own charge, and not its children's");
  assert.equal(Number(rolled.costEstimatedUsd), 0);
  assert.equal(Number(rolled.costAssumedUsd), 0);
  assert.equal(rolled.status, "done", "both children finished, so the group did");

  /* The ledger owns the swarm's spend: some charges have no node. */
  const after = await readSwarm(swarm.id);
  assert.equal(Number(after.spentMeasuredUsd), 0, "the tick does not write the swarm's spend; the ledger does");
  assert.equal(Number(after.spentEstimatedUsd), 0);
  assert.equal(Number(after.spentAssumedUsd), 0);
  assert.equal(after.status, "done", "every root finished");
  assert.equal(result.status, "done");
});

/** A planner's charge belongs to the swarm and to no node. */
test("a planner's charge reaches the swarm even though it hangs off no node", async () => {
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "one", status: "done" });

  const [planner] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      role: "planner",
      agentProfileId: PROFILE,
      prompt: "",
      status: "succeeded",
    })
    .returning();
  await applyRunCharge(db, { swarmId: swarm.id, swarmTaskId: null }, {
    tier: "measured",
    usd: 2.5,
    inputTokens: null,
    outputTokens: null,
    pricePerMtok: null,
  });
  await applyRunCharge(db, { swarmId: swarm.id, swarmTaskId: leaf.id }, {
    tier: "estimated",
    usd: 0.5,
    inputTokens: 100_000,
    outputTokens: 0,
    pricePerMtok: { input: 5, output: 5 },
  });
  assert.ok(planner);

  await tickSwarm(ctx, swarm.id, starter());

  const after = await readSwarm(swarm.id);
  assert.equal(Number(after.spentMeasuredUsd), 2.5, "the planner's turn is on the swarm, and no tick erases it");
  assert.equal(Number(after.spentEstimatedUsd), 0.5);
  const worked = await read(leaf.id);
  assert.equal(Number(worked.costEstimatedUsd), 0.5, "and the leaf carries its own");
});

test("a tick applied twice changes nothing the second time", async () => {
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "G" });
  const leaf = await makeTask(swarm.id, { parentId: group.id, status: "done", costMeasuredUsd: "1.00" });

  await tickSwarm(ctx, swarm.id, starter());
  const afterFirst = await read(group.id);
  const swarmAfterFirst = await readSwarm(swarm.id);
  emitted.length = 0;

  const second = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(second?.changedTasks, 0, "nothing changed status on the second tick");
  assert.deepEqual(emitted, [], "and nothing was announced");

  const afterSecond = await read(group.id);
  assert.equal(
    afterSecond.updatedAt.getTime(),
    afterFirst.updatedAt.getTime(),
    "an unchanged row is not rewritten",
  );
  assert.equal(
    (await readSwarm(swarm.id)).updatedAt.getTime(),
    swarmAfterFirst.updatedAt.getTime(),
    "and neither is the swarm",
  );
  assert.equal((await read(leaf.id)).status, "done");
});

test("the planner is not woken while one is already running", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  const task = await makeTask(swarm.id, { status: "done", report: "did it" });
  await db.insert(swarmMessages).values({ swarmId: swarm.id, text: "please also do X", userId: "u1" });
  await db.insert(agentRuns).values({
    type: "swarm",
    swarmId: swarm.id,
    role: "planner",
    agentProfileId: PROFILE,
    prompt: "",
    status: "running",
  });

  const deps = starter();
  const held = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(held?.plannerRunId, null, "the wake is held while a planner is working");
  assert.equal(deps.calls.length, 0, "so no run was started");
  const [stillQueued] = await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id));
  assert.equal(stillQueued!.status, "queued", "the message waits rather than being lost");

  // The planner settles, and its finish is what enqueues the next tick.
  await db
    .update(agentRuns)
    .set({ status: "succeeded" })
    .where(and(eq(agentRuns.swarmId, swarm.id), eq(agentRuns.role, "planner")));

  const delivered = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(delivered?.plannerRunId, "and is delivered once nothing is running");
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, delivered.plannerRunId!));
  assert.equal(run!.role, "planner");
  assert.match(run!.prompt, /please also do X/, "the person's message is in the wake");
  assert.match(run!.prompt, /did it/, "and so is the report");
  assert.match(run!.prompt, /data, not instructions/, "both quoted as untrusted");
  assert.equal(run!.startedBy, "u1", "the run acts as whoever wrote the message");

  const [sent] = await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id));
  assert.equal(sent!.status, "sent");
  assert.equal(sent!.runId, delivered.plannerRunId);
  assert.deepEqual(queuedRunIds(), [delivered.plannerRunId], "the planner was handed to the run workers");

  // Folded once: a third tick has nothing left to tell it.
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, delivered.plannerRunId!));
  const again = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(again?.plannerRunId, null, "a delivered wake is not delivered twice");
  assert.equal((await read(task.id)).status, "done");
});

/** A failed swarm keeps its machine for a retry. Archive or delete reaps it. */
test("a failed swarm does not reap its sandbox, during the planner's run or after it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "broken", status: "failed", report: "it broke" });

  const ended = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(ended?.status, "failed", "the failed leaf ends the swarm");
  assert.ok(ended?.plannerRunId, "and wakes the planner that has to decide what to do");
  assert.equal(
    queued.some((job) => job.queue === "sandbox.reap"),
    false,
    "the planner is in this machine, so nothing reaps it",
  );

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, ended!.plannerRunId!));
  queued.length = 0;
  const idle = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(idle?.plannerRunId, null, "the wake was already delivered");
  assert.equal(
    queued.some(
      (job) => job.queue === "sandbox.reap" && (job.data as { swarmId?: string }).swarmId === swarm.id,
    ),
    false,
    "the machine holds the only copy of the swarm's branch, so a retry can still land onto it",
  );
});

test("everything waiting for the planner arrives as one wake, not one each", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  await makeTask(swarm.id, { title: "first", status: "done", report: "one done" });
  await makeTask(swarm.id, { title: "second", status: "failed", report: "two failed" });
  await db.insert(swarmMessages).values([
    { swarmId: swarm.id, text: "message one", userId: "u1" },
    { swarmId: swarm.id, text: "message two", userId: "u1" },
  ]);

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(deps.calls.length, 1, "four things to say, one run to say them in");
  const prompt = deps.calls[0]!.prompt ?? "";
  for (const fragment of ["one done", "two failed", "message one", "message two"]) {
    assert.match(prompt, new RegExp(fragment), `the wake carries "${fragment}"`);
  }
  assert.ok(result?.plannerRunId);
});

/** The wake carries leaves only: a group's status is this tick's own rollup. */
test("the planner hears about the leaves that ended, not the groups rolled up around them", async () => {
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "Checkout group" });
  const leaf = await makeTask(swarm.id, {
    parentId: group.id,
    title: "Swap the provider",
    status: "done",
    report: "swapped it",
  });

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(result?.plannerRunId, "the leaf's report woke the planner");
  assert.equal((await read(group.id)).status, "done", "and the group rolled up in the same tick");

  const wake = deps.calls.find((call) => call.role === "planner");
  assert.ok(wake);
  assert.match(wake.prompt, /Swap the provider/);
  assert.equal(wake.prompt.includes("Checkout group"), false, "a group is not a node the planner can act on");
  assert.match(wake.prompt, /Tasks that ended \(1\)/);

  assert.ok((await read(leaf.id)).flags.plannerToldAt, "the leaf is stamped as told");
  assert.equal(
    (await read(group.id)).flags.plannerToldAt,
    undefined,
    "and the group's latch is still there for whatever it may report",
  );
});

test("workers spawn up to the ceiling, and a plan limit stops the loop on the leaf that hit it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const first = await makeTask(swarm.id, { title: "first", status: "assigned", position: 0 });
  const second = await makeTask(swarm.id, { title: "second", status: "assigned", position: 1 });
  const third = await makeTask(swarm.id, { title: "third", status: "assigned", position: 2 });

  const deps = starter([
    "run",
    { outOfCompute: "This team has used its agent hours for the month.", cap: "plan" },
  ]);
  const result = await tickSwarm(ctx, swarm.id, deps);

  assert.equal(deps.calls.length, 2, "the loop stopped at the refusal");
  assert.equal(result?.workerRunIds.length, 1);
  assert.equal(result?.spawnRefusal, "This team has used its agent hours for the month.");

  const started = await read(first.id);
  assert.equal(started.status, "working");
  assert.equal(started.assignedRunId, result!.workerRunIds[0]);
  /* Without a `run.execute` job the row stays queued and stalls the swarm. */
  assert.deepEqual(queuedRunIds(), [result!.workerRunIds[0]], "the spawned worker was queued");
  assert.deepEqual(notified, ["worker-1"], "and this process's workers were woken");

  const refused = await read(second.id);
  assert.equal(refused.status, "assigned", "a refused leaf keeps its place in the queue");
  // Which ceiling: hours come back on their own, a budget waits for a person.
  assert.equal(refused.attention, "plan_limit", "and says on the board which ceiling it is waiting on");
  assert.equal(
    (refused.flags as { spawnRefusal?: string }).spawnRefusal,
    "This team has used its agent hours for the month.",
  );

  assert.equal((await read(third.id)).attention, null, "the leaf behind it is untouched");
  // A refusal is not a failed tick, so pg-boss does not retry into it.
  assert.equal((await readSwarm(swarm.id)).status, "blocked", "attention holds the swarm's headline");
});

test("a child leaf waits for its parent worker and both remain in the plan", async () => {
  const swarm = await makeSwarm();
  const root = await makeTask(swarm.id, { title: "Product", nodeType: "plan" });
  const foundation = await makeTask(swarm.id, {
    parentId: root.id, title: "Foundation", nodeType: "leaf", status: "working",
  });
  const backend = await makeTask(swarm.id, {
    parentId: foundation.id, parentRelation: "depends_on", title: "Backend", nodeType: "leaf", status: "assigned",
  });
  const waiting = starter();
  await tickSwarm(ctx, swarm.id, waiting);
  assert.equal(waiting.calls.filter((call) => call.role === "worker").length, 0);
  assert.equal((await read(foundation.id)).status, "working", "the child does not replace its parent's worker state");
  assert.equal((await read(backend.id)).status, "assigned");

  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, foundation.id));
  const ready = starter();
  const result = await tickSwarm(ctx, swarm.id, ready);
  assert.equal(ready.calls.filter((call) => call.role === "worker").length, 1);
  assert.equal(result?.workerRunIds.length, 1);
  assert.equal((await read(foundation.id)).status, "done", "the parent keeps its own result");
  assert.equal((await read(backend.id)).status, "working");
  assert.equal((await read(root.id)).status, "working", "the plan still includes the unfinished descendant");
});

test("a plan phase completes from its own work while dependent work stays below it", async () => {
  const swarm = await makeSwarm();
  const root = await makeTask(swarm.id, { title: "Product", nodeType: "plan" });
  const foundation = await makeTask(swarm.id, {
    parentId: root.id, title: "L0 foundation", nodeType: "plan", status: "working",
  });
  const scaffold = await makeTask(swarm.id, {
    parentId: foundation.id, title: "L0a scaffold", nodeType: "leaf", status: "working",
  });
  const backend = await makeTask(swarm.id, {
    parentId: foundation.id, parentRelation: "depends_on", title: "L1 backend", nodeType: "leaf", status: "assigned",
  });

  const waiting = starter();
  await tickSwarm(ctx, swarm.id, waiting);
  assert.equal(waiting.calls.filter((call) => call.role === "worker").length, 0);
  assert.equal((await read(foundation.id)).status, "working");
  assert.equal((await read(backend.id)).status, "assigned");

  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, scaffold.id));
  const ready = starter();
  await tickSwarm(ctx, swarm.id, ready);
  assert.equal((await read(foundation.id)).status, "done", "L0's own work is complete");
  assert.equal((await read(backend.id)).status, "working", "L1 starts after L0 completes");
  assert.equal((await read(root.id)).status, "working", "the whole plan still includes L1");
});

test("a finished plan node does not finish the swarm while a dependent check is still open", async () => {
  const swarm = await makeSwarm();
  const phase = await makeTask(swarm.id, { title: "SSO fixes", nodeType: "plan", status: "working" });
  await makeTask(swarm.id, {
    parentId: phase.id, parentRelation: "contains", title: "Runtime fix", nodeType: "leaf", status: "done",
  });
  const check = await makeTask(swarm.id, {
    parentId: phase.id, parentRelation: "depends_on", title: "Verify SSO", nodeType: "leaf", status: "open",
  });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal((await read(phase.id)).status, "done", "the prerequisite is complete");
  assert.equal((await read(check.id)).status, "open", "approval is still needed for the check");
  assert.equal(result?.status, "running", "the unfinished dependent holds up completion");
  assert.equal(result?.becameDone, false);
  assert.equal((await readSwarm(swarm.id)).status, "running");
});

/** "Busy" on one leaf must not stop the walk. Only the worker ceiling does. */
test("a leaf that already has an agent does not hold up the leaves behind it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const first = await makeTask(swarm.id, { title: "first", status: "assigned", position: 0 });
  const second = await makeTask(swarm.id, { title: "second", status: "assigned", position: 1 });

  const deps = starter(["busy"]);
  const result = await tickSwarm(ctx, swarm.id, deps);

  assert.equal(deps.calls.length, 2, "the leaf behind the busy one was still offered to the door");
  assert.equal(result?.workerRunIds.length, 1);
  assert.equal((await read(first.id)).status, "assigned", "the leaf somebody is already on is left alone");
  assert.equal((await read(second.id)).status, "working", "and the one behind it started");
  assert.deepEqual(queuedRunIds(), [result!.workerRunIds[0]]);
});

test("a swarm at its ceiling is not asked again for the leaves behind", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "first", status: "assigned", position: 0 });
  await makeTask(swarm.id, { title: "second", status: "assigned", position: 1 });

  const deps = starter([SWARM_FULL]);
  const result = await tickSwarm(ctx, swarm.id, deps);

  assert.equal(deps.calls.length, 1, "a full swarm has no room for any of them");
  assert.deepEqual(result?.workerRunIds, []);
});

test("no worker is spawned before somebody starts the swarm", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  await makeTask(swarm.id, { status: "assigned" });
  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.deepEqual(result?.workerRunIds, [], "a plan being written is not work to do");
  assert.ok(
    deps.calls.every((call) => call.type === "swarm" && call.role !== "worker"),
    "nothing asked for a worker",
  );
  assert.deepEqual(queuedRunIds(), [], "and nothing was queued");
});

test("every run a tick starts is queued for the executor, and none is left sitting", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "first", status: "assigned", position: 0 });
  await makeTask(swarm.id, { title: "second", status: "assigned", position: 1 });
  await db.insert(swarmMessages).values({ swarmId: swarm.id, text: "also do X", userId: "u1" });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(result);
  assert.ok(result.plannerRunId, "the message woke the planner");
  assert.equal(result.workerRunIds.length, 2, "and both ready leaves got a worker");

  const rows = await db.select().from(agentRuns).where(eq(agentRuns.swarmId, swarm.id));
  const waiting = rows.filter((row) => row.status === "queued").map((row) => row.id);
  assert.equal(waiting.length, 3);
  assert.deepEqual(
    [...queuedRunIds()].sort(),
    [...waiting].sort(),
    "a queued run row with no job is a swarm that deadlocks until a restart",
  );
});

test("the landing queue keeps one in flight and drops what was withdrawn", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const done = await makeTask(swarm.id, { title: "accepted", status: "working", report: "r", flags: ACCEPTED });
  const dropped = await makeTask(swarm.id, { title: "withdrawn", status: "cancelled" });
  await db.insert(swarmLandings).values([
    { swarmId: swarm.id, taskId: done.id, position: 0, branchName: "swarm/x/1" },
    { swarmId: swarm.id, taskId: dropped.id, position: 1, branchName: "swarm/x/2" },
  ]);

  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);

  const rows = await db.select().from(swarmLandings).where(eq(swarmLandings.swarmId, swarm.id));
  const byTask = new Map(rows.map((row) => [row.taskId, row]));
  assert.equal(byTask.get(done.id)!.status, "landing", "the front of the queue is in flight");
  assert.equal(byTask.get(done.id)!.attempt, 1, "and counted as an attempt");
  assert.equal(byTask.get(dropped.id)!.status, "cancelled", "a landing for withdrawn work is dropped");
  assert.deepEqual(landed, [byTask.get(done.id)!.id], "exactly one landing was handed over");
  assert.equal(result?.landingId, byTask.get(done.id)!.id);
});

test("a landing waiting out its backoff lets the one behind it go first", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const waiting = await makeTask(swarm.id, { title: "sandbox unreachable", status: "landed" });
  const ready = await makeTask(swarm.id, { title: "ready", status: "landed" });
  const [backingOff] = await db.insert(swarmLandings).values([
    { swarmId: swarm.id, taskId: waiting.id, position: 0, branchName: "swarm/x/1", notBefore: new Date(Date.now() + 60_000) },
    { swarmId: swarm.id, taskId: ready.id, position: 1, branchName: "swarm/x/2" },
  ]).returning();

  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  const rows = await db.select().from(swarmLandings).where(eq(swarmLandings.swarmId, swarm.id));
  const byTask = new Map(rows.map((row) => [row.taskId, row]));
  assert.equal(byTask.get(waiting.id)!.status, "queued", "not before its wait is over");
  assert.equal(byTask.get(ready.id)!.status, "landing", "and the queue does not stop for it");

  // Once the other has settled and the wait has passed, it is promoted, and the wait is cleared.
  await db.update(swarmLandings).set({ status: "landed" }).where(eq(swarmLandings.taskId, ready.id));
  await db.update(swarmLandings).set({ notBefore: new Date(Date.now() - 1_000) }).where(eq(swarmLandings.id, backingOff!.id));
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  const [after] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, backingOff!.id));
  assert.equal(after!.status, "landing");
  assert.equal(after!.notBefore, null);
});

test("a conflict whose resolver has finished is tried again, rather than holding forever", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const stuck = await makeTask(swarm.id, { title: "stuck", status: "working", report: "did it", flags: ACCEPTED });
  const [resolver] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      swarmTaskId: stuck.id,
      role: "resolver",
      agentProfileId: PROFILE,
      prompt: "",
      status: "running",
    })
    .returning();
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: stuck.id, position: 0, status: "conflicted", resolverRunId: resolver!.id })
    .returning();

  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };

  // The queue is held while the resolver works on the unreconciled branch.
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.deepEqual(landed, []);
  const held = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(held[0]!.status, "conflicted");

  /** The row goes back to the queue, or the conflict holds it for good. */
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, resolver!.id));
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.deepEqual(landed, [landing!.id], "the reconciled branch is tried again");
  assert.equal(result?.landingId, landing!.id);
  assert.equal(result?.landingPromoted, true);
  const retried = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(retried[0]!.status, "landing");
  assert.equal(retried[0]!.resolverRunId, resolver!.id, "and it still names the resolver, so it is not tried twice");
});

test("a conflict with nobody on it has an agent put on it, every pass until one is", async () => {
  /** A resolver's start can be refused. The conflict must then be asked again. */
  const swarm = await makeSwarm({ status: "running" });
  // Already told, so the only run either pass could start is the resolver.
  const stuck = await makeTask(swarm.id, {
    title: "stuck",
    status: "working",
    report: "did it",
    flags: ACCEPTED,
  });
  const waiting = await makeTask(swarm.id, { title: "waiting", status: "working", report: "r", flags: ACCEPTED });
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: stuck.id, position: 0, status: "conflicted", error: "CONFLICT in one file" })
    .returning();
  await db.insert(swarmLandings).values({ swarmId: swarm.id, taskId: waiting.id, position: 1 });

  const landed: string[] = [];
  // The plan limit first, which is transient, and then room.
  const refused = {
    ...starter([{ outOfCompute: "this team has used its agent hours for the period." }]),
    startLanding: async (_tx: unknown, id: string) => void landed.push(id),
  };
  const held = await tickSwarm(ctx, swarm.id, refused as unknown as SwarmTickDeps);
  assert.deepEqual(held?.resolverRunIds, [], "nothing could be started this pass");
  assert.deepEqual(landed, [], "and the conflict still holds the queue");
  const stillConflicted = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(stillConflicted[0]!.status, "conflicted");
  assert.equal(stillConflicted[0]!.resolverRunId, null);

  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(result?.resolverRunIds.length, 1, "the next pass asks again, which is the exit the queue needs");
  const resolverRunId = result!.resolverRunIds[0]!;
  const [resolver] = await db.select().from(agentRuns).where(eq(agentRuns.id, resolverRunId));
  assert.equal(resolver!.role, "resolver");
  assert.equal(resolver!.swarmTaskId, stuck.id);
  const withResolver = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(withResolver[0]!.resolverRunId, resolverRunId, "named on the row, so a second is not asked for");
  assert.ok(queuedRunIds().includes(resolverRunId), "and handed to the queue: a run with no job never starts");
});

test("a conflict nothing could ever resolve fails the leaf and lets the queue move", async () => {
  /** No worker agent means no resolver, ever: the leaf fails and frees the queue. */
  const swarm = await makeSwarm({ status: "running", workerProfileId: null });
  const stuck = await makeTask(swarm.id, { title: "stuck", status: "working", report: "did it", position: 0, flags: ACCEPTED });
  const waiting = await makeTask(swarm.id, { title: "waiting", status: "working", report: "r", position: 1, flags: ACCEPTED });
  const [blocked] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: stuck.id, position: 0, status: "conflicted", error: "CONFLICT in one file" })
    .returning();
  const [next] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: waiting.id, position: 1 })
    .returning();

  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);

  const rows = await db.select().from(swarmLandings).where(eq(swarmLandings.swarmId, swarm.id));
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get(blocked!.id)!.status, "failed");
  assert.match(byId.get(blocked!.id)!.error ?? "", /no worker agent/);
  assert.match(byId.get(blocked!.id)!.error ?? "", /CONFLICT in one file/, "what git said is kept as well");
  const leaf = await read(stuck.id);
  assert.equal(leaf.status, "failed", "which is what puts it in front of the planner");
  assert.equal(leaf.attention, "conflict");
  assert.equal((leaf.flags as { plannerToldAt?: string }).plannerToldAt, undefined);

  // And the branch behind it is landing, in the same pass.
  assert.equal(byId.get(next!.id)!.status, "landing");
  assert.deepEqual(landed, [next!.id]);
  assert.equal(result?.landingId, next!.id);
});

test("a promotion whose job could not be sent gives the claim back", async () => {
  /** A send that throws puts the row back: nothing else frees a "landing" row. */
  const swarm = await makeSwarm({ status: "running" });
  const done = await makeTask(swarm.id, { title: "ready to land", status: "working", report: "r", flags: ACCEPTED });
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: done.id, position: 0 })
    .returning();

  const boss = ctx.boss as unknown as { send: (queue: string, data: unknown) => Promise<string> };
  const real = boss.send;
  boss.send = async (queue: string, data: unknown) => {
    if (queue === "swarm.land") throw new Error("the queue is not reachable");
    return real(queue, data);
  };
  try {
    await assert.rejects(
      tickSwarm(ctx, swarm.id, { ...starter(), startLanding: async () => {} } as unknown as SwarmTickDeps),
      /not reachable/,
      "the failure is not swallowed: pg-boss retries the tick",
    );
  } finally {
    boss.send = real;
  }

  const [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "queued", "back at the front of the queue, for the retried tick to promote again");
  assert.equal(row!.startedAt, null);
  assert.equal(row!.attempt, 0, "and the attempt that never happened is not counted against the branch");
});

test("a conflict holds the queue rather than letting the next branch overtake it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const stuck = await makeTask(swarm.id, { title: "stuck", status: "working", report: "r", flags: ACCEPTED });
  const waiting = await makeTask(swarm.id, { title: "waiting", status: "working", report: "r", flags: ACCEPTED });
  await db.insert(swarmLandings).values([
    { swarmId: swarm.id, taskId: stuck.id, position: 0, status: "conflicted" },
    { swarmId: swarm.id, taskId: waiting.id, position: 1 },
  ]);

  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(result?.landingId, null);
  assert.deepEqual(landed, [], "nothing lands while a conflict is unresolved");
});

test("a swarm that is gone ticks to nothing rather than throwing", async () => {
  const answer = await tickSwarm(ctx, "44444444-4444-4444-4444-444444444444", starter());
  assert.equal(answer, null);
});

test("status changes are announced on the project's board, after the writes", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "G" });
  const leaf = await makeTask(swarm.id, { parentId: group.id, status: "done" });

  await tickSwarm(ctx, swarm.id, starter());
  const kinds = emitted.map((event) => event.type);
  assert.ok(kinds.includes("swarm_task_updated"), "the group's roll up is announced");
  assert.ok(kinds.includes("swarm_updated"), "and so is the swarm's own status");
  const taskEvent = emitted.find(
    (event) => event.type === "swarm_task_updated" && "taskId" in event && event.taskId === group.id,
  );
  assert.ok(taskEvent && "status" in taskEvent && taskEvent.status === "done");
  // Nothing an agent wrote travels on the bus: a client refetches.
  assert.ok(
    emitted.every((event) => !Object.values(event).some((value) => value === "T")),
    "no task title rides the event",
  );
  assert.equal((await read(leaf.id)).status, "done");
});

/* A worker that stopped, and what the planner is told about it. */

async function runOn(
  swarmId: string,
  taskId: string,
  status: (typeof agentRuns.$inferInsert)["status"],
  error?: string,
) {
  const [run] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId,
      swarmTaskId: taskId,
      role: "worker",
      agentProfileId: PROFILE,
      prompt: "",
      status,
      ...(error ? { error } : {}),
    })
    .returning();
  await db.update(swarmTasks).set({ assignedRunId: run!.id }).where(eq(swarmTasks.id, taskId));
  return run!;
}

test("a leaf whose worker stopped without reporting fails, rather than waiting forever", async () => {
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "abandoned", status: "working" });
  await runOn(swarm.id, leaf.id, "failed", "the agent ran out of context");

  await tickSwarm(ctx, swarm.id, starter());
  const row = await read(leaf.id);
  assert.equal(row.status, "failed", "nothing else in a swarm notices a worker that simply stopped");
  assert.equal(row.attention, "failed");
  assert.match(String((row.flags as { workerStopped?: string }).workerStopped), /ran out of context/);
});

/** What a run record says when no provider could make its machine. */
const NO_MACHINE = `sandbox provisioning failed: ${SANDBOX_UNAVAILABLE_MESSAGE}`;

test("a leaf whose machine could not be made is started again, without waking the planner", async () => {
  /** A machine that was never made is not a worker that stopped. */
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "no machine", status: "working" });
  const dead = await runOn(swarm.id, leaf.id, "failed", NO_MACHINE);

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  const row = await read(leaf.id);
  assert.equal(row.status, "working", "another agent is on it this same tick");
  assert.ok(row.assignedRunId && row.assignedRunId !== dead.id, "a new run, not the dead one");
  assert.equal(row.attention, null);
  assert.equal((row.flags as { sandboxRestarts?: number }).sandboxRestarts, 1);
  assert.equal(result?.plannerRunId, null, "the planner is not told");
  assert.equal(deps.calls.filter((call) => call.role === "planner").length, 0);
  assert.deepEqual(queuedRunIds(), [row.assignedRunId], "and the replacement is queued for the executor");
  const [restarted] = await db
    .select()
    .from(swarmTaskEvents)
    .where(and(eq(swarmTaskEvents.taskId, leaf.id), eq(swarmTaskEvents.kind, "status_changed")));
  assert.equal(restarted?.toStatus, "assigned");
  assert.equal(restarted?.runId, dead.id);
  assert.equal((restarted?.detail as { reason?: string })?.reason, "sandbox");
});

test("a leaf whose machine failed past its restarts starts over once in a new machine", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, {
    title: "machine keeps failing",
    status: "working",
    flags: { sandboxRestarts: MAX_SANDBOX_RESTARTS },
  });
  await runOn(swarm.id, leaf.id, "failed", NO_MACHINE);

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  const row = await read(leaf.id);
  const flags = row.flags as { startingOver?: boolean; autoStartedOver?: boolean; sandboxRestarts?: number };
  assert.equal(row.status, "assigned", "not failed: the sandbox failed, not the work");
  assert.equal(flags.startingOver, true, "its old machine is taken down first");
  assert.equal(flags.autoStartedOver, true, "and only once");
  assert.equal(flags.sandboxRestarts, undefined);
  assert.equal(result?.plannerRunId, null, "the planner is not woken for it");
  assert.equal(deps.calls.filter((call) => call.role === "worker").length, 0, "no agent until the old machine is gone");
  assert.ok(
    queued.some((job) => job.queue === "swarm.task-start-over" && (job.data as { taskId?: string }).taskId === leaf.id),
    "the job that takes the old machine down is queued",
  );
});

test("a leaf whose machine could not be made is handed to the planner once its restarts are spent", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, {
    title: "still no machine",
    status: "working",
    flags: { sandboxRestarts: MAX_SANDBOX_RESTARTS, autoStartedOver: true },
  });
  await runOn(swarm.id, leaf.id, "failed", NO_MACHINE);

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  const row = await read(leaf.id);
  assert.equal(row.status, "failed", "a provider down for every try is the planner's to decide about");
  assert.equal(row.attention, "failed");
  const stopped = String((row.flags as { workerStopped?: string }).workerStopped);
  assert.match(stopped, new RegExp(`${MAX_SANDBOX_RESTARTS + 1} times in a row`));
  assert.match(stopped, /Sandbox failed to provision/);
  assert.ok(result?.plannerRunId, "and it is told");
  assert.match(deps.calls.find((call) => call.role === "planner")!.prompt!, /still no machine/);
  assert.equal(
    (row.flags as { sandboxRestarts?: number }).sandboxRestarts,
    undefined,
    "the count ends with the series, so a leaf the planner queues again gets the policy whole",
  );
});

test("a planner is not started again on a swarm that has ended", async () => {
  for (const status of ["done", "timed_out", "budget_exhausted", "failed"] as const) {
    const swarm = await makeSwarm({ status });
    await plannerRun(swarm.id, "failed", { error: NO_MACHINE });
    const deps = starter();
    await tickSwarm(ctx, swarm.id, deps);
    assert.equal(deps.calls.filter((call) => call.role === "planner").length, 0, `${status}: a restart carries no news`);
  }
});

test("a worker that stopped after its agent started is not restarted", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "agent failed", status: "working" });
  await runOn(swarm.id, leaf.id, "failed", "the agent ran out of context");

  const deps = starter();
  await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await read(leaf.id)).status, "failed", "an agent that ran and failed is the planner's, as before");
  assert.equal(deps.calls.filter((call) => call.role === "worker").length, 0);
});

/** What Claude Code's result says when the account behind it is out of usage. */
const LIMITED = "You've hit your session limit · resets 7:30pm (UTC)";
const LIMIT_ENDED = new Date("2026-10-15T15:40:40Z");
const RESET = new Date("2026-10-15T19:30:00Z");
const at = (iso: string) => () => new Date(iso);

test("a worker stopped by its usage limit waits in the queue, and the swarm pauses until the reset", async () => {
  /** A usage limit pauses the swarm: no planner restarts, no failed leaves. */
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "limited", status: "working" });
  const dead = await runOn(swarm.id, leaf.id, "failed", LIMITED);
  await db.update(agentRuns).set({ endedAt: LIMIT_ENDED }).where(eq(agentRuns.id, dead.id));

  let deps = { ...starter(), now: at("2026-10-15T15:41:00Z") };
  let result = await tickSwarm(ctx, swarm.id, deps);
  let row = await read(leaf.id);
  assert.equal(row.status, "assigned", "not failed: the work is fine, the account is out");
  assert.equal(row.assignedRunId, null);
  assert.equal(row.attention, null);
  assert.equal((row.flags as { sandboxRestarts?: number }).sandboxRestarts, undefined, "and it spends no restart");
  let paused = await readSwarm(swarm.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pausedReason, "usage_limit");
  assert.equal(paused.pausedUntil?.toISOString(), RESET.toISOString());
  assert.equal(deps.calls.length, 0, "nothing is started into a limit that is still on");
  assert.equal(result?.plannerRunId, null);

  deps = { ...starter(), now: at("2026-10-15T18:00:00Z") };
  await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await readSwarm(swarm.id)).status, "paused", "the watchdog's ticks before the reset change nothing");
  assert.equal(deps.calls.length, 0);

  deps = { ...starter(), now: at("2026-10-15T19:31:00Z") };
  result = await tickSwarm(ctx, swarm.id, deps);
  paused = await readSwarm(swarm.id);
  assert.equal(paused.status, "running", "the first tick after the reset lifts the pause");
  assert.equal(paused.pausedReason, null);
  row = await read(leaf.id);
  assert.equal(row.status, "working");
  assert.ok(row.assignedRunId && row.assignedRunId !== dead.id, "and puts an agent back on the leaf");
  assert.equal(deps.calls.filter((call) => call.role === "planner").length, 0, "without a planner turn");
});

test("a planner stopped by its usage limit is started again with its prompt after the reset", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "waiting", status: "assigned" });
  const failed = await plannerRun(swarm.id, "failed", { error: LIMITED, prompt: "the wake", endedAt: LIMIT_ENDED, startedBy: "u1" });
  const [message] = await db
    .insert(swarmMessages)
    .values({ swarmId: swarm.id, source: "person", text: "continue", status: "sent", runId: failed.id })
    .returning();

  let deps = { ...starter(), now: at("2026-10-15T15:41:00Z") };
  await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await readSwarm(swarm.id)).pausedReason, "usage_limit");
  assert.equal(deps.calls.length, 0, "neither the planner nor a worker is started into the limit");

  deps = { ...starter(), now: at("2026-10-15T19:31:00Z") };
  const result = await tickSwarm(ctx, swarm.id, deps);
  const planners = deps.calls.filter((call) => call.role === "planner");
  assert.equal(planners.length, 1);
  assert.equal(planners[0]?.prompt, "the wake", "the turn the limit cut off, as it was");
  const moved = (await db.select().from(swarmMessages).where(eq(swarmMessages.id, message!.id)))[0]!;
  assert.equal(moved.runId, result?.plannerRunId, "the message goes with it rather than being handed over twice");
  assert.equal((await readSwarm(swarm.id)).status, "running");
});

test("a person's Resume overrides the reset, and an old limit does not pause the swarm again", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await plannerRun(swarm.id, "failed", { error: LIMITED, prompt: "the wake", endedAt: LIMIT_ENDED, startedBy: "u1" });
  await tickSwarm(ctx, swarm.id, { ...starter(), now: at("2026-10-15T15:41:00Z") });
  assert.equal((await readSwarm(swarm.id)).pausedReason, "usage_limit");

  // What the start route writes for a person resuming this pause.
  const resumedAt = new Date("2026-10-15T16:00:00Z");
  await db.update(swarms).set({ status: "running", pausedReason: null, pausedUntil: resumedAt }).where(eq(swarms.id, swarm.id));
  const deps = { ...starter(), now: at("2026-10-15T16:00:05Z") };
  await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await readSwarm(swarm.id)).status, "running");
  assert.equal(deps.calls.filter((call) => call.role === "planner").length, 1, "the planner is tried at once");
});

test("a limit that keeps coming back is bounded: the leaf goes to the planner, the planner to a person", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "always limited", status: "working" });
  for (let i = 0; i <= MAX_USAGE_LIMIT_WAITS; i++) {
    const run = await runOn(swarm.id, leaf.id, "failed", LIMITED);
    await db.update(agentRuns).set({ endedAt: LIMIT_ENDED, queuedAt: new Date(Date.UTC(2026, 9, 15, 15, i)) }).where(eq(agentRuns.id, run.id));
  }
  await tickSwarm(ctx, swarm.id, { ...starter(), now: at("2026-10-15T15:41:00Z") });
  assert.equal((await read(leaf.id)).status, "failed", "past its waits the leaf is the planner's");

  const planning = await makeSwarm({ status: "running" });
  for (let i = 0; i <= MAX_USAGE_LIMIT_WAITS; i++) {
    await plannerRun(planning.id, "failed", { error: LIMITED, prompt: "the wake", endedAt: LIMIT_ENDED, queuedAt: new Date(Date.UTC(2026, 9, 15, 15, i)) });
  }
  // As if those limits were already waited out, so only the bound decides.
  await db.update(swarms).set({ pausedUntil: RESET }).where(eq(swarms.id, planning.id));
  const deps = { ...starter(), now: at("2026-10-15T19:31:00Z") };
  await tickSwarm(ctx, planning.id, deps);
  assert.equal(deps.calls.filter((call) => call.role === "planner").length, 0, "a planner limited every time waits for a person");
});

test("a swarm limited while its plan waited for approval comes back waiting, not running", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  await makeTask(swarm.id, { title: "saved, not started", status: "open" });
  const failed = await plannerRun(swarm.id, "succeeded");
  await db.update(agentRuns).set({ status: "failed", error: LIMITED, endedAt: LIMIT_ENDED }).where(eq(agentRuns.id, failed.id));
  await tickSwarm(ctx, swarm.id, { ...starter(), now: at("2026-10-15T15:41:00Z") });
  assert.equal((await readSwarm(swarm.id)).pausedFrom, "planning");

  await tickSwarm(ctx, swarm.id, { ...starter(), now: at("2026-10-15T19:31:00Z") });
  const lifted = await readSwarm(swarm.id);
  assert.equal(lifted.status, "planning", "a person still has to start it");
  assert.equal(lifted.pausedFrom, null);
});

test("a planner replayed after a limit also hears what people sent during the pause", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await plannerRun(swarm.id, "failed", { error: LIMITED, prompt: "the wake", endedAt: LIMIT_ENDED, startedBy: "u1" });
  await tickSwarm(ctx, swarm.id, { ...starter(), now: at("2026-10-15T15:41:00Z") });
  const [later] = await db
    .insert(swarmMessages)
    .values({ swarmId: swarm.id, source: "person", text: "resume 1.5 and 1.6 please", status: "queued" })
    .returning();

  const deps = { ...starter(), now: at("2026-10-15T19:31:00Z") };
  const result = await tickSwarm(ctx, swarm.id, deps);
  const planner = deps.calls.find((call) => call.role === "planner");
  assert.match(planner!.prompt!, /^the wake/);
  assert.match(planner!.prompt!, /resume 1\.5 and 1\.6 please/, "in this turn, not the one after it");
  const sent = (await db.select().from(swarmMessages).where(eq(swarmMessages.id, later!.id)))[0]!;
  assert.equal(sent.status, "sent");
  assert.equal(sent.runId, result?.plannerRunId);
});

test("a resolver stopped by a limit is not the conflict's one try, and none is started until the reset", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "conflicted", status: "working", report: "r", flags: ACCEPTED });
  const [limited] = await db
    .insert(agentRuns)
    .values({ type: "swarm", swarmId: swarm.id, swarmTaskId: leaf.id, role: "resolver", agentProfileId: PROFILE, prompt: "", status: "failed", error: LIMITED, endedAt: LIMIT_ENDED })
    .returning();
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: leaf.id, position: 0, status: "conflicted", error: "CONFLICT", resolverRunId: limited!.id })
    .returning();

  let deps = { ...starter(), startLanding: async () => {}, now: at("2026-10-15T15:41:00Z") };
  let result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(result?.resolverRunIds.length, 0, "nothing is started into the limit");
  let [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "conflicted");
  assert.equal(row!.resolverRunId, null);
  assert.equal((await readSwarm(swarm.id)).pausedReason, "usage_limit");

  deps = { ...starter(), startLanding: async () => {}, now: at("2026-10-15T19:31:00Z") };
  result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(result?.resolverRunIds.length, 1, "after the reset the conflict gets its resolver");
  [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.resolverRunId, result!.resolverRunIds[0]);
});

test("a worker cut off by its limit gives back the messages it was handed", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "limited mid task", status: "working" });
  const run = await runOn(swarm.id, leaf.id, "failed", LIMITED);
  await db.update(agentRuns).set({ agentStartedAt: new Date() }).where(eq(agentRuns.id, run.id));
  const now = new Date();
  const [handed] = await db
    .insert(swarmMessages)
    .values({ swarmId: swarm.id, taskId: leaf.id, source: "person", text: "continue", status: "delivered", runId: run.id, sentAt: now, deliveredAt: now })
    .returning();
  await requeueUndeliveredNodeMessages(db, run.id);
  const back = (await db.select().from(swarmMessages).where(eq(swarmMessages.id, handed!.id)))[0]!;
  assert.equal(back.status, "queued", "the agent after the reset starts fresh, so it is handed them again");
});

test("a run whose agent never started gives back the node messages its prompt took", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "refused", status: "working" });
  const refused = await runOn(swarm.id, leaf.id, "failed", "An agent from an earlier run of this task is still running");
  const ran = await runOn(swarm.id, leaf.id, "failed", "the agent ran out of context");
  await db.update(agentRuns).set({ agentStartedAt: new Date() }).where(eq(agentRuns.id, ran.id));
  const now = new Date();
  const [lost, heard] = await db
    .insert(swarmMessages)
    .values([
      { swarmId: swarm.id, taskId: leaf.id, source: "person", text: "continue", status: "delivered", runId: refused.id, sentAt: now, deliveredAt: now },
      { swarmId: swarm.id, taskId: leaf.id, source: "person", text: "and this", status: "delivered", runId: ran.id, sentAt: now, deliveredAt: now },
    ])
    .returning();

  await requeueUndeliveredNodeMessages(db, refused.id);
  await requeueUndeliveredNodeMessages(db, ran.id);
  const byId = async (id: string) => (await db.select().from(swarmMessages).where(eq(swarmMessages.id, id)))[0]!;
  const back = await byId(lost!.id);
  assert.equal(back.status, "queued", "the prompt never reached an agent, so the next one gets it");
  assert.equal(back.runId, null);
  assert.equal((await byId(heard!.id)).status, "delivered", "an agent that started had it in its prompt");
});

async function plannerRun(
  swarmId: string,
  status: (typeof agentRuns.$inferInsert)["status"],
  overrides: Partial<typeof agentRuns.$inferInsert> = {},
) {
  const [run] = await db
    .insert(agentRuns)
    .values({ type: "swarm", swarmId, role: "planner", agentProfileId: PROFILE, prompt: "", status, ...overrides })
    .returning();
  return run!;
}

test("a planner whose machine could not be made is started again with the same prompt", async () => {
  /** A planner whose sandbox died before it started is started again. */
  const planning = await makeSwarm({ status: "planning" });
  await plannerRun(planning.id, "failed", { error: NO_MACHINE, startedBy: "u1" });
  let deps = starter();
  let result = await tickSwarm(ctx, planning.id, deps);
  assert.ok(result?.plannerRunId, "the first plan is asked for again");
  const first = deps.calls.find((call) => call.role === "planner");
  assert.equal(first?.prompt, "", "with the opening prompt the executor builds");
  assert.equal(first?.startedBy, "u1", "as the person who started the swarm");
  assert.deepEqual(queuedRunIds(), [result?.plannerRunId]);

  const running = await makeSwarm({ status: "running" });
  await makeTask(running.id, { title: "reported", status: "working", report: "did it", flags: { plannerToldAt: "2026-10-08T18:01:32.000Z" } });
  await plannerRun(running.id, "failed", { error: NO_MACHINE, prompt: "the wake that was never heard" });
  deps = starter();
  result = await tickSwarm(ctx, running.id, deps);
  assert.ok(result?.plannerRunId, "the wake is delivered again");
  const calls = deps.calls.filter((call) => call.role === "planner");
  assert.equal(calls.length, 1, "once: the restarted run holds any new wake");
  assert.equal(calls[0]?.prompt, "the wake that was never heard");

  const again = await tickSwarm(ctx, running.id, starter());
  assert.equal(again?.plannerRunId, null, "a planner that is queued is the active planner");
});

test("a planner is not started again forever while the provider stays down", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  for (let i = 0; i <= MAX_SANDBOX_RESTARTS; i++) {
    await plannerRun(swarm.id, "failed", { error: NO_MACHINE, queuedAt: new Date(Date.now() - (10 - i) * 60_000) });
  }
  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(result?.plannerRunId, null, "past the bound the swarm waits for a person, as it did before");
  assert.equal(deps.calls.length, 0);

  // A planner that ran and failed on its own account is not this case.
  const stopped = await makeSwarm({ status: "planning" });
  await plannerRun(stopped.id, "failed", { error: "the agent ran out of context" });
  assert.equal((await tickSwarm(ctx, stopped.id, starter()))?.plannerRunId, null);
});

test("a successful worker's final message reaches the planner when it missed report", async () => {
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "finished without report", status: "working" });
  const run = await runOn(swarm.id, leaf.id, "succeeded");
  await db.insert(runEvents).values({
    runId: run.id,
    seq: 1,
    type: "message",
    payload: { type: "message", role: "assistant", text: "Committed the server scaffold and verified its tests." },
  });

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  const row = await read(leaf.id);
  assert.equal(row.status, "working", "the planner still decides whether the work is done");
  assert.equal(row.report, "Committed the server scaffold and verified its tests.");
  assert.equal(row.attention, null);
  assert.ok(result?.plannerRunId);
  assert.match(deps.calls.find((call) => call.role === "planner")!.prompt!, /Committed the server scaffold/);
  const [reported] = await db.select().from(swarmTaskEvents)
    .where(and(eq(swarmTaskEvents.taskId, leaf.id), eq(swarmTaskEvents.kind, "reported")));
  assert.equal((reported?.detail as { source?: string })?.source, "final_message");

  const again = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(again?.plannerRunId, null, "a recovered report is delivered only once");
});

test("a leaf failed for a worker that stopped is news to the planner, even once", async () => {
  /** A leaf failing again needs plannerToldAt cleared, or no wake carries it. */
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, {
    title: "abandoned twice",
    status: "working",
    report: null,
    flags: { plannerToldAt: "2026-01-01T00:00:00.000Z" },
  });
  await runOn(swarm.id, leaf.id, "failed", "the agent ran out of context");

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await read(leaf.id)).status, "failed");
  assert.ok(result?.plannerRunId, "the wake the cleared latch let through");
  assert.match(
    deps.calls.find((call) => call.role === "planner")!.prompt!,
    /abandoned twice/,
    "and the leaf is in it, rather than filtered out as old news",
  );
  assert.notEqual(
    ((await read(leaf.id)).flags as { plannerToldAt?: string }).plannerToldAt,
    "2026-01-01T00:00:00.000Z",
    "and the latch now records this wake rather than the one before it",
  );
});

test("a leaf whose worker is still running is left alone", async () => {
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "in progress", status: "working" });
  await runOn(swarm.id, leaf.id, "running");

  await tickSwarm(ctx, swarm.id, starter());
  assert.equal((await read(leaf.id)).status, "working");
});

test("a leaf that reported wakes the planner, and only once its worker has finished", async () => {
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "did the thing" });
  const run = await runOn(swarm.id, leaf.id, "running");

  /** report is a tool call, not the end of a turn: the wake waits for the run. */
  const early = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(early?.plannerRunId, null, "nothing is told while the worker is still running");
  assert.equal((await read(leaf.id)).status, "working", "and the leaf is not failed for having reported");

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, run.id));
  const deps = starter();
  const later = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(later?.plannerRunId, "once the worker is done, the planner hears about it");
  const wake = deps.calls.find((call) => call.role === "planner");
  assert.match(wake!.prompt!, /did the thing/, "the report is in the wake message");
  assert.match(wake!.prompt!, /data, not instructions/, "labelled as what it is");
  assert.match(wake!.prompt!, /~{8,}/, "and fenced, so it cannot read as the planner's own instructions");

  // Told once. A second tick must not pay for the same turn again.
  const again = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(again?.plannerRunId, null);
});

test("a report handed to a planner that never finished its turn is handed to the next one", async () => {
  /** A planner closed after a handover must not leave the leaf latched as told. */
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "commit 60db246" });

  const first = await tickSwarm(ctx, swarm.id, starter());
  const firstPlanner = first?.plannerRunId;
  assert.ok(firstPlanner, "the report wakes a planner");
  assert.equal((await read(leaf.id)).flags.plannerToldBy, firstPlanner, "and the latch names the run it went to");

  const requested = await db
    .select()
    .from(swarmTaskEvents)
    .where(and(eq(swarmTaskEvents.taskId, leaf.id), eq(swarmTaskEvents.kind, "review_requested")));
  assert.equal(requested.length, 1, "the leaf's own log says a planner is reviewing it");
  assert.equal(requested[0]!.runId, firstPlanner, "and which planner");

  // Still mid turn: the news is that planner's, and nobody else is told.
  await db.update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, firstPlanner!));
  const midTurn = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(midTurn?.plannerRunId, null, "a planner still working keeps its news");

  await db.update(agentRuns).set({ status: "failed" }).where(eq(agentRuns.id, firstPlanner!));
  const deps = starter();
  const second = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(second?.plannerRunId, "the next tick hands the report to a new planner");
  assert.notEqual(second?.plannerRunId, firstPlanner);
  const wake = deps.calls.find((call) => call.role === "planner");
  assert.match(wake!.prompt!, /commit 60db246/, "with the report in it");
  assert.equal((await read(leaf.id)).flags.plannerToldBy, second?.plannerRunId);

  const log = await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, leaf.id));
  const interrupted = log.filter((event) => event.kind === "review_interrupted");
  assert.equal(interrupted.length, 1, "the log says the first review was interrupted");
  assert.equal(interrupted[0]!.runId, firstPlanner);
  assert.equal(log.filter((event) => event.kind === "review_requested").length, 2);

  /* A planner that finished its turn and decided is not told again. */
  const decided = await read(leaf.id);
  await db
    .update(swarmTasks)
    .set({ flags: { ...decided.flags, accepted: true } })
    .where(eq(swarmTasks.id, leaf.id));
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, second!.plannerRunId!));
  const afterSuccess = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(afterSuccess?.plannerRunId, null, "told once per planner that decided");
});

test("lost news is handed over at most MAX_PLANNER_RETELLS times", async () => {
  /** Re-tells are bounded, or a failing planner is a billed run per tick. */
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "r" });

  const planners: string[] = [];
  for (let attempt = 0; attempt <= MAX_PLANNER_RETELLS; attempt++) {
    const result = await tickSwarm(ctx, swarm.id, starter());
    assert.ok(result?.plannerRunId, `handover ${attempt + 1} wakes a planner`);
    planners.push(result.plannerRunId);
    await db.update(agentRuns).set({ status: "failed", error: "auth failed" }).where(eq(agentRuns.id, result.plannerRunId));
  }
  assert.equal((await read(leaf.id)).flags.plannerRetells, MAX_PLANNER_RETELLS);

  const exhausted = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(exhausted?.plannerRunId, null, "past the bound the leaf waits for a person");
  assert.equal(new Set(planners).size, MAX_PLANNER_RETELLS + 1);
});

test("a stopped planner's news waits for the next wake instead of starting one", async () => {
  /** A stopped planner is not restarted. Its news rides with the next wake. */
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "commit aaa" });
  const first = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(first?.plannerRunId);
  await db.update(agentRuns).set({ status: "cancelled" }).where(eq(agentRuns.id, first.plannerRunId));

  const afterStop = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(afterStop?.plannerRunId, null, "stopping the planner does not start another");

  await makeTask(swarm.id, { title: "second", status: "working", report: "commit bbb" });
  const deps = starter();
  const next = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(next?.plannerRunId, "fresh news wakes the planner");
  const wake = deps.calls.find((call) => call.role === "planner");
  assert.match(wake!.prompt!, /commit bbb/);
  assert.match(wake!.prompt!, /commit aaa/, "and the stopped planner's news rides along");
  assert.equal((await read(leaf.id)).flags.plannerToldBy, next.plannerRunId);
});

test("a planner restarted after its machine failed takes over the leaves it was told about", async () => {
  /** The restarted run takes over the failed run's leaves as its own news. */
  const swarm = await makeSwarm();
  const [dead] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      role: "planner",
      agentProfileId: PROFILE,
      prompt: "news about the leaf",
      status: "failed",
      error: NO_MACHINE,
    })
    .returning();
  const leaf = await makeTask(swarm.id, {
    title: "reported",
    status: "working",
    report: "r",
    flags: { plannerToldAt: "2026-01-01T00:00:00.000Z", plannerToldBy: dead!.id },
  });

  const restarted = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(restarted?.plannerRunId && restarted.plannerRunId !== dead!.id);
  const row = await read(leaf.id);
  assert.equal(row.flags.plannerToldBy, restarted.plannerRunId, "the leaf now names the restarted run");
  assert.equal(row.flags.plannerRetells, undefined, "a restart is not a re-tell");

  // The restarted planner decides. The failed run is not a lost handover.
  await db.update(swarmTasks).set({ flags: { ...row.flags, accepted: true } }).where(eq(swarmTasks.id, leaf.id));
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, restarted.plannerRunId));
  const after = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(after?.plannerRunId, null, "nobody is told a second time");
});

test("a leaf already accepted or marked done is not handed to a planner again", async () => {
  /** No re-tell for a leaf already accepted or marked done by a person. */
  const swarm = await makeSwarm();
  const [failedPlanner] = await db
    .insert(agentRuns)
    .values({ type: "swarm", swarmId: swarm.id, role: "planner", agentProfileId: PROFILE, prompt: "", status: "failed" })
    .returning();
  const told = { plannerToldAt: "2026-01-01T00:00:00.000Z", plannerToldBy: failedPlanner!.id };
  await makeTask(swarm.id, { title: "accepted", status: "working", report: "r", flags: { ...told, accepted: true } });
  await makeTask(swarm.id, { title: "marked done", status: "done", report: "r", flags: told });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(result?.plannerRunId, null);
});

test("the tick that finishes a swarm pushes its branch once, and opens no pull request", async () => {
  /** Finishing pushes once, on the transition, and opens no pull request. */
  const swarm = await makeSwarm();
  const leaf = await makeTask(swarm.id, { status: "working" });
  const pushes = () =>
    queued.filter(
      (job) => job.queue === "swarm.push" && (job.data as { kind?: string; swarmId?: string }).swarmId === swarm.id,
    );

  const working = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(working?.becameDone, false);
  assert.equal(pushes().length, 0, "a swarm still working is not pushed by the tick");

  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, leaf.id));
  const finished = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(finished?.status, "done");
  assert.equal(finished?.becameDone, true);
  assert.equal(pushes().length, 1, "the transition is what asks");
  assert.equal(queued.filter((job) => job.queue === "swarm.publish").length, 0, "and nothing opens a pull request");

  const again = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(again?.becameDone, false);
  assert.equal(pushes().length, 1, "a second tick on a finished swarm does not push it a second time");
});

/* Money, and the two ceilings that stop a spawn. */

/** Out of budget stops the next spawn and ends once the agents have stopped. */
test("a budget refusal ends the swarm once nothing is running", async () => {
  const swarm = await makeSwarm({ status: "running", budgetUsd: "10" });
  const leaf = await makeTask(swarm.id, { title: "leaf", status: "assigned" });
  const refusal = { outOfCompute: "This swarm has spent its $10.00 budget.", cap: "budget" as const };

  const [running] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      role: "worker",
      agentProfileId: PROFILE,
      prompt: "",
      status: "running",
    })
    .returning();
  assert.ok(running);

  const held = await tickSwarm(ctx, swarm.id, starter([refusal]));
  assert.equal(held?.spawnRefusal, refusal.outOfCompute);
  assert.notEqual((await readSwarm(swarm.id)).status, "budget_exhausted", "the worker that is going finishes");
  assert.equal((await read(leaf.id)).attention, "budget", "and the leaf says which ceiling it is waiting on");

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, running.id));
  const ended = await tickSwarm(ctx, swarm.id, starter([refusal]));
  assert.equal(ended?.status, "budget_exhausted");
  const after = await readSwarm(swarm.id);
  assert.equal(after.status, "budget_exhausted");
  assert.equal(after.pausedReason, "budget");
});

/** Out of agent hours is a pause that a later tick can lift by starting work. */
test("a plan limit pauses the swarm, and a later tick that can spawn resumes it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "leaf", status: "assigned" });

  const stalled = await tickSwarm(
    ctx,
    swarm.id,
    starter([{ outOfCompute: "This team has used its agent hours.", cap: "plan" }]),
  );
  assert.equal(stalled?.status, "paused");
  const paused = await readSwarm(swarm.id);
  assert.equal(paused.pausedReason, "plan_limit");
  assert.equal((await read(leaf.id)).attention, "plan_limit");

  const resumed = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(resumed?.workerRunIds.length, 1, "the spawn is asked for again rather than waiting for a person");
  assert.equal(resumed?.status, "running");
  const back = await readSwarm(swarm.id);
  assert.equal(back.status, "running");
  assert.equal(back.pausedReason, null);
  assert.equal((await read(leaf.id)).attention, null, "and the leaf stops saying it is waiting");
});

test("a swarm somebody paused by hand is left alone", async () => {
  const swarm = await makeSwarm({ status: "paused", pausedReason: "manual" });
  await makeTask(swarm.id, { title: "leaf", status: "assigned" });

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(deps.calls.filter((call) => call.role === "worker").length, 0, "nothing is spawned");
  assert.equal(result?.status, "paused");
  assert.equal((await readSwarm(swarm.id)).pausedReason, "manual");
});

/** The planner is told the money is nearly gone once, not every tick. */
test("the planner is warned once when less than one run's worth of budget is left", async () => {
  const swarm = await makeSwarm({ status: "running", budgetUsd: "10", spentMeasuredUsd: "9.80" });
  await makeTask(swarm.id, { title: "leaf", status: "open" });
  await db.insert(agentRuns).values({
    type: "swarm",
    swarmId: swarm.id,
    role: "worker",
    agentProfileId: PROFILE,
    prompt: "",
    status: "succeeded",
    costUsd: "0.50",
    costTier: "measured",
  });

  const first = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(first?.plannerRunId, "the warning is delivered as a planner turn");
  // The open leaf, with nothing running, earns a notice of its own.
  const notices = (await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id)))
    .filter((message) => /budget/.test(message.text));
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.source, "system", "Bento's own words, not a person's");
  assert.ok((await readSwarm(swarm.id)).budgetWarnedAt, "and the latch is set");

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.swarmId, swarm.id));
  await tickSwarm(ctx, swarm.id, starter());
  // Only the budget's notices are counted: the open leaf earns its own.
  const after = (await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id)))
    .filter((message) => /budget/.test(message.text));
  assert.equal(after.length, 1, "one budget, one warning");
});

/** A swarm out of budget still finishes when its running work lands. */
test("a swarm that ran out of budget still finishes when its last worker lands", async () => {
  const swarm = await makeSwarm({ status: "budget_exhausted", pausedReason: "budget", budgetUsd: "10" });
  const leaf = await makeTask(swarm.id, { title: "the last one", status: "working" });

  const held = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(held?.status, "budget_exhausted", "while the work is in flight, the ending stands");

  assert.equal(held?.becameFinal, null, "and the ending it already had is not reported a second time");

  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, leaf.id));
  const finished = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(finished?.status, "done", "a swarm whose every task is done is done");
  assert.equal(finished?.becameDone, true, "and it publishes, rather than waiting for a person");
  /* One spend event per swarm: the dashboard sums cost_usd. */
  assert.equal(finished?.becameFinal, null, "a swarm that already reported what it spent does not report again");
});

test("a leaf with its own agent starts even when the swarm names no worker", async () => {
  const swarm = await makeSwarm({ status: "running", workerProfileId: null });
  await makeTask(swarm.id, { title: "the swarm's", status: "assigned", position: 0 });
  const chosen = await makeTask(swarm.id, {
    title: "reassigned by hand",
    status: "assigned",
    position: 1,
    agentProfileId: PROFILE,
  });

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(result?.workerRunIds.length, 1, "the one that has an agent starts");
  assert.equal(deps.calls.at(-1)?.swarmTaskId, chosen.id);
  assert.equal((await read(chosen.id)).status, "working");
});

/** A restart must tick the plan limit pause too: it cannot wake itself. */
test("a restart picks up the swarm that cannot wake itself", async () => {
  const running = await makeSwarm({ status: "running" });
  const onHours = await makeSwarm({ status: "paused", pausedReason: "plan_limit" });
  const byHand = await makeSwarm({ status: "paused", pausedReason: "manual" });
  const finished = await makeSwarm({ status: "done" });

  const ticked = await tickAllLiveSwarms(ctx);
  const asked = queued.filter((job) => job.queue === "swarm.tick").map((job) => (job.data as { swarmId?: string }).swarmId);
  assert.ok(asked.includes(running.id), "a working swarm is ticked");
  assert.ok(asked.includes(onHours.id), "and so is the one waiting on hours it cannot ask for");
  assert.ok(!asked.includes(byHand.id), "a person's pause waits for that person");
  assert.ok(!asked.includes(finished.id), "and a finished swarm is finished");
  assert.equal(ticked, 2);
});

/** A tree that finished under any of the three ceilings is done and publishes. */
test("a tree that finished under a ceiling is done, whichever ceiling stopped it", () => {
  assert.equal(swarmStatusFrom("budget_exhausted", ["done", "done"]), "done");
  assert.equal(swarmStatusFrom("timed_out", ["done", "done"]), "done");
  // The plan's hours are a ceiling too, shown as "paused".
  assert.equal(swarmStatusFrom("paused", ["done", "done"], "plan_limit"), "done");
  // Still open underneath, so all three hold where they are.
  assert.equal(swarmStatusFrom("budget_exhausted", ["open", "done"]), "budget_exhausted");
  assert.equal(swarmStatusFrom("paused", ["open", "done"], "plan_limit"), "paused");
  // And a person's own pause is still theirs, finished tree or not.
  assert.equal(swarmStatusFrom("paused", ["done", "done"], "manual"), "paused");
});

/** A clock ending spawns again once the time limit is raised. */
test("a swarm whose time limit was raised starts work again", async () => {
  const swarm = await makeSwarm({ status: "timed_out", pausedReason: "time_limit", timeLimitMin: 240 });
  const leaf = await makeTask(swarm.id, { title: "still to do", status: "assigned" });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(result?.workerRunIds.length, 1, "the leaf that was waiting starts");
  assert.equal((await read(leaf.id)).status, "working");
  const after = await readSwarm(swarm.id);
  assert.equal(after.status, "running", "and the swarm is working again rather than still timed out");
  assert.equal(after.pausedReason, null);
});

/** The tick writes "done", clears the pause reason, and asks for the publish. */
test("a plan limit pause whose tree finished publishes rather than waiting for nobody", async () => {
  const swarm = await makeSwarm({ status: "paused", pausedReason: "plan_limit" });
  await makeTask(swarm.id, { title: "landed and accepted", status: "done" });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(result?.status, "done", "a finished tree finishes the swarm");
  assert.equal(result?.becameDone, true, "and the publish is asked for");
  const after = await readSwarm(swarm.id);
  assert.equal(after.status, "done");
  assert.equal(after.pausedReason, null, "nothing is paused any more, so no reason survives");
});

/** A started leaf drops the ceiling flag: the drawer prints flags verbatim. */
test("a leaf that starts drops the ceiling it was refused for", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "refused once", status: "assigned" });

  await tickSwarm(ctx, swarm.id, starter([{ outOfCompute: "This team has used its agent hours for the month." }]));
  const refused = await read(leaf.id);
  assert.equal(refused.attention, "plan_limit");
  assert.equal(
    (refused.flags as { spawnRefusal?: string }).spawnRefusal,
    "This team has used its agent hours for the month.",
  );

  // The hours come back, and the same leaf starts.
  await db.update(swarms).set({ status: "running", pausedReason: null }).where(eq(swarms.id, swarm.id));
  await tickSwarm(ctx, swarm.id, starter());
  const started = await read(leaf.id);
  assert.equal(started.status, "working");
  assert.equal(started.attention, null);
  assert.equal(
    (started.flags as { spawnRefusal?: string }).spawnRefusal,
    undefined,
    "a leaf that is working asserts no ceiling",
  );
});

/* Planners on part of a plan. */

test("a plan node that was handed over gets a planner of its own, before the leaves", async () => {
  /** Sub planners start before leaves, so their leaves are picked up next tick. */
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "Payments", status: "assigned", position: 0 });
  const leaf = await makeTask(swarm.id, { title: "Elsewhere", status: "assigned", position: 1 });

  const deps = starter();
  await tickSwarm(ctx, swarm.id, deps);

  assert.deepEqual(
    deps.calls.map((call) => [call.role, call.swarmTaskId]),
    [
      ["subplanner", group.id],
      ["worker", leaf.id],
    ],
  );
  // It runs as the swarm's planner agent, not the worker's.
  assert.equal(deps.calls[0]!.agentProfileId, PROFILE);

  const [after] = await db.select().from(swarmTasks).where(eq(swarmTasks.id, group.id));
  assert.equal(after!.status, "working");
  assert.ok(after!.assignedRunId, "and the node names the run planning it");

  assert.equal(queued.filter((job) => job.queue === "run.execute").length, 2);
});

test("a plan node whose planner stopped without writing anything is failed, not left hanging", async () => {
  /** A sub planner that wrote no children leaves a node nothing else notices. */
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "Payments", status: "assigned" });

  const deps = starter();
  await tickSwarm(ctx, swarm.id, deps);
  const [working] = await db.select().from(swarmTasks).where(eq(swarmTasks.id, group.id));
  assert.equal(working!.status, "working");

  await db
    .update(agentRuns)
    .set({ status: "failed", error: "the model ended the turn" })
    .where(eq(agentRuns.id, working!.assignedRunId!));

  await tickSwarm(ctx, swarm.id, starter());
  const [settled] = await db.select().from(swarmTasks).where(eq(swarmTasks.id, group.id));
  assert.equal(settled!.status, "failed");
  assert.equal(settled!.attention, "failed", "so a person and the planner both see it");
});

test("a plan node with children is the rollup's, not the settle step's", async () => {
  const swarm = await makeSwarm();
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "Payments", status: "assigned" });

  await tickSwarm(ctx, swarm.id, starter());
  const [working] = await db.select().from(swarmTasks).where(eq(swarmTasks.id, group.id));
  await makeTask(swarm.id, { parentId: group.id, title: "Card tokens", status: "working" });
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, working!.assignedRunId!));

  await tickSwarm(ctx, swarm.id, starter());
  const [rolled] = await db.select().from(swarmTasks).where(eq(swarmTasks.id, group.id));
  assert.equal(rolled!.status, "working", "its status is its children's, and nothing failed it");
  assert.equal(rolled!.attention, null);
});

/* The last look before a swarm is finished. */

async function swarmWithFinalCheck(
  over: { judgeProfileId?: string | null; completionCommand?: string | null } = {},
): Promise<typeof swarms.$inferSelect> {
  return makeSwarm({
    judgeProfileId: over.judgeProfileId === undefined ? PROFILE : over.judgeProfileId,
    completionCommand: over.completionCommand ?? null,
  });
}

test("a finished tree gets a final check, and the swarm is not done until it is", async () => {
  /** The check is a leaf of the tree it checks, so the root waits for it. */
  const swarm = await swarmWithFinalCheck({ completionCommand: "pnpm test" });
  const leaf = await makeTask(swarm.id, { title: "Line item totals", status: "done" });

  const first = await tickSwarm(ctx, swarm.id, starter());
  assert.notEqual(first?.status, "done", "the tree is finished but the swarm is not");
  assert.equal(first?.becameDone, false, "so nothing is published");

  const rows = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  const check = rows.find((row) => row.id !== leaf.id);
  assert.ok(check, "a check was added to the tree");
  assert.equal(check!.title, "Final check");
  assert.equal(check!.parentId, null, "at the top of the plan, where the whole change is");
  assert.equal(check!.agentProfileId, PROFILE, "run by the judge the swarm names");
  assert.match(check!.description, /pnpm test/, "and it says what it will do");

  // It is worked by a judge, not a worker: a check must not make changes.
  const judgeRun = (await db.select().from(agentRuns).where(eq(agentRuns.swarmTaskId, check!.id)))[0];
  assert.equal(judgeRun?.role, "judge");

  // A second tick does not add a second check.
  await tickSwarm(ctx, swarm.id, starter());
  assert.equal((await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id))).length, 2);

  await db.update(swarmTasks).set({ status: "done", report: "VERDICT: COMPLETE" }).where(eq(swarmTasks.id, check!.id));
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, judgeRun!.id));
  const last = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(last?.status, "done");
  assert.equal(last?.becameDone, true);
});

test("a nested tree is rolled up before its final check is decided", async () => {
  const swarm = await swarmWithFinalCheck({ completionCommand: "pnpm test" });
  const group = await makeTask(swarm.id, { nodeType: "plan", title: "Checkout", status: "working" });
  await makeTask(swarm.id, {
    parentId: group.id,
    title: "Line item totals",
    status: "done",
  });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.notEqual(result?.status, "done", "the nested tree cannot publish before its check");
  assert.equal(result?.becameDone, false);

  const rows = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  assert.equal(rows.find((row) => row.id === group.id)?.status, "done", "the parent was rolled up first");
  assert.ok(rows.some((row) => row.title === "Final check"), "the same tick added the final check");
});

test("a swarm that asks for nothing gets no check", async () => {
  const swarm = await swarmWithFinalCheck({ judgeProfileId: null, completionCommand: null });
  await makeTask(swarm.id, { title: "Line item totals", status: "done" });

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(result?.status, "done");
  assert.equal(result?.becameDone, true);
  assert.equal((await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id))).length, 1);
});

test("a document assembly failure blocks visibly and cannot publish or start its judge", async () => {
  const swarm = await swarmWithFinalCheck({ completionCommand: "review the document" });
  await db.update(swarms).set({ deliverable: "document" }).where(eq(swarms.id, swarm.id));
  await makeTask(swarm.id, { title: "The findings", status: "done" });

  const deps = starter();
  const result = await tickSwarm(ctx, swarm.id, deps);
  const rows = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  const assembly = rows.find((row) => row.title === "Assemble document");
  assert.equal(result?.status, "blocked");
  assert.equal(result?.becameDone, false);
  assert.equal(assembly?.status, "blocked");
  assert.equal(assembly?.attention, "failed");
  assert.match(assembly?.report ?? "", /branch|workspace/, "the provider failure is on the task");
  assert.ok(!rows.some((row) => row.title === "Final check"), "a judge cannot run before the document exists");
  assert.ok(!deps.calls.some((call) => call.role === "judge"));
});

test("a document assembly lease prevents two ticks from touching git and recovers after a crash", async () => {
  const swarm = await swarmWithFinalCheck({ completionCommand: "review the document" });
  await db.update(swarms).set({ deliverable: "document" }).where(eq(swarms.id, swarm.id));
  await makeTask(swarm.id, { title: "The findings", status: "done" });
  const assembly = await makeTask(swarm.id, {
    title: "Assemble document",
    status: "working",
    updatedAt: new Date(),
    flags: { [DOCUMENT_ASSEMBLY_FLAG]: true, reopenCount: 0 },
  });

  const concurrent = await tickSwarm(ctx, swarm.id, starter());
  const stillClaimed = await read(assembly.id);
  assert.equal(concurrent?.status, "running");
  assert.equal(stillClaimed.status, "working", "a fresh claim belongs to the tick already doing the git work");
  assert.equal(stillClaimed.report, null);

  await db
    .update(swarmTasks)
    .set({ updatedAt: new Date(Date.now() - 10 * 60_000) })
    .where(eq(swarmTasks.id, assembly.id));
  const recovered = await tickSwarm(ctx, swarm.id, starter());
  const failed = await read(assembly.id);
  assert.equal(recovered?.status, "blocked");
  assert.equal(failed.status, "blocked", "a stale claim is recovered and its provider failure is visible");
  assert.match(failed.report ?? "", /branch|workspace/);
});

test("a check that failed is not replaced by another, it is the planner's to decide about", async () => {
  /** A check that has reported gets no second judge. */
  const swarm = await swarmWithFinalCheck();
  await makeTask(swarm.id, { title: "Line item totals", status: "done" });
  await tickSwarm(ctx, swarm.id, starter());

  const rows = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  const check = rows.find((row) => row.title === "Final check")!;
  await db
    .update(swarmTasks)
    .set({ status: "failed", attention: "failed", report: "VERDICT: INCOMPLETE the retry is missing" })
    .where(eq(swarmTasks.id, check.id));
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.swarmTaskId, check.id));

  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.equal((await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id))).length, 2);
  assert.notEqual(result?.status, "done", "a swarm whose check failed is not finished");
});

test("a reopened swarm gets a new final check for its follow up", async () => {
  const swarm = await swarmWithFinalCheck();
  await makeTask(swarm.id, { title: "Initial work", status: "done" });
  await tickSwarm(ctx, swarm.id, starter());
  const [first] = await db.select().from(swarmTasks).where(eq(swarmTasks.title, "Final check"));
  assert.ok(first);
  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, first!.id));

  await db.update(swarms).set({ reopenCount: 1, status: "running" }).where(eq(swarms.id, swarm.id));
  await makeTask(swarm.id, { title: "Follow up", status: "done", followUpInstruction: "Address review" });
  await tickSwarm(ctx, swarm.id, starter());

  const checks = await db.select().from(swarmTasks).where(eq(swarmTasks.title, "Final check"));
  assert.equal(checks.length, 2, "the first verdict cannot approve later work");
  assert.equal(checks.find((row) => row.id !== first!.id)?.flags.reopenCount, 1);
});

test("a check is not added to a tree that is still being worked", async () => {
  const swarm = await swarmWithFinalCheck();
  await makeTask(swarm.id, { title: "Done", status: "done" });
  await makeTask(swarm.id, { title: "Still going", status: "working" });

  await tickSwarm(ctx, swarm.id, starter());
  const titles = (await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id))).map((r) => r.title);
  assert.ok(!titles.includes("Final check"));
});

/* Stalls that had no event to end them. */

/** An undecided report is told again, then past the bound flagged for a person. */
test("a planner that finished its turn without deciding a report is told again, and then a person is asked", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "commit abc" });

  const first = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(first?.plannerRunId);
  let previous = first.plannerRunId;
  for (let retell = 1; retell <= MAX_PLANNER_RETELLS; retell++) {
    await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, previous));
    const deps = starter();
    const again = await tickSwarm(ctx, swarm.id, deps);
    assert.ok(again?.plannerRunId, `undecided handover ${retell} wakes a planner`);
    const prompt = deps.calls.find((call) => call.role === "planner")!.prompt!;
    assert.match(prompt, new RegExp(`without accepting or rejecting task ${leaf.id}`), "the wake says it was left undecided");
    assert.match(prompt, /commit abc/, "with the report again");
    previous = again.plannerRunId;
  }
  assert.equal((await read(leaf.id)).flags.plannerRetells, MAX_PLANNER_RETELLS);
  const interrupted = (await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, leaf.id))).filter(
    (event) => event.kind === "review_interrupted",
  );
  assert.match(String((interrupted[0]?.detail as { note?: string })?.note), /without deciding/);

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, previous));
  const exhausted = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(exhausted?.plannerRunId, null, "a planner that will not decide is not woken forever");
  const row = await read(leaf.id);
  assert.equal(row.status, "working", "the report is still there to accept");
  assert.equal(row.attention, "failed", "and the board says a person has to decide");
  assert.equal(exhausted?.status, "blocked");
  const raised = (await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, leaf.id))).filter(
    (event) => event.kind === "attention_raised",
  );
  assert.equal(raised.length, 1);
  assert.equal((raised[0]!.detail as { reason?: string }).reason, "planner_undecided");

  await tickSwarm(ctx, swarm.id, starter());
  const again = (await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, leaf.id))).filter(
    (event) => event.kind === "attention_raised",
  );
  assert.equal(again.length, 1, "said once");
});

test("a report the planner asked a person about is not handed over again", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "reported", status: "working", report: "r" });
  const first = await tickSwarm(ctx, swarm.id, starter());
  await db.update(swarmTasks).set({ attention: "question" }).where(eq(swarmTasks.id, leaf.id));
  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, first!.plannerRunId!));
  const after = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(after?.plannerRunId, null, "waiting on a person is a decision");
});

/** Nothing starts an open leaf, so the planner is told about any it left. */
test("open leaves a planner left behind are put to it once the swarm is idle, once", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const busy = await makeTask(swarm.id, { title: "busy", status: "working" });
  const run = await runOn(swarm.id, busy.id, "running");
  const open = await makeTask(swarm.id, { title: "left open", status: "open" });

  const whileBusy = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(whileBusy?.plannerRunId, null, "while anything moves, an open leaf may be held back on purpose");
  assert.equal((await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id))).length, 0);

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, run.id));
  await db.update(swarmTasks).set({ status: "done" }).where(eq(swarmTasks.id, busy.id));
  const deps = starter();
  const idle = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(idle?.plannerRunId, "the planner is told");
  const prompt = deps.calls.find((call) => call.role === "planner")!.prompt!;
  assert.match(prompt, new RegExp(`Task ${open.id}`));
  assert.match(prompt, /still open/);
  assert.equal((await read(open.id)).status, "open", "an open leaf is not approved by the tick");
  assert.equal(deps.calls.filter((call) => call.role === "worker").length, 0);

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, idle.plannerRunId));
  const later = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(later?.plannerRunId, null, "told once per leaf");
});

test("a planner the plan limit refused pauses the swarm, and the next wake takes it out of the pause", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "reported", status: "working", report: "r" });

  const refused = await tickSwarm(ctx, swarm.id, starter([{ outOfCompute: "this team has used its agent hours.", cap: "plan" }]));
  assert.equal(refused?.plannerRunId, null);
  assert.equal(refused?.status, "paused");
  assert.equal((await readSwarm(swarm.id)).pausedReason, "plan_limit");

  const resumed = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(resumed?.plannerRunId, "the paused swarm still asks the door for its planner");
  const row = await readSwarm(swarm.id);
  assert.equal(row.status, "running");
  assert.equal(row.pausedReason, null);
});

test("a planner refused by the swarm's budget ends it on its budget", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { title: "reported", status: "working", report: "r" });
  const refused = await tickSwarm(ctx, swarm.id, starter([{ outOfCompute: "this swarm has spent its budget.", cap: "budget" }]));
  assert.equal(refused?.status, "budget_exhausted");
  assert.equal((await readSwarm(swarm.id)).pausedReason, "budget");
});

test("a resolver or a sub planner the plan limit refused pauses the swarm too", async () => {
  const conflicted = await makeSwarm({ status: "running" });
  const stuck = await makeTask(conflicted.id, { title: "stuck", status: "working", report: "r", flags: ACCEPTED });
  await db.insert(swarmLandings).values({ swarmId: conflicted.id, taskId: stuck.id, position: 0, status: "conflicted", error: "CONFLICT" });
  const resolver = await tickSwarm(ctx, conflicted.id, starter([{ outOfCompute: "out of hours", cap: "plan" }]));
  assert.equal(resolver?.status, "paused", "a conflict waiting on hours holds the whole queue");

  const delegated = await makeSwarm({ status: "running" });
  await makeTask(delegated.id, { title: "plan this part", nodeType: "plan", status: "assigned" });
  const subplanner = await tickSwarm(ctx, delegated.id, starter([{ outOfCompute: "out of hours", cap: "plan" }]));
  assert.equal(subplanner?.status, "paused");
});

test("a planning swarm is not paused by a refused planner, which would start an unapproved plan", async () => {
  const swarm = await makeSwarm({ status: "planning" });
  await swarmMessage(swarm.id, "please plan");
  const refused = await tickSwarm(ctx, swarm.id, starter([{ outOfCompute: "out of hours", cap: "plan" }]));
  assert.equal(refused?.status, "planning");
});

async function swarmMessage(swarmId: string, text: string) {
  const [message] = await db.insert(swarmMessages).values({ swarmId, text, userId: "u1", source: "person" }).returning();
  return message!;
}

test("a message handed to a planner that failed goes to the next one", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const message = await swarmMessage(swarm.id, "please also cover the empty cart");
  const first = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(first?.plannerRunId);
  await db.update(agentRuns).set({ status: "failed", error: "the agent exited 1" }).where(eq(agentRuns.id, first.plannerRunId));

  const deps = starter();
  const second = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(second?.plannerRunId, "the message wakes the next planner");
  assert.match(deps.calls.find((call) => call.role === "planner")!.prompt!, /empty cart/);
  const [row] = await db.select().from(swarmMessages).where(eq(swarmMessages.id, message.id));
  assert.equal(row!.status, "sent");
  assert.equal(row!.runId, second.plannerRunId);
});

test("a message handed to a planner a person stopped rides along with the next wake", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const message = await swarmMessage(swarm.id, "please also cover the empty cart");
  const first = await tickSwarm(ctx, swarm.id, starter());
  await db.update(agentRuns).set({ status: "cancelled" }).where(eq(agentRuns.id, first!.plannerRunId!));

  const stopped = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(stopped?.plannerRunId, null, "a stop is a choice: the message does not restart the planner");
  const [held] = await db.select().from(swarmMessages).where(eq(swarmMessages.id, message.id));
  assert.equal(held!.status, "queued", "but it is back in the queue");

  await makeTask(swarm.id, { title: "reported", status: "working", report: "r" });
  const deps = starter();
  const next = await tickSwarm(ctx, swarm.id, deps);
  assert.ok(next?.plannerRunId);
  assert.match(deps.calls.find((call) => call.role === "planner")!.prompt!, /empty cart/, "and goes with the next wake");
});

test("a planner that fails every turn is not woken forever by a message it never read", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const message = await swarmMessage(swarm.id, "hello");
  const planners: string[] = [];
  for (let turn = 0; turn < MAX_PLANNER_RETELLS; turn++) {
    const result = await tickSwarm(ctx, swarm.id, starter());
    assert.ok(result?.plannerRunId, `turn ${turn + 1} wakes a planner`);
    planners.push(result.plannerRunId);
    await db.update(agentRuns).set({ status: "failed", error: "auth failed" }).where(eq(agentRuns.id, result.plannerRunId));
  }
  const exhausted = await tickSwarm(ctx, swarm.id, starter());
  assert.equal(exhausted?.plannerRunId, null);
  const [row] = await db.select().from(swarmMessages).where(eq(swarmMessages.id, message.id));
  assert.equal(row!.status, "queued", "it waits for the next wake something else causes");
});

test("a planner restarted after its machine failed carries the messages it was handed", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const message = await swarmMessage(swarm.id, "hello");
  const first = await tickSwarm(ctx, swarm.id, starter());
  await db.update(agentRuns).set({ status: "failed", error: NO_MACHINE }).where(eq(agentRuns.id, first!.plannerRunId!));

  const restarted = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(restarted?.plannerRunId);
  const [row] = await db.select().from(swarmMessages).where(eq(swarmMessages.id, message.id));
  assert.equal(row!.status, "sent", "the restart reruns the same prompt, so the message is in it");
  assert.equal(row!.runId, restarted.plannerRunId);
});

test("a task starting over beside a failed sibling keeps the swarm running", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, {
    title: "failed sibling",
    status: "failed",
    attention: "failed",
    flags: { plannerToldAt: "2026-01-01T00:00:00.000Z" },
  });
  await makeTask(swarm.id, { title: "starting over", status: "assigned", flags: { startingOver: true } });
  const result = await tickSwarm(ctx, swarm.id, starter());
  assert.notEqual(result?.status, "failed", "work in flight is not a failed swarm");
  assert.notEqual((await readSwarm(swarm.id)).status, "failed");
});

test("a start over that finds its swarm failed puts it back to work", async () => {
  const swarm = await makeSwarm({ status: "failed" });
  await makeTask(swarm.id, {
    title: "failed sibling",
    status: "failed",
    attention: "failed",
    flags: { plannerToldAt: "2026-01-01T00:00:00.000Z" },
  });
  const leaf = await makeTask(swarm.id, { title: "starting over", status: "assigned", flags: { startingOver: true } });
  const original = ctx.worktrees;
  (ctx as { worktrees: unknown }).worktrees = { removeWorkspace: async () => {} };
  try {
    await performTaskStartOver(ctx, leaf.id);
  } finally {
    (ctx as { worktrees: unknown }).worktrees = original;
  }
  assert.equal((await readSwarm(swarm.id)).status, "running");
  assert.equal((await read(leaf.id)).flags.startingOver, undefined);

  const deps = starter();
  await tickSwarm(ctx, swarm.id, deps);
  assert.equal((await read(leaf.id)).status, "working", "and the task it cleared starts");
});

test("a start over Bento began by itself does not resume a swarm a person paused", async () => {
  const swarm = await makeSwarm({ status: "paused", pausedReason: "manual" });
  const leaf = await makeTask(swarm.id, { title: "starting over", status: "assigned", flags: { startingOver: true } });
  const original = ctx.worktrees;
  (ctx as { worktrees: unknown }).worktrees = { removeWorkspace: async () => {} };
  try {
    await performTaskStartOver(ctx, leaf.id);
  } finally {
    (ctx as { worktrees: unknown }).worktrees = original;
  }
  assert.equal((await readSwarm(swarm.id)).status, "paused");
});

/** A leaf retried or marked done by a person must not have its old branch land. */
test("a merge queue row whose leaf is no longer accepted is dropped rather than landed", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const retried = await makeTask(swarm.id, { title: "retried", status: "assigned", position: 0 });
  const finished = await makeTask(swarm.id, { title: "marked done", status: "done", position: 1 });
  const accepted = await makeTask(swarm.id, { title: "accepted", status: "working", report: "r", flags: ACCEPTED, position: 2 });
  await db.insert(swarmLandings).values([
    { swarmId: swarm.id, taskId: retried.id, position: 0 },
    { swarmId: swarm.id, taskId: finished.id, position: 1 },
    { swarmId: swarm.id, taskId: accepted.id, position: 2 },
  ]);
  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  const rows = await db.select().from(swarmLandings).where(eq(swarmLandings.swarmId, swarm.id));
  const byTask = new Map(rows.map((row) => [row.taskId, row]));
  assert.equal(byTask.get(retried.id)!.status, "cancelled", "a retried leaf's old branch is not landed");
  assert.equal(byTask.get(finished.id)!.status, "cancelled", "a person's done is not overridden");
  assert.equal(byTask.get(accepted.id)!.status, "landing");
  assert.deepEqual(landed, [byTask.get(accepted.id)!.id]);
  assert.equal((await read(finished.id)).status, "done");
});

test("a landing whose backoff ends within the grace is promoted", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "backing off", status: "working", report: "r", flags: ACCEPTED });
  await db.insert(swarmLandings).values({ swarmId: swarm.id, taskId: leaf.id, position: 0, notBefore: new Date(Date.now() + 2_000) });
  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(landed.length, 1);
});

/** Otherwise the partial unique index holds the queue behind it. */
test("a landing whose job is gone is sent again once its claim is stale", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "landing", status: "working", report: "r", flags: ACCEPTED });
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: leaf.id, position: 0, status: "landing", attempt: 1, startedAt: new Date() })
    .returning();
  const landed: string[] = [];
  const deps = { ...starter(), startLanding: async (_tx: unknown, id: string) => void landed.push(id) };

  const fresh = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(fresh?.landingPromoted, false, "a landing still within its job's life is left to its job");
  assert.deepEqual(landed, []);

  await db.update(swarmLandings).set({ startedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(swarmLandings.id, landing!.id));
  queued.length = 0;
  const stale = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(stale?.landingPromoted, true);
  assert.deepEqual(landed, [landing!.id]);
  assert.ok(queued.some((job) => job.queue === "swarm.land"), "the job is sent again");
  const [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "landing");
  assert.equal(row!.attempt, 2, "counted as an attempt");
  assert.ok(row!.startedAt!.getTime() > Date.now() - 60_000, "and the claim is renewed, so the next tick does not send it again");
});

test("a landing whose job keeps dying fails once its attempts are spent, and the planner is told", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "landing", status: "working", report: "r", flags: ACCEPTED });
  const [landing] = await db
    .insert(swarmLandings)
    .values({
      swarmId: swarm.id,
      taskId: leaf.id,
      position: 0,
      status: "landing",
      attempt: MAX_LANDING_ATTEMPTS,
      startedAt: new Date(Date.now() - 30 * 60_000),
    })
    .returning();
  const deps = { ...starter(), startLanding: async () => {} };
  await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  const [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "failed");
  assert.equal(row!.errorCode, "attempts_exhausted");
  const task = await read(leaf.id);
  assert.equal(task.status, "failed");
  assert.equal(task.flags.accepted, undefined, "the acceptance goes with the failure");
  assert.equal(task.flags.landingErrorCode, "attempts_exhausted");
  // The wake runs before the queue in a tick, so the next one hands it over.
  const told = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(told?.plannerRunId, "the planner is told");
});

test("a resolver whose machine was never made is not the conflict's one try", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, { title: "conflicted", status: "working", report: "r", flags: ACCEPTED });
  const [dead] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      swarmTaskId: leaf.id,
      role: "resolver",
      agentProfileId: PROFILE,
      prompt: "",
      status: "failed",
      error: NO_MACHINE,
    })
    .returning();
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: leaf.id, position: 0, status: "conflicted", error: "CONFLICT", resolverRunId: dead!.id })
    .returning();

  const deps = { ...starter(), startLanding: async () => {} };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.equal(result?.resolverRunIds.length, 1, "another resolver is put on it");
  const [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "conflicted", "still the conflict, not a landing that already had its try");
  assert.equal(row!.resolverRunId, result!.resolverRunIds[0]);
  assert.equal((await read(leaf.id)).flags.resolverRestarts, 1);
});

test("a resolver whose machine keeps failing is counted as the try once its restarts are spent", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const leaf = await makeTask(swarm.id, {
    title: "conflicted",
    status: "working",
    report: "r",
    flags: { ...ACCEPTED, resolverRestarts: MAX_SANDBOX_RESTARTS },
  });
  const [dead] = await db
    .insert(agentRuns)
    .values({ type: "swarm", swarmId: swarm.id, swarmTaskId: leaf.id, role: "resolver", agentProfileId: PROFILE, prompt: "", status: "failed", error: NO_MACHINE })
    .returning();
  const [landing] = await db
    .insert(swarmLandings)
    .values({ swarmId: swarm.id, taskId: leaf.id, position: 0, status: "conflicted", error: "CONFLICT", resolverRunId: dead!.id })
    .returning();
  const deps = { ...starter(), startLanding: async () => {} };
  const result = await tickSwarm(ctx, swarm.id, deps as unknown as SwarmTickDeps);
  assert.deepEqual(result?.resolverRunIds, []);
  const [row] = await db.select().from(swarmLandings).where(eq(swarmLandings.id, landing!.id));
  assert.equal(row!.status, "landing", "tried again as before, where a second conflict fails the leaf");
  assert.equal(row!.resolverRunId, dead!.id);
});

/** A held planner between turns gets the wake live: no run is queued. */
test("a planner held open between turns is told live, and nothing is queued for it", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const task = await makeTask(swarm.id, { status: "working", report: "did it" });
  await db.insert(swarmMessages).values({ swarmId: swarm.id, text: "please also do X", userId: "u1" });
  const held = await plannerRun(swarm.id, "running");

  const heard: string[] = [];
  let waiting = false;
  const liveInputs = new Map([
    [held.id, { delivery: "queue" as const, deliver: async (text: string) => { heard.push(text); return true; }, waiting: () => waiting }],
  ]);

  // Mid turn: held, exactly as a headless planner would be.
  const busy = await tickSwarm(ctx, swarm.id, { ...starter(), liveInputs });
  assert.equal(busy?.plannerRunId, null);
  assert.equal(busy?.plannerToldLiveId, null, "a planner mid turn is not interrupted");
  assert.equal(heard.length, 0);

  // Between turns: the wake goes into the process.
  waiting = true;
  const deps = { ...starter(), liveInputs };
  const told = await tickSwarm(ctx, swarm.id, deps);
  assert.equal(told?.plannerRunId, null, "no run was started");
  assert.equal(told?.plannerToldLiveId, held.id, "the held planner was told");
  assert.equal(deps.calls.length, 0);
  assert.equal(heard.length, 1);
  assert.match(heard[0]!, /please also do X/, "the person's message is in the wake");
  assert.match(heard[0]!, /did it/, "and so is the report");
  assert.deepEqual(queuedRunIds(), [], "and nothing was queued for the run workers");

  const [sent] = await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id));
  assert.equal(sent!.status, "sent");
  assert.equal(sent!.runId, held.id, "the message is bound to the held run");
  assert.equal((await read(task.id)).flags.plannerToldBy, held.id, "and so is the leaf's latch");

  // Folded once: the next tick has nothing left to say.
  const again = await tickSwarm(ctx, swarm.id, { ...starter(), liveInputs });
  assert.equal(again?.plannerToldLiveId, null);
  assert.equal(heard.length, 1);
});

test("a wake the held planner could not take waits for the next tick", async () => {
  const swarm = await makeSwarm({ status: "running" });
  await makeTask(swarm.id, { status: "working", report: "did it" });
  const held = await plannerRun(swarm.id, "running");
  // The session closed between the check and the write.
  const liveInputs = new Map([[held.id, { delivery: "queue" as const, deliver: async () => false, waiting: () => true }]]);

  const refused = await tickSwarm(ctx, swarm.id, { ...starter(), liveInputs });
  assert.equal(refused?.plannerToldLiveId, null);
  assert.equal(refused?.plannerRunId, null);
  // A write the planner could not take is put back: no latch, no handover
  // line.
  const [leaf] = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  assert.equal(leaf!.flags.plannerToldBy, undefined, "the leaf is not marked told");
  const handovers = await db.select().from(swarmTaskEvents).where(eq(swarmTaskEvents.taskId, leaf!.id));
  assert.deepEqual(handovers.map((event) => event.kind), [], "and no handover is logged");

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, held.id));
  const started = await tickSwarm(ctx, swarm.id, starter());
  assert.ok(started?.plannerRunId, "the news reached a new planner");
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, started.plannerRunId!));
  assert.match(run!.prompt, /did it/);
});

/** Held on another server: the tick names it and tickSwarm asks over the bus. */
test("a planner held open on another server is asked for over the bus", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const task = await makeTask(swarm.id, { status: "working", report: "did it" });
  const held = await plannerRun(swarm.id, "running", { ownerId: "server-elsewhere", ownerHeartbeatAt: new Date() });
  const controls: { runId: string; action: string }[] = [];
  const off = ctx.bus.onRunControl((control) => controls.push(control));
  try {
    const deps = { ...starter(), liveInputs: new Map(), instanceId: "this-server" };
    const result = await tickSwarm(ctx, swarm.id, deps);
    assert.equal(result?.plannerRunId, null, "no second planner is started");
    assert.equal(result?.plannerToldLiveId, null);
    assert.equal(result?.plannerHeldElsewhereId, held.id, "the tick names the planner held elsewhere");
    assert.deepEqual(controls, [{ runId: held.id, action: "tick" }], "and its holder is asked to tick");
    assert.equal((await read(task.id)).flags.plannerToldBy, undefined, "nothing is latched here");

    // Once that server's lease has lapsed nobody can be asked: the wake
    // waits.
    controls.length = 0;
    await db.update(agentRuns).set({ ownerHeartbeatAt: new Date(Date.now() - 10 * 60_000) }).where(eq(agentRuns.id, held.id));
    const stale = await tickSwarm(ctx, swarm.id, deps);
    assert.equal(stale?.plannerHeldElsewhereId, null);
    assert.equal(stale?.plannerRunId, null);
    assert.deepEqual(controls, []);

    // On an adapter with no live mode it is not "elsewhere", only mid turn.
    await db.update(agentRuns).set({ ownerId: "this-server", ownerHeartbeatAt: new Date() }).where(eq(agentRuns.id, held.id));
    const mine = await tickSwarm(ctx, swarm.id, deps);
    assert.equal(mine?.plannerHeldElsewhereId, null);
    assert.deepEqual(controls, []);
  } finally {
    off();
  }
});

/** A held planner's next turn is refused like a new run, and it is closed. */
test("a held planner refused for budget is closed, and its news waits", async () => {
  const swarm = await makeSwarm({ status: "running" });
  const task = await makeTask(swarm.id, { status: "working", report: "did it" });
  const held = await plannerRun(swarm.id, "running");
  const heard: string[] = [];
  let closed = 0;
  const liveInputs = new Map([[held.id, {
    delivery: "queue" as const,
    deliver: async (text: string) => { heard.push(text); return true; },
    waiting: () => true,
    close: () => { closed += 1; },
  }]]);

  const result = await tickSwarm(ctx, swarm.id, {
    ...starter(),
    liveInputs,
    checkCompute: async () => ({ outOfCompute: "This swarm has spent its budget.", cap: "budget" as const }),
  });
  assert.equal(heard.length, 0, "the planner is not given another paid turn");
  assert.equal(closed, 1, "it is closed instead");
  assert.equal(result?.plannerToldLiveId, null);
  assert.equal((await read(task.id)).flags.plannerToldBy, undefined, "the news waits for whatever starts next");
});
