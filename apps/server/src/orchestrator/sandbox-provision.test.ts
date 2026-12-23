import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { createDb, createPool, features, pipelines, projects, repositories, runMigrations, sandboxes } from "@bento/db";
import { ProvisionFailure, WorktreeManager, type ProvisionSpec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import pg from "pg";
import { ensureLocalUser, type AppContext } from "../context.js";
import { loadEnv } from "../env.js";
import { SecretBox } from "../secrets.js";
import { recordingAnalytics } from "../test-analytics.js";
import { singleDriver } from "./sandbox-driver.js";
import { SANDBOX_PROVISIONED_EVENT, SANDBOX_PROVISION_FAILED_EVENT } from "./sandbox-metrics.js";
import {
  SANDBOX_UNAVAILABLE_MESSAGE,
  SandboxProvisionError,
  provisionFailureContext,
  provisionWorkspace,
} from "./sandbox-provision.js";

/** The "auto" order in provisionWorkspace, with stub drivers for Fly and Modal. */

const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "sandbox_provision_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let analytics: ReturnType<typeof recordingAnalytics>;
let projectId: string;
let pipelineId: string;

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "bento-provision-")));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
  } as NodeJS.ProcessEnv);
  const pool = createPool(testUrl);
  const db = createDb(pool);
  const userId = await ensureLocalUser(db);
  analytics = recordingAnalytics();
  ctx = {
    env,
    db,
    pool,
    drivers: singleDriver({ provider: "local-process", workspace: "host" } as unknown as SandboxDriver),
    worktrees: new WorktreeManager(dataDir),
    secretBox: new SecretBox("test-encryption-key-at-least-32-chars"),
    analytics: analytics.analytics,
    running: new Map(),
    liveInputs: new Map(),
    draining: false,
    userId,
  } as unknown as AppContext;

  const [project] = await db.insert(projects).values({ ownerId: userId, name: "Auto" }).returning();
  projectId = project!.id;
  const [pipeline] = await db
    .insert(pipelines)
    .values({ projectId, name: "Default", isDefault: true })
    .returning();
  pipelineId = pipeline!.id;
});

after(async () => {
  await ctx.pool.end();
});

async function seedFeature(title: string): Promise<string> {
  const id = randomUUID();
  await ctx.db.insert(features).values({ id, projectId, pipelineId, title });
  return id;
}

function stubDriver(
  provider: "sprite" | "modal",
  asked: string[],
  opts: { fail?: Error; restricted?: boolean; destroyed?: string[] } = {},
): SandboxDriver {
  return {
    provider,
    workspace: "clone",
    sandboxSize: provider === "sprite" ? "sprite-standard" : "modal-small",
    ...(opts.restricted ? { supportsRestrictedNetwork: true } : {}),
    async provision(spec: ProvisionSpec): Promise<SandboxHandle> {
      asked.push(provider);
      if (opts.fail) throw opts.fail;
      return { externalId: `${provider}-${spec.workspaceKey}`, provider, workdir: "/workspace", createdSandbox: true };
    },
    exec: async function* () {
      yield { kind: "exit" as const, exitCode: 0 };
    },
    async destroy(handle: SandboxHandle) {
      opts.destroyed?.push(handle.externalId);
    },
  } as unknown as SandboxDriver;
}

function provisionEvents() {
  return analytics.events.filter((e) => e.event === SANDBOX_PROVISIONED_EVENT);
}

function runFor(featureId: string) {
  return { id: `run-${featureId}`, role: "stage", type: "pipeline" as const };
}

