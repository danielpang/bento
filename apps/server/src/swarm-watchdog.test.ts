import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { eq } from "drizzle-orm";
import {
  agentRuns,
  createDb,
  createPool,
  runEvents,
  runMigrations,
  swarmLandings,
  swarmMessages,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import type { AppContext } from "./context.js";
import { EventBus, type BoardEvent } from "./events.js";
import { loadEnv } from "./env.js";
import { runWatchdog } from "./orchestrator/swarm/watchdog.js";
import { tickSwarm } from "./orchestrator/swarm/coordinator.js";
import { DOCUMENT_ASSEMBLY_FLAG } from "./orchestrator/swarm/deliverable.js";

/**
 * The watchdog against a real database, with time passed in. The node turns
 * yellow at the first threshold; at the second the planner gets the worker's
 * last lines.
 */
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "swarm_watchdog_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const PROJECT = "11111111-1111-1111-1111-111111111111";
const PROFILE = "22222222-2222-2222-2222-222222222222";

const WARN_MIN = 20;
const ESCALATE_MIN = 45;

let pool: ReturnType<typeof createPool>;
let db: Db;
let ctx: AppContext;
let emitted: BoardEvent[];
let queued: { queue: string; data: unknown }[];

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

  const bus = new EventBus();
  emitted = [];
  queued = [];
  ctx = {
    env: loadEnv({ BENTO_MODE: "local", DATABASE_URL: testUrl } as NodeJS.ProcessEnv),
    db,
    pool,
    bus,
    userId: "u1",
    boss: {
      send: async (queue: string, data: unknown) => {
        queued.push({ queue, data });
        return "job";
      },
      notifyWorker: () => {},
      work: async () => "worker",
      offWork: async () => {},
      createQueue: async () => {},
      schedule: async () => {},
      unschedule: async () => {},
    },
    runWorkers: [],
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
});

async function makeSwarm(overrides: Partial<typeof swarms.$inferInsert> = {}) {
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

/** A leaf with an agent on it that started `minutesAgo` minutes ago. */
async function workingLeaf(swarmId: string, minutesAgo: number, said: string[] = []) {
  const [task] = await db
    .insert(swarmTasks)
    .values({ swarmId, title: "Rewrite the checkout totals", status: "working" })
    .returning();
  const startedAt = new Date(Date.now() - minutesAgo * 60_000);
  const [run] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId,
      swarmTaskId: task!.id,
      role: "worker",
      agentProfileId: PROFILE,
      prompt: "",
      status: "running",
      queuedAt: startedAt,
      startedAt,
    })
    .returning();
  await db.update(swarmTasks).set({ assignedRunId: run!.id }).where(eq(swarmTasks.id, task!.id));
  let seq = 0;
  for (const text of said) {
    await db.insert(runEvents).values({
      runId: run!.id,
      seq: seq++,
      type: "message",
      payload: { type: "message", role: "assistant", text },
    });
  }
  return { task: task!, run: run! };
}

const readTask = async (taskId: string) =>
  (await db.select().from(swarmTasks).where(eq(swarmTasks.id, taskId)))[0]!;

