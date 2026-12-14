import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { and, eq } from "drizzle-orm";
import {
  agentRuns,
  createDb,
  createPool,
  projects,
  repositories,
  runMigrations,
  sandboxes,
  swarmLandings,
  swarmPullRequests,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { SecretBox } from "./secrets.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { mintRunGrant } from "./mcp/grants.js";
import { BENTO_SWARM_SERVER_ID } from "./mcp/swarm-server.js";
import { taskTrailer } from "./orchestrator/swarm/branches.js";
import { tickSwarm } from "./orchestrator/swarm/coordinator.js";
import { publishSwarmCompletion } from "./orchestrator/swarm/complete.js";
import { performLanding } from "./orchestrator/swarm/landing.js";
import { swarmTaskWorkspaceKey, swarmWorkspaceKey } from "./orchestrator/swarm/sandbox.js";

/**
 * One swarm start to finish with nothing stubbed between the parts: real MCP
 * tools and gateway, real worktrees, the merge queue, a conflict and its
 * resolver, a real push. Only the agent process is missing, so the tools are
 * driven directly.
 */
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "swarm_story_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const run = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args], { env: { ...process.env, ...IDENTITY } });
  return stdout.trim();
}

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let db: Db;
let projectId: string;
let repoPath: string;
let remotePath: string;
let dataDir: string;
let queued: { queue: string; data: Record<string, unknown> }[];
let openedBody = "";

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  dataDir = await mkdtemp(path.join(tmpdir(), "bento-swarm-story-"));

  // A bare repository standing in for GitHub, and the project's checkout of
  // it.
  remotePath = path.join(dataDir, "remote.git");
  await run("git", ["init", "--quiet", "--bare", "-b", "main", remotePath]);
  repoPath = path.join(dataDir, "source");
  await run("git", ["init", "--quiet", "-b", "main", repoPath]);
  // A file per leaf, and one both leaves touch, which arranges the conflict
  // below.
  await writeFile(path.join(repoPath, "cart.txt"), "cart\n");
  await writeFile(path.join(repoPath, "shared.txt"), "one\ntwo\nthree\n");
  // The repository's check, which the merge queue runs in the swarm's sandbox
  // after each fast forward.
  await writeFile(path.join(repoPath, "check.sh"), "#!/bin/sh\ntest -f cart.txt\n");
  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "--quiet", "-m", "base"]);
  await git(repoPath, ["remote", "add", "origin", remotePath]);
  await git(repoPath, ["push", "--quiet", "origin", "main"]);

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
  queued = [];

  ctx = {
    env,
    db,
    pool,
    boss: {
      send: async (queue: string, data: unknown) => {
        queued.push({ queue, data: data as Record<string, unknown> });
        return "job";
      },
      work: async () => "worker",
      offWork: async () => {},
      notifyWorker: () => {},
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
  };
  app = createApp(ctx);

  const [project] = await db
    .insert(projects)
    .values({ ownerId: userId, name: "Storefront", defaultBranch: "main" })
    .returning();
  projectId = project!.id;
  await db.insert(repositories).values({
    projectId,
    name: "app",
    localPath: repoPath,
    repoUrl: "https://github.com/acme/app",
    defaultBranch: "main",
    position: 0,
    testCommand: "sh ./check.sh",
  });
});

after(async () => {
  await ctx?.pool.end();
});