async function provisionOn(
  featureId: string,
  driver: SandboxDriver,
  fallbackDrivers: SandboxDriver[],
  said: string[],
  restrictNetwork = false,
) {
  return provisionWorkspace(ctx, {
    driver,
    fallbackDrivers,
    selection: fallbackDrivers.length > 0 || driver.provider !== "sprite" ? "auto" : "project",
    startedBy: ctx.userId,
    projectId,
    organizationId: null,
    workspaceKey: featureId,
    branch: `bento/${featureId}`,
    repoRows: [],
    authMounts: [],
    restrictNetwork,
    owner: { featureId },
    run: runFor(featureId),
    say: async (text) => {
      said.push(text);
    },
  });
}

test("a project that named its provider fails plainly instead of moving", async () => {
  const featureId = await seedFeature("Pinned to Fly");
  const asked: string[] = [];
  const said: string[] = [];
  const sprite = stubDriver("sprite", asked, { fail: new Error("sprites API returned 503") });
  const before = provisionEvents().length;

  // One provider asked and failed still gets the generic sentence.
  await assert.rejects(provisionOn(featureId, sprite, [], said), (err: unknown) => {
    assert.ok(err instanceof SandboxProvisionError);
    assert.equal(err.message, SANDBOX_UNAVAILABLE_MESSAGE);
    assert.equal(err.blame, "provider");
    assert.match((err.cause as Error).message, /sprites API returned 503/);
    return true;
  });

  assert.deepEqual(asked, ["sprite"]);
  assert.deepEqual(said, []);
  assert.equal(provisionEvents().length, before);
  const rows = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, featureId));
  assert.equal(rows.length, 0);
});

test("a failure the driver blames on the project ends the run and keeps the sprite, instead of trying Modal", async () => {
  const featureId = await seedFeature("Bad clone, project's fault");
  const asked: string[] = [];
  const said: string[] = [];
  const destroyed: string[] = [];
  const refused = new ProvisionFailure(
    "sprite",
    "checkout",
    "project",
    Object.assign(new Error("provisioning script failed with exit code 128"), { stderr: "fatal: repository not found" }),
  );
  const sprite = stubDriver("sprite", asked, { fail: refused, destroyed });
  const modal = stubDriver("modal", asked, { restricted: true });

  // The project's failure is shown in git's words. Only the provider's is
  // made generic.
  await assert.rejects(provisionOn(featureId, sprite, [modal], said), (err: unknown) => {
    assert.ok(err instanceof SandboxProvisionError);
    assert.equal(err.blame, "project");
    assert.equal(err.cause, refused);
    assert.match(err.message, /exit code 128/);
    assert.deepEqual(err.describeFailures(), ["sprite checkout (project): provisioning script failed with exit code 128"]);
    assert.equal(
      provisionFailureContext(err).failure,
      "sprite checkout (project): provisioning script failed with exit code 128",
    );
    assert.equal(provisionFailureContext(err).stderr, "fatal: repository not found");
    return true;
  });
  assert.deepEqual(asked, ["sprite"], "Modal would refuse the same clone, so it is not asked");
  assert.deepEqual(destroyed, [], "the sprite stays for the retry to reuse by name");
  assert.deepEqual(said, []);
});

test("a clone URL the server cannot reach fails the run before any provider is asked", async () => {
  const featureId = await seedFeature("Unreachable remote");
  const asked: string[] = [];
  const said: string[] = [];
  const [row] = await ctx.db
    .insert(repositories)
    .values({ projectId, name: "ghost", localPath: "/nowhere/ghost", repoUrl: "file:///nonexistent/ghost.git", defaultBranch: "main", position: 0 })
    .returning();
  const sprite = stubDriver("sprite", asked);
  const modal = stubDriver("modal", asked, { restricted: true });

  await assert.rejects(
    provisionWorkspace(ctx, {
      driver: sprite,
      fallbackDrivers: [modal],
      selection: "auto",
      projectId,
      organizationId: null,
      workspaceKey: featureId,
      branch: `bento/${featureId}`,
      repoRows: [row!],
      authMounts: [],
      restrictNetwork: false,
      owner: { featureId },
      run: null,
      say: async (text) => {
        said.push(text);
      },
    }),
    /Repository ghost cannot be reached at file:\/\/\/nonexistent\/ghost\.git/,
  );
  assert.deepEqual(asked, [], "no machine is made for a repository nobody can reach");
  assert.deepEqual(said, []);
  const finals = analytics.events.filter(
    (e) => e.event === SANDBOX_PROVISION_FAILED_EVENT && e.properties?.feature_id === featureId,
  );
  assert.equal(finals.length, 1, "it still counts as a provision that got no machine");
  assert.equal(finals[0]?.properties?.kind, "final");
  assert.equal(finals[0]?.properties?.phase, "preflight");
  assert.equal(finals[0]?.properties?.blame, "project");
  assert.equal(finals[0]?.properties?.attempts, 0);
  assert.equal(finals[0]?.properties?.provider, "sprite", "named by the provider it would have asked first");
});

