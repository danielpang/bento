import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import PgBoss from "pg-boss";
import { createDb, createPool, runMigrations } from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { CloneJobs, type CloneJob } from "./clone-repository.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { SecretBox } from "./secrets.js";

/**
 * Cloning a remote into the server's data folder, then making a project of
 * it, over a real git clone. The test's https address is pointed at a local
 * bare repository through git's own `insteadOf`, the seam CloneJobs takes,
 * so the address still passes the production validation.
 */

const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "clones_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);
const REMOTE = "https://git.example.test/acme/widget.git";
const MISSING = "https://git.example.test/acme/missing.git";

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let dataDir: string;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  const scratch = await mkdtemp(path.join(tmpdir(), "bento-clones-e2e-"));
  dataDir = path.join(scratch, "data");
  const work = path.join(scratch, "work");
  const bare = path.join(scratch, "widget.git");
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  await writeFile(path.join(work, "README.md"), "widget\n");
  git(work, "add", ".");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");
  execFileSync("git", ["clone", "-q", "--bare", work, bare]);

  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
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
    clones: new CloneJobs(dataDir, {
      gitConfig: [
        `url.file://${bare}.insteadOf=${REMOTE}`,
        `url.file://${path.join(scratch, "nothing-here.git")}.insteadOf=${MISSING}`,
        "protocol.file.allow=always",
      ],
    }),
  };
  app = createApp(ctx);
});

after(async () => {
  await ctx?.boss.stop({ close: true, timeout: 1000 });
  await ctx?.pool.end();
});

const post = (route: string, body: unknown) =>
  app.request(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function settled(id: string): Promise<CloneJob> {
  for (let i = 0; i < 200; i++) {
    const job = (await (await app.request(`/api/clones/${id}`)).json()) as CloneJob;
    if (job.status !== "cloning") return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the clone never finished");
}

test("a remote is cloned into the data folder and becomes a project matched by its key", async () => {
  const started = await post("/api/clones", { url: REMOTE });
  assert.equal(started.status, 202);
  const job = await settled(((await started.json()) as CloneJob).id);
  assert.equal(job.status, "done", job.error ?? "");
  assert.equal(job.path, path.join(dataDir, "repos", "widget"));
  assert.equal(git(job.path!, "log", "--format=%s").trim(), "first");

  const created = await post("/api/projects", { name: "Widget", repositories: [{ localPath: job.path, name: "widget" }] });
  assert.equal(created.status, 201, await created.clone().text());
  const project = (await created.json()) as { id: string; defaultBranch: string };
  assert.equal(project.defaultBranch, "main");

  const identities = (await (await app.request("/api/projects/identities")).json()) as {
    projectId: string;
    repositories: { name: string; key: string | null; remote: string | null }[];
  }[];
  const mine = identities.find((p) => p.projectId === project.id);
  assert.deepEqual(mine?.repositories.map((r) => [r.name, r.key, r.remote]), [["widget", "git.example.test/acme/widget", REMOTE]]);

  const again = (await (await post("/api/clones", { url: REMOTE })).json()) as CloneJob;
  assert.equal(again.status, "done", "a second clone of the same remote reuses the first");
  assert.equal(again.reused, true);
  assert.equal(again.path, job.path);
});

test("a clone that fails says so in git's words and leaves nothing behind", async () => {
  const before = await readdir(path.join(dataDir, "repos"));
  const started = (await (await post("/api/clones", { url: MISSING })).json()) as CloneJob;
  const job = await settled(started.id);
  assert.equal(job.status, "failed");
  assert.match(job.error ?? "", /does not appear to be a git repository|not found|Could not read/i, job.error ?? "");
  assert.equal(job.path, null);
  assert.deepEqual(await readdir(path.join(dataDir, "repos")), before, "no partial clone is left");
});

test("a hostile address is refused before git runs", async () => {
  for (const url of ["file:///etc", "ext::sh -c touch% /tmp/pwned", "--upload-pack=touch /tmp/x", "/tmp/repo"]) {
    const res = await post("/api/clones", { url });
    assert.equal(res.status, 400, url);
  }
  assert.equal((await app.request("/api/clones/nope")).status, 404);
});