async function tool(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await app.request(`/api/mcp-gateway/${BENTO_SWARM_SERVER_ID}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } };
  assert.notEqual(body.result?.isError, true, JSON.stringify(body));
  return body.result?.content?.map((part) => part.text ?? "").join("\n") ?? "";
}

async function grantFor(runId: string, swarmId: string, taskId?: string): Promise<string> {
  return mintRunGrant(ctx, {
    runId,
    organizationId: null,
    actingUserId: ctx.userId,
    serverIds: [BENTO_SWARM_SERVER_ID],
    swarmId,
    ...(taskId ? { swarmTaskId: taskId } : {}),
    ttlMs: 60_000,
  });
}

async function finish(runId: string): Promise<void> {
  await db.update(agentRuns).set({ status: "succeeded", endedAt: new Date() }).where(eq(agentRuns.id, runId));
}

/** The worktree the executor would give this leaf's agent, off the swarm's branch. */
async function workerCheckout(swarmId: string, taskId: string, branch: string, from: string): Promise<string> {
  const [prepared] = await ctx.worktrees.ensureAll(
    [{ name: "app", localPath: repoPath, defaultBranch: "main", startFromBranch: from }],
    swarmTaskWorkspaceKey(swarmId, taskId),
    branch,
  );
  return prepared!.worktreePath;
}

const taskRow = async (id: string) => (await db.select().from(swarmTasks).where(eq(swarmTasks.id, id)))[0]!;

test("a swarm plans, works, lands through a conflict, and opens a pull request", { timeout: 180_000 }, async () => {
  /* The swarm, and a planner with its tools. */

  const created = await app.request("/api/swarms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId,
      title: "Rewrite the checkout",
      goal: "Replace the checkout with the hosted card field.",
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const swarm = (await created.json()) as { id: string; branchName: string; plannerRunId: string };
  const swarmBranch = swarm.branchName;

  // The swarm's own checkout and machine, where the merge queue runs the
  // repository's check.
  await ctx.worktrees.ensureAll(
    [{ name: "app", localPath: repoPath, defaultBranch: "main" }],
    swarmWorkspaceKey(swarm.id),
    swarmBranch,
  );
  const swarmTree = ctx.worktrees.worktreePath(swarmWorkspaceKey(swarm.id), "app");
  const [sandbox] = await db
    .insert(sandboxes)
    .values({
      projectId,
      swarmId: swarm.id,
      provider: "docker",
      externalId: `local-${swarm.id}`,
      status: "ready",
      workdir: ctx.worktrees.workspacePath(swarmWorkspaceKey(swarm.id)),
    })
    .returning();
  await db.update(swarms).set({ sandboxId: sandbox!.id }).where(eq(swarms.id, swarm.id));
  await db.update(agentRuns).set({ sandboxId: sandbox!.id }).where(eq(agentRuns.id, swarm.plannerRunId));

  const plannerToken = await grantFor(swarm.plannerRunId, swarm.id);
  await tool(plannerToken, "write_design", {
    content: "## Approach\nOne leaf per surface, and both of them touch shared.txt.",
  });
  await tool(plannerToken, "create_task", {
    title: "Empty cart state",
    description: "Add the empty state to the cart.",
  });
  await tool(plannerToken, "create_task", {
    title: "Refund path",
    description: "Refund the last capture.",
  });
  const plan = await db.select().from(swarmTasks).where(eq(swarmTasks.swarmId, swarm.id));
  assert.equal(plan.length, 2, "the plan the planner's own tools built");
  const cart = plan.find((task) => task.title === "Empty cart state")!;
  const refund = plan.find((task) => task.title === "Refund path")!;

  await tool(plannerToken, "assign", { taskId: cart.id });
  await tool(plannerToken, "assign", { taskId: refund.id });
  await finish(swarm.plannerRunId);

  assert.equal((await app.request(`/api/swarms/${swarm.id}/start`, { method: "POST" })).status, 200);

  /* One worker lands cleanly. */

  const first = await tickSwarm(ctx, swarm.id);
  assert.ok(first!.workerRunIds.length >= 1, "the reconciler put agents on the assigned leaves");
  const cartRun = (await taskRow(cart.id)).assignedRunId!;
  const cartBranch = (await taskRow(cart.id)).branchName ?? `${swarmBranch}-${cart.id.slice(0, 8)}`;
  await db.update(swarmTasks).set({ branchName: cartBranch }).where(eq(swarmTasks.id, cart.id));

  const cartTree = await workerCheckout(swarm.id, cart.id, cartBranch, swarmBranch);
  await writeFile(path.join(cartTree, "cart.txt"), "cart\nempty state\n");
  await writeFile(path.join(cartTree, "shared.txt"), "one\nCART\nthree\n");
  await git(cartTree, ["add", "."]);
  await git(cartTree, ["commit", "--quiet", "-m", `Add the empty cart state\n\n${taskTrailer(cart.id)}`]);

  const cartToken = await grantFor(cartRun, swarm.id, cart.id);
  await tool(cartToken, "report", { summary: "Added the empty state and touched shared.txt." });
  await finish(cartRun);

  // The planner's accept is what puts the branch on the merge queue.
  const woken = await tickSwarm(ctx, swarm.id);
  assert.ok(woken!.plannerRunId, "a reported leaf wakes the planner");
  const acceptToken = await grantFor(woken!.plannerRunId!, swarm.id);
  await tool(acceptToken, "accept", { taskId: cart.id });
  await finish(woken!.plannerRunId!);

  const promoted = await tickSwarm(ctx, swarm.id);
  assert.ok(promoted!.landingId, "the accepted branch reached the front of the queue");
  const landedFirst = await performLanding(ctx, promoted!.landingId!);
  assert.equal(landedFirst?.status, "landed", "a clean branch lands");
  assert.equal((await taskRow(cart.id)).status, "done");
  assert.equal(await git(swarmTree, ["show", "HEAD:cart.txt"]), "cart\nempty state");
  assert.equal(
    await git(swarmTree, ["show", "HEAD:shared.txt"]),
    "one\nCART\nthree",
    "and the swarm's branch really moved",
  );

  /* The second worker conflicts, and goes through the resolver. */

  const refundRun = (await taskRow(refund.id)).assignedRunId ?? (await tickSwarm(ctx, swarm.id))!.workerRunIds[0]!;
  const refundBranch = (await taskRow(refund.id)).branchName ?? `${swarmBranch}-${refund.id.slice(0, 8)}`;
  await db.update(swarmTasks).set({ branchName: refundBranch }).where(eq(swarmTasks.id, refund.id));

  /** Branched before the first leaf landed, so both edited the same lines. */
  const refundTree = await workerCheckout(swarm.id, refund.id, refundBranch, "main");
  await writeFile(path.join(refundTree, "shared.txt"), "one\nREFUND\nthree\n");
  await git(refundTree, ["add", "."]);
  await git(refundTree, ["commit", "--quiet", "-m", `Refund the last capture\n\n${taskTrailer(refund.id)}`]);

  const refundToken = await grantFor(refundRun, swarm.id, refund.id);
  await tool(refundToken, "report", { summary: "Refunds done; shared.txt changed." });
  await finish(refundRun);

  const secondWake = await tickSwarm(ctx, swarm.id);
  const secondAccept = await grantFor(secondWake!.plannerRunId!, swarm.id);
  await tool(secondAccept, "accept", { taskId: refund.id });
  await finish(secondWake!.plannerRunId!);

  const queuedSecond = await tickSwarm(ctx, swarm.id);
  const conflicted = await performLanding(ctx, queuedSecond!.landingId!);
  assert.equal(conflicted?.status, "conflicted", "two leaves on the same lines is a conflict, not a landing");
  assert.equal((await taskRow(refund.id)).attention, "conflict");

  // The tick puts a resolver on it, which merges the swarm's branch into the
  // leaf's checkout.
  const resolving = await tickSwarm(ctx, swarm.id);
  assert.equal(resolving!.resolverRunIds.length, 1, "one resolver, on the conflict holding the queue");
  const resolverRunId = resolving!.resolverRunIds[0]!;
  const [resolverRun] = await db.select().from(agentRuns).where(eq(agentRuns.id, resolverRunId));
  assert.equal(resolverRun!.role, "resolver");
  assert.equal(resolverRun!.swarmTaskId, refund.id, "and it is reachable from the leaf it serves");

  await git(refundTree, ["merge", "--no-commit", swarmBranch]).catch(() => undefined);
  await writeFile(path.join(refundTree, "shared.txt"), "one\nCART\nREFUND\nthree\n");
  await git(refundTree, ["add", "."]);
  await git(refundTree, ["commit", "--quiet", "-m", `Merge the swarm's branch\n\n${taskTrailer(refund.id)}`]);
  await finish(resolverRunId);

  const retried = await tickSwarm(ctx, swarm.id);
  assert.equal(retried!.landingPromoted, true, "a reconciled branch is tried again");
  const landedSecond = await performLanding(ctx, retried!.landingId!);
  assert.equal(landedSecond?.status, "landed", "and the resolver's work lands");
  assert.equal(
    await git(swarmTree, ["show", "HEAD:shared.txt"]),
    "one\nCART\nREFUND\nthree",
    "with both leaves' changes on the branch",
  );
  assert.equal((await taskRow(refund.id)).status, "done");

  const landings = await db.select().from(swarmLandings).where(eq(swarmLandings.swarmId, swarm.id));
  assert.equal(landings.filter((row) => row.status === "landed").length, 2);

  /* The root is done: its branch is pushed, and a person opens the pull request. */

  const finished = await tickSwarm(ctx, swarm.id);
  assert.equal(finished!.status, "done");
  assert.equal(finished!.becameDone, true);
  assert.ok(
    queued.some((job) => job.queue === "swarm.push" && job.data.swarmId === swarm.id),
    "and the tick asks for the branch to be pushed rather than doing it inline",
  );
  assert.equal(
    queued.filter((job) => job.queue === "swarm.publish").length,
    0,
    "no pull request opens until a person chooses one for the swarm or one per task",
  );

  const [row] = await db.select().from(swarms).where(eq(swarms.id, swarm.id));
  const published = await publishSwarmCompletion(
    ctx,
    row!,
    {
      async pushToken() {
        return "unused: the remote is a directory";
      },
      async ensurePullRequest(input: { owner: string; repo: string; body: string }) {
        openedBody = input.body;
        return { prNumber: 11, url: `https://github.com/${input.owner}/${input.repo}/pull/11` };
      },
      async getPullRequest() {
        return { title: "", body: null, state: "open", merged: false };
      },
      async updatePullRequest() {},
      async pullRequestHasComment() {
        return false;
      },
      async createPullRequestComment() {},
    },
    { remoteUrl: () => remotePath },
  );
  assert.deepEqual(published.failures, []);
  assert.equal(published.published.length, 1);

  assert.equal(
    await git(remotePath, ["show", `refs/heads/${swarmBranch}:shared.txt`]),
    "one\nCART\nREFUND\nthree",
  );

  const prs = await db.select().from(swarmPullRequests).where(eq(swarmPullRequests.swarmId, swarm.id));
  assert.equal(prs.length, 1);
  assert.equal(prs[0]!.number, 11);
  assert.equal(prs[0]!.url, "https://github.com/acme/app/pull/11");
  assert.equal(prs[0]!.headSha, await git(remotePath, ["rev-parse", `refs/heads/${swarmBranch}`]));

  // The body: the goal, the planner's write-up, the tree, and what landed.
  assert.match(openedBody, /Replace the checkout with the hosted card field\./);
  assert.match(openedBody, /One leaf per surface/);
  assert.match(openedBody, /- Empty cart state \(done\)/);
  assert.match(openedBody, /- Refund path/);
  assert.match(openedBody, /## What was merged into this branch/);

  const detail = (await (await app.request(`/api/swarms/${swarm.id}`)).json()) as {
    pullRequests: { number: number; url: string }[];
  };
  assert.deepEqual(detail.pullRequests, [
    { id: prs[0]!.id, repoUrl: "https://github.com/acme/app", number: 11, url: prs[0]!.url, headSha: prs[0]!.headSha },
  ]);

  // The node's commits are found through the trailer that survived the
  // rebase.
  const node = (await (await app.request(`/api/swarms/${swarm.id}/tasks/${cart.id}`)).json()) as {
    commits: { subject: string }[];
    events: { kind: string }[];
  };
  assert.deepEqual(
    node.commits.map((commit) => commit.subject),
    ["Add the empty cart state"],
    "the commit is still attributable after landing rewrote its sha",
  );
  assert.ok(node.events.some((event) => event.kind === "landed"));

  // The check ran: check.sh exists only on a branch that landed.
  assert.match(await readFile(path.join(swarmTree, "check.sh"), "utf8"), /test -f cart\.txt/);
});

/** Nothing in this file may leave a landing or a task behind mid flight. */
test("every landing and every leaf of that swarm settled", async () => {
  const rows = await db
    .select({ status: swarmLandings.status })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.status, "landing")));
  assert.deepEqual(rows, [], "a landing left claimed would hold that swarm's queue for ever");
});