test("a clone URL the server can reach passes the check and the drivers are asked", async () => {
  const featureId = await seedFeature("Reachable remote");
  const asked: string[] = [];
  const [row] = await ctx.db
    .insert(repositories)
    .values({ projectId, name: "self", localPath: "/home/user/bento", repoUrl: `file://${process.cwd().replace(/\/apps\/server$/, "")}`, defaultBranch: "main", position: 1 })
    .returning();
  const sprite = stubDriver("sprite", asked);

  const result = await provisionWorkspace(ctx, {
    driver: sprite,
    fallbackDrivers: [],
    selection: "auto",
    projectId,
    organizationId: null,
    workspaceKey: featureId,
    branch: `bento/${featureId}`,
    repoRows: [row!],
    authMounts: [],
    restrictNetwork: false,
    owner: { featureId },
    run: null,
    say: async () => {},
  });
  assert.equal(result.driver.provider, sprite.provider);
  assert.deepEqual(asked, ["sprite"]);
});

test("a sprite that failed is kept when it was the last driver, for the retry to reuse by name", async () => {
  const featureId = await seedFeature("Sprite failed, nothing next");
  const asked: string[] = [];
  const said: string[] = [];
  const destroyed: string[] = [];
  const failure = new Error("clone failed");
  const sprite = stubDriver("sprite", asked, { fail: failure, destroyed });

  await assert.rejects(provisionOn(featureId, sprite, [], said), (err: unknown) => {
    assert.ok(err instanceof SandboxProvisionError);
    assert.equal(err.cause, failure);
    return true;
  });
  assert.deepEqual(asked, ["sprite"]);
  assert.deepEqual(destroyed, []);
});

test("a destroy that fails does not stop the fallback", async () => {
  const featureId = await seedFeature("Sprite failed, destroy failed");
  const asked: string[] = [];
  const said: string[] = [];
  const sprite = {
    ...stubDriver("sprite", asked, { fail: new Error("sprite failed") }),
    async destroy() {
      throw new Error("control plane is down");
    },
  } as SandboxDriver;
  const modal = stubDriver("modal", asked, { restricted: true });

  const result = await provisionOn(featureId, sprite, [modal], said);
  assert.equal(result.driver.provider, modal.provider);
  assert.deepEqual(asked, ["sprite", "modal"]);
});

test("a transcript that cannot be written does not stop the fallback", async () => {
  const featureId = await seedFeature("Transcript down");
  const asked: string[] = [];
  const sprite = stubDriver("sprite", asked, { fail: new Error("sprite failed") });
  const modal = stubDriver("modal", asked, { restricted: true });

  const result = await provisionWorkspace(ctx, {
    driver: sprite,
    fallbackDrivers: [modal],
    selection: "auto",
    projectId,
    organizationId: null,
    workspaceKey: featureId,
    branch: `bento/${featureId}`,
    repoRows: [],
    authMounts: [],
    restrictNetwork: false,
    owner: { featureId },
    run: null,
    say: async () => {
      throw new Error("messages insert failed");
    },
  });

  assert.equal(result.driver.provider, modal.provider);
  assert.deepEqual(asked, ["sprite", "modal"]);
});