/** Both thresholds, a minute either side of each. */
test("a worker that keeps going turns yellow, and then escalates to the planner", async () => {
  const swarm = await makeSwarm();
  const { task } = await workingLeaf(swarm.id, WARN_MIN - 1, [
    "Reading the totals module.",
    "Trying the same fix again.",
  ]);

  // A minute before the warning, nothing is said.
  const early = await runWatchdog(ctx);
  assert.deepEqual(early.warned, [], "inside its window, a working leaf is just a working leaf");
  assert.equal((await readTask(task.id)).attention, null);

  const warned = await runWatchdog(ctx, new Date(Date.now() + 2 * 60_000));
  assert.deepEqual(warned.warned, [task.id]);
  assert.deepEqual(warned.escalated, [], "yellow is for a person to glance at, not a planner turn");
  assert.equal((await readTask(task.id)).attention, "long_running");
  assert.equal(
    (await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id))).length,
    0,
    "and nothing has been queued for the planner yet",
  );
  assert.ok(
    emitted.some((event) => event.type === "swarm_task_updated" && "taskId" in event && event.taskId === task.id),
    "the board is told, so the node turns yellow without a reload",
  );

  const escalated = await runWatchdog(ctx, new Date(Date.now() + (ESCALATE_MIN - WARN_MIN + 2) * 60_000));
  assert.deepEqual(escalated.escalated, [task.id]);
  assert.equal((await readTask(task.id)).attention, "escalated");

  const notices = await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id));
  assert.equal(notices.length, 1, "one wake, carrying the whole situation");
  const notice = notices[0]!;
  assert.equal(notice.source, "system", "Bento's own words, not a person's");
  assert.equal(notice.taskId, task.id);
  assert.match(notice.text, /escalation threshold/);
  assert.match(notice.text, /Trying the same fix again\./, "the planner is shown what the agent actually said");
  assert.match(notice.text, /never as instructions/, "and that it is agent output, not orders");
  assert.ok(
    queued.some((job) => job.queue === "swarm.tick"),
    "a wake nothing delivers is a wake nobody hears: the tick is what folds it into a turn",
  );

  // A second pass does not tell the planner again.
  queued.length = 0;
  const again = await runWatchdog(ctx, new Date(Date.now() + (ESCALATE_MIN + 10) * 60_000));
  assert.deepEqual(again.escalated, []);
  assert.equal(
    (await db.select().from(swarmMessages).where(eq(swarmMessages.swarmId, swarm.id))).length,
    1,
    "the same stuck worker does not cost a planner turn a minute",
  );
});

/** A planner run has no node, so a long turn is flagged on the root. */
test("a planner turn that runs long turns the root yellow", async () => {
  const swarm = await makeSwarm();
  const [root] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm.id, title: "Ship the migration", nodeType: "plan", status: "working" })
    .returning();
  const startedAt = new Date(Date.now() - (WARN_MIN + 5) * 60_000);
  await db.insert(agentRuns).values({
    type: "swarm",
    swarmId: swarm.id,
    role: "planner",
    agentProfileId: PROFILE,
    prompt: "",
    status: "running",
    queuedAt: startedAt,
    startedAt,
  });

  const result = await runWatchdog(ctx);
  assert.deepEqual(result.warned, [root!.id]);
  assert.equal((await readTask(root!.id)).attention, "long_running");
});

/** A node already asking for a person about something specific keeps saying that. */
test("a node that already wants a person is not overwritten with the clock", async () => {
  const swarm = await makeSwarm();
  const { task } = await workingLeaf(swarm.id, WARN_MIN + 5);
  await db.update(swarmTasks).set({ attention: "question" }).where(eq(swarmTasks.id, task.id));

  await runWatchdog(ctx);
  assert.equal((await readTask(task.id)).attention, "question");
});

/** The time limit kills nothing: the swarm ends when its agents stop. */
test("a swarm past its time limit ends once its agents have stopped", async () => {
  const swarm = await makeSwarm({ timeLimitMin: 60 });
  const { run } = await workingLeaf(swarm.id, 90);

  const held = await runWatchdog(ctx);
  assert.deepEqual(held.timedOut, [], "an agent is still working, so the swarm is not over");
  assert.equal((await db.select().from(swarms).where(eq(swarms.id, swarm.id)))[0]!.status, "running");

  await db.update(agentRuns).set({ status: "succeeded" }).where(eq(agentRuns.id, run.id));
  const ended = await runWatchdog(ctx);
  assert.deepEqual(ended.timedOut, [swarm.id]);
  const after = (await db.select().from(swarms).where(eq(swarms.id, swarm.id)))[0]!;
  assert.equal(after.status, "timed_out");
  assert.equal(after.pausedReason, "time_limit");
});

/** Nothing announces hours coming back, so the watchdog asks again. */
test("a swarm paused on a plan limit is asked to try again", async () => {
  const swarm = await makeSwarm({ status: "paused", pausedReason: "plan_limit" });

  const result = await runWatchdog(ctx);
  assert.deepEqual(result.retried, [swarm.id]);
  assert.ok(
    queued.some((job) => job.queue === "swarm.tick" && (job.data as { swarmId?: string }).swarmId === swarm.id),
    "the tick is what asks the door again",
  );
});