test("a fallback of another workspace shape is not tried", async () => {
  const featureId = await seedFeature("Shape mismatch");
  const asked: string[] = [];
  const said: string[] = [];
  const sprite = stubDriver("sprite", asked, { fail: new Error("sprite failed") });
  const host = { ...stubDriver("modal", asked), workspace: "host" } as SandboxDriver;

  await assert.rejects(provisionOn(featureId, sprite, [host], said), (err: unknown) => {
    assert.ok(err instanceof SandboxProvisionError);
    assert.match((err.cause as Error).message, /sprite failed/);
    return true;
  });
  assert.deepEqual(asked, ["sprite"]);
});

function failedEvents() {
  return analytics.events.filter((e) => e.event === SANDBOX_PROVISION_FAILED_EVENT);
}

function propertyText(event: { properties?: Record<string, unknown> | undefined }): string {
  return JSON.stringify(event.properties ?? {});
}

test("a project failure is one attempt and a final, both blamed on the project", async () => {
  const featureId = await seedFeature("Failed event, project's fault");
  const asked: string[] = [];
  const said: string[] = [];
  const refused = new ProvisionFailure("sprite", "checkout", "project", new Error("exit code 128"));
  const sprite = stubDriver("sprite", asked, { fail: refused });
  const modal = stubDriver("modal", asked, { restricted: true });
  const before = failedEvents().length;

  await assert.rejects(provisionOn(featureId, sprite, [modal], said), SandboxProvisionError);

  const events = failedEvents().slice(before);
  assert.deepEqual(events.map((e) => e.properties?.kind), ["attempt", "final"]);
  for (const event of events) {
    assert.equal(event.properties?.provider, "sprite");
    assert.equal(event.properties?.phase, "checkout");
    assert.equal(event.properties?.blame, "project");
  }
  assert.equal(events[0]?.properties?.fell_back, false);
});

test("a swarm run's provision names its run, role and board in the events", async () => {
  const featureId = await seedFeature("Swarm-shaped run");
  const asked: string[] = [];
  const swarmRun = { id: randomUUID(), role: "worker", type: "swarm" as const };
  const sprite = stubDriver("sprite", asked, { fail: new Error("sprite failed") });
  const modal = stubDriver("modal", asked, { restricted: true });
  const provisionedBefore = provisionEvents().length;
  const failedBefore = failedEvents().length;

  await provisionWorkspace(ctx, {
    driver: sprite,
    fallbackDrivers: [modal],
    selection: "auto",
    projectId,
    organizationId: null,
    workspaceKey: featureId,
    branch: `bento/${featureId}`,
    repoRows: [],
    authMounts: [],
    restrictNetwork: false,
    owner: { featureId },
    run: swarmRun,
    say: async () => {},
  });

  const provisioned = provisionEvents().slice(provisionedBefore);
  assert.equal(provisioned[0]?.properties?.run_id, swarmRun.id);
  assert.equal(provisioned[0]?.properties?.role, "worker");
  assert.equal(provisioned[0]?.properties?.run_type, "swarm");
  assert.equal(provisioned[0]?.properties?.provider, "modal");
  const failed = failedEvents().slice(failedBefore);
  assert.equal(failed[0]?.properties?.run_id, swarmRun.id);
  assert.equal(failed[0]?.properties?.run_type, "swarm");
});

test("a provision no run asked for leaves the run properties out", async () => {
  const featureId = await seedFeature("No run");
  const asked: string[] = [];
  const sprite = stubDriver("sprite", asked);
  const before = provisionEvents().length;

  await provisionWorkspace(ctx, {
    driver: sprite,
    fallbackDrivers: [],
    selection: "project",
    projectId,
    organizationId: null,
    workspaceKey: featureId,
    branch: `bento/${featureId}`,
    repoRows: [],
    authMounts: [],
    restrictNetwork: false,
    owner: { featureId },
    run: null,
    say: async () => {},
  });

  const [event] = provisionEvents().slice(before);
  assert.ok(event);
  assert.equal("run_id" in (event.properties ?? {}), false);
  assert.equal("role" in (event.properties ?? {}), false);
  assert.equal("run_type" in (event.properties ?? {}), false);
});

test("a provision refused for two repositories on one checkout is a preflight final, blamed on the project", async () => {
  const featureId = await seedFeature("Two repos, one checkout");
  const asked: string[] = [];
  const rows = await ctx.db
    .insert(repositories)
    .values([
      { projectId, name: "twin-a", localPath: "/same/checkout", defaultBranch: "main", position: 10 },
      { projectId, name: "twin-b", localPath: "/same/checkout", defaultBranch: "main", position: 11 },
    ])
    .returning();
  await assert.rejects(
    provisionWorkspace(ctx, {
      driver: stubDriver("sprite", asked),
      selection: "auto",
      projectId,
      organizationId: null,
      workspaceKey: featureId,
      branch: `bento/${featureId}`,
      repoRows: rows,
      authMounts: [],
      restrictNetwork: false,
      owner: { featureId },
      run: runFor(featureId),
      say: async () => {},
    }),
    /use the same checkout/,
  );
  assert.deepEqual(asked, []);
  const finals = failedEvents().filter((e) => e.properties?.feature_id === featureId);
  assert.equal(finals.length, 1);
  assert.equal(finals[0]?.properties?.kind, "final");
  assert.equal(finals[0]?.properties?.phase, "preflight");
  assert.equal(finals[0]?.properties?.blame, "project");
  assert.equal(finals[0]?.properties?.run_id, runFor(featureId).id, "named by its run");
});

for (const phase of ["handle", "completion"] as const) {
  for (const createdSandbox of [true, false]) {
    test(`a journal ${phase} failure ${createdSandbox ? "cleans up a new machine" : "preserves a reused machine"}`, async () => {
      const featureId = await seedFeature(`Journal ${phase}`);
      const destroyed: SandboxHandle[] = [];
      const driver = stubDriver("modal", []);
      const originalProvision = driver.provision.bind(driver);
      driver.provision = async (spec) => ({ ...await originalProvision(spec), createdSandbox, imageRef: "image-to-clean" });
      driver.destroy = async (handle) => { destroyed.push(handle); };
      // A real PostgreSQL write failure after the provider returned. The stub
      // does not call onAcquired, isolating the outer journal writes.
      await ctx.db.execute(sql.raw(`CREATE FUNCTION fail_provision_journal() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${phase === "handle" ? "NEW.handle IS NOT NULL" : "NEW.state = 'succeeded'"} THEN
            RAISE EXCEPTION 'injected journal write failure';
          END IF;
          RETURN NEW;
        END $$`));
      await ctx.db.execute(sql`CREATE TRIGGER fail_provision_journal BEFORE UPDATE ON sandbox_operations
        FOR EACH ROW EXECUTE FUNCTION fail_provision_journal()`);
      try {
        await assert.rejects(provisionOn(featureId, driver, [], []), SandboxProvisionError);
        assert.equal(destroyed.length, createdSandbox ? 1 : 0);
        if (createdSandbox) {
          assert.equal(destroyed[0]!.externalId, `modal-${featureId}`);
          assert.equal(destroyed[0]!.imageRef, "image-to-clean");
        }
        const rows = await ctx.db.select().from(sandboxes).where(eq(sandboxes.featureId, featureId));
        assert.equal(rows.length, 0);
      } finally {
        await ctx.db.execute(sql`DROP TRIGGER fail_provision_journal ON sandbox_operations`);
        await ctx.db.execute(sql`DROP FUNCTION fail_provision_journal()`);
      }
    });
  }
}