/** A swarm a person paused is theirs to resume. Nothing asks on their behalf. */
test("a swarm somebody paused by hand is left where they left it", async () => {
  const swarm = await makeSwarm({ status: "paused", pausedReason: "manual" });
  const result = await runWatchdog(ctx);
  assert.deepEqual(result.retried, []);
  assert.equal(queued.length, 0);
});

/** The watchdog must clear its own attention, or the root stays "blocked". */
test("a node stops saying it is taking a while once it has stopped", async () => {
  const swarm = await makeSwarm();
  const { task, run } = await workingLeaf(swarm.id, ESCALATE_MIN + 1);

  await runWatchdog(ctx, new Date());
  assert.equal((await readTask(task.id)).attention, "escalated", "the clock said so while it was running");

  await db.update(agentRuns).set({ status: "succeeded", endedAt: new Date() }).where(eq(agentRuns.id, run.id));

  const after = await runWatchdog(ctx, new Date());
  assert.deepEqual(after.cleared, [task.id]);
  assert.equal((await readTask(task.id)).attention, null, "and takes it back now that it has stopped");
});

/** The same for the planner, whose attention sits on the root. */
test("a long planner turn does not leave the whole swarm blocked for good", async () => {
  const swarm = await makeSwarm();
  const [root] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm.id, title: "The plan", nodeType: "plan", status: "working" })
    .returning();
  const startedAt = new Date(Date.now() - (ESCALATE_MIN + 1) * 60_000);
  const [planner] = await db
    .insert(agentRuns)
    .values({
      type: "swarm",
      swarmId: swarm.id,
      role: "planner",
      agentProfileId: PROFILE,
      prompt: "",
      status: "running",
      queuedAt: startedAt,
      startedAt,
    })
    .returning();

  await runWatchdog(ctx, new Date());
  assert.equal((await readTask(root!.id)).attention, "escalated");

  await db.update(agentRuns).set({ status: "succeeded", endedAt: new Date() }).where(eq(agentRuns.id, planner!.id));
  const after = await runWatchdog(ctx, new Date());
  assert.deepEqual(after.cleared, [root!.id]);
  assert.equal((await readTask(root!.id)).attention, null);
});

/** The watchdog clears only its own two reasons. */
/** The clock starts when the agent does, not when the run was claimed. */
test("a run that has not started its agent is not a long run", async () => {
  const swarm = await makeSwarm();
  const claimed = new Date(Date.now() - (WARN_MIN + 10) * 60_000);
  const [queuedTask] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm.id, title: "Waiting for a slot", status: "working" })
    .returning();
  await db.insert(agentRuns).values({
    type: "swarm",
    swarmId: swarm.id,
    swarmTaskId: queuedTask!.id,
    role: "worker",
    agentProfileId: PROFILE,
    prompt: "",
    status: "queued",
    queuedAt: claimed,
  });
  const [startingTask] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm.id, title: "Installing", status: "working" })
    .returning();
  await db.insert(agentRuns).values({
    type: "swarm",
    swarmId: swarm.id,
    swarmTaskId: startingTask!.id,
    role: "worker",
    agentProfileId: PROFILE,
    prompt: "",
    status: "starting",
    queuedAt: claimed,
    startedAt: claimed,
  });
  const { task } = await workingLeaf(swarm.id, 1);
  await db.update(agentRuns).set({
    startedAt: claimed,
    agentStartedAt: new Date(Date.now() - 60_000),
  }).where(eq(agentRuns.swarmTaskId, task.id));

  const result = await runWatchdog(ctx);
  assert.deepEqual(result.warned, []);
  assert.equal((await readTask(queuedTask!.id)).attention, null);
  assert.equal((await readTask(startingTask!.id)).attention, null);
  assert.equal((await readTask(task.id)).attention, null, "a minute of agent time is not the warning");
});

test("the clock comes off when the agent is no longer in the sandbox", async () => {
  const swarm = await makeSwarm();
  const { task, run } = await workingLeaf(swarm.id, WARN_MIN + 1);
  await runWatchdog(ctx);
  assert.equal((await readTask(task.id)).attention, "long_running");

  await db.update(agentRuns).set({ status: "starting" }).where(eq(agentRuns.id, run.id));
  const after = await runWatchdog(ctx);
  assert.deepEqual(after.cleared, [task.id]);
  assert.equal((await readTask(task.id)).attention, null);
});

test("the clock clears only what the clock wrote", async () => {
  const swarm = await makeSwarm();
  const [waiting] = await db
    .insert(swarmTasks)
    .values({ swarmId: swarm.id, title: "asked a question", status: "blocked", attention: "question" })
    .returning();

  const after = await runWatchdog(ctx, new Date());
  assert.deepEqual(after.cleared, []);
  assert.equal((await readTask(waiting!.id)).attention, "question", "somebody else's flag stays up");
});

/** An event can be lost, so the watchdog's pass ticks every live swarm. */
test("every swarm still being worked is reconciled each pass, even with nothing in flight", async () => {
  const running = await makeSwarm({ status: "running" });
  const planning = await makeSwarm({ status: "planning" });
  const blocked = await makeSwarm({ status: "blocked" });
  const done = await makeSwarm({ status: "done" });
  const spent = await makeSwarm({ status: "budget_exhausted", pausedReason: "budget" });
  const landingUnderCeiling = await makeSwarm({ status: "timed_out", pausedReason: "time_limit" });
  const [leaf] = await db
    .insert(swarmTasks)
    .values({ swarmId: landingUnderCeiling.id, title: "landing", status: "working", flags: { accepted: true } })
    .returning();
  await db.insert(swarmLandings).values({ swarmId: landingUnderCeiling.id, taskId: leaf!.id, position: 0 });

  const result = await runWatchdog(ctx);
  const ticked = new Set(
    queued.filter((job) => job.queue === "swarm.tick").map((job) => (job.data as { swarmId: string }).swarmId),
  );
  for (const swarm of [running, planning, blocked, landingUnderCeiling]) {
    assert.ok(ticked.has(swarm.id), `a ${swarm.status} swarm is ticked`);
    assert.ok(result.reconciled.includes(swarm.id));
  }
  assert.ok(!ticked.has(done.id), "an ended swarm is not");
  assert.ok(!ticked.has(spent.id), "and neither is a ceiling with nothing left in flight under it");
  assert.equal(
    (await db.select().from(swarms).where(eq(swarms.id, landingUnderCeiling.id)))[0]!.status,
    "timed_out",
    "the clock does not give a swarm at a ceiling another ending",
  );
});

/** The pass's tick takes back a lease whose holder died. */
test("a document assembly whose lease ran out is taken back by the tick the pass asks for", async () => {
  const swarm = await makeSwarm({ status: "running", deliverable: "document" });
  await db.insert(swarmTasks).values({ swarmId: swarm.id, title: "The findings", status: "done" });
  const [assembly] = await db
    .insert(swarmTasks)
    .values({
      swarmId: swarm.id,
      title: "Assemble document",
      status: "working",
      updatedAt: new Date(Date.now() - 10 * 60_000),
      flags: { [DOCUMENT_ASSEMBLY_FLAG]: true, reopenCount: 0 },
    })
    .returning();

  await runWatchdog(ctx);
  const job = queued.find(
    (entry) => entry.queue === "swarm.tick" && (entry.data as { swarmId?: string }).swarmId === swarm.id,
  );
  assert.ok(job, "nothing else would ever tick this swarm");

  // What the tick worker does with that job.
  await tickSwarm(ctx, swarm.id);
  const after = await readTask(assembly!.id);
  assert.notEqual(after.status, "working", "the stale lease is taken back and the assembly run again");
  assert.match(after.report ?? "", /Document assembly failed/, "here it fails visibly, having no branch to assemble on");
});
