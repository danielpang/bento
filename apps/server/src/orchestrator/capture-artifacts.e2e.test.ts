import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { asc, eq } from "drizzle-orm";
import {
  agentRuns,
  createDb,
  createPool,
  runArtifacts,
  runMigrations,
  swarmTasks,
  swarms,
  type Db,
} from "@bento/db";
import type { ExecChunk, SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { captureRunArtifacts } from "./capture-artifacts.js";

/** Swarm artifact capture on a real database: the dedupe is a query. */
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "capture_artifacts_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const PROJECT = "11111111-1111-1111-1111-111111111111";
const PROFILE = "22222222-2222-2222-2222-222222222222";
const HANDLE: SandboxHandle = { externalId: "sbx-1", provider: "docker", workdir: "/workspace" };
const FILE = "report.md";

let pool: ReturnType<typeof createPool>;
let db: Db;
let ctx: AppContext;

/** A sandbox holding one file under the artifacts directory. */
function driverWith(content: string, file = FILE) {
  const abs = `${HANDLE.workdir}/artifacts/${file}`;
  const chunks = (stdout: string, exitCode: number): AsyncIterable<ExecChunk> => ({
    async *[Symbol.asyncIterator]() {
      if (stdout) yield { kind: "stdout", data: stdout } as ExecChunk;
      yield { kind: "exit", exitCode } as ExecChunk;
    },
  });
  return {
    provider: "docker" as const,
    workspace: "host" as const,
    exec(_handle: SandboxHandle, argv: string[]) {
      const script = argv[argv.length - 1] ?? "";
      if (script.includes("find ")) return chunks(`${abs}\n`, 0);
      if (script.includes(abs)) {
        const bytes = Buffer.from(content, "utf8");
        return chunks(`${bytes.byteLength}\n${bytes.toString("base64")}\n`, 0);
      }
      // The stage write-up (which a swarm never has) and the cleanup.
      if (script.includes("[ -f ")) return chunks("", 3);
      return chunks("", 0);
    },
  } as SandboxDriver;
}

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
  ctx = { db, pool } as unknown as AppContext;
});

after(async () => {
  await pool?.end();
});

beforeEach(async () => {
  await pool.query("delete from swarms");
});

async function captureFor(
  swarmId: string,
  taskId: string | null,
  runId: string,
  content: string,
  kept?: { text: string; artifacts: { id: string; path: string; kind: string; mime: string }[] }[],
  file = FILE,
): Promise<void> {
  await captureRunArtifacts(ctx, {
    driver: driverWith(content, file),
    runId,
    owner: { swarmId, swarmTaskId: taskId },
    organizationId: null,
    stageSlug: "leaf",
    stageName: "Leaf",
    handle: HANDLE,
    repositories: [{ name: "api", mountPath: "/workspace/api" }],
    say: async () => {},
    ...(kept ? { sayKept: async (text, artifacts) => void kept.push({ text, artifacts }) } : {}),
  });
}

async function swarmWithTwoLeaves() {
  const [swarm] = await db
    .insert(swarms)
    .values({ workerIsolation: "worktree", projectId: PROJECT, slug: `s-${Math.random().toString(36).slice(2, 8)}`, title: "S", status: "running" })
    .returning();
  const [first] = await db.insert(swarmTasks).values({ swarmId: swarm!.id, title: "first" }).returning();
  const [second] = await db.insert(swarmTasks).values({ swarmId: swarm!.id, title: "second" }).returning();
  const run = async (taskId: string) =>
    (
      await db
        .insert(agentRuns)
        .values({
          type: "swarm",
          swarmId: swarm!.id,
          swarmTaskId: taskId,
          role: "worker",
          agentProfileId: PROFILE,
          prompt: "",
          status: "succeeded",
        })
        .returning()
    )[0]!;
  return { swarm: swarm!, first: first!, second: second!, run };
}

test("two leaves that produce the same file each keep their own copy", async () => {
  const { swarm, first, second, run } = await swarmWithTwoLeaves();
  const firstRun = await run(first.id);
  const secondRun = await run(second.id);

  await captureFor(swarm.id, first.id, firstRun.id, "# the same write up\n");
  await captureFor(swarm.id, second.id, secondRun.id, "# the same write up\n");

  const rows = await db
    .select()
    .from(runArtifacts)
    .where(eq(runArtifacts.swarmId, swarm.id))
    .orderBy(asc(runArtifacts.createdAt));
  assert.equal(rows.length, 2, "a sibling leaf's identical file is its own artifact, not a repeat");
  assert.deepEqual(
    rows.map((row) => row.swarmTaskId).sort(),
    [first.id, second.id].sort(),
    "and each is recorded under the task that produced it",
  );
  assert.deepEqual(
    rows.map((row) => row.type),
    ["swarm", "swarm"],
    "each says which board it belongs to, rather than leaving it to be read off the ids",
  );
});

test("the same leaf writing the same file twice records it once", async () => {
  const { swarm, first, run } = await swarmWithTwoLeaves();
  const firstRun = await run(first.id);
  const resumed = await run(first.id);

  await captureFor(swarm.id, first.id, firstRun.id, "# unchanged\n");
  await captureFor(swarm.id, first.id, resumed.id, "# unchanged\n");

  const rows = await db.select().from(runArtifacts).where(eq(runArtifacts.swarmTaskId, first.id));
  assert.equal(rows.length, 1, "a judge or a resume reading back the same file adds nothing");

  // Changed content is a new artifact, on the same leaf.
  const third = await run(first.id);
  await captureFor(swarm.id, first.id, third.id, "# changed\n");
  assert.equal((await db.select().from(runArtifacts).where(eq(runArtifacts.swarmTaskId, first.id))).length, 2);
});

test("the line announcing kept files names each saved row", async () => {
  const { swarm, first, run } = await swarmWithTwoLeaves();
  const firstRun = await run(first.id);
  const kept: { text: string; artifacts: { id: string; path: string; kind: string; mime: string }[] }[] = [];

  await captureFor(swarm.id, first.id, firstRun.id, "# write up\n", kept);

  const rows = await db.select().from(runArtifacts).where(eq(runArtifacts.swarmId, swarm.id));
  assert.equal(kept.length, 1);
  assert.deepEqual(
    kept[0]!.artifacts,
    rows.map((row) => ({ id: row.id, path: row.path, kind: row.kind, mime: row.mime })),
  );
});

/** A driver that runs each script in a real shell, against a real git checkout. */
function shellDriver(): SandboxDriver {
  return {
    provider: "docker" as const,
    workspace: "host" as const,
    exec(_handle: SandboxHandle, argv: string[]) {
      return {
        async *[Symbol.asyncIterator]() {
          const out = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
          if (out.stdout) yield { kind: "stdout", data: out.stdout } as ExecChunk;
          yield { kind: "exit", exitCode: out.status ?? 1 } as ExecChunk;
        },
      };
    },
  } as SandboxDriver;
}

test("an image the agent left untracked in a checkout is kept once, and left in place", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "capture-"));
  const repo = join(workdir, "api");
  mkdirSync(join(repo, "docs"), { recursive: true });
  spawnSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".gitignore"), "ignored.png\n");
  writeFileSync(join(repo, "docs", "header.PNG"), "png bytes");
  writeFileSync(join(repo, "ignored.png"), "never kept");
  writeFileSync(join(repo, "notes.txt"), "not media");
  const { swarm, first, run } = await swarmWithTwoLeaves();
  const firstRun = await run(first.id);
  const capture = () =>
    captureRunArtifacts(ctx, {
      driver: shellDriver(),
      runId: firstRun.id,
      owner: { swarmId: swarm.id, swarmTaskId: first.id },
      organizationId: null,
      stageSlug: "leaf",
      stageName: "Leaf",
      handle: { ...HANDLE, workdir },
      repositories: [{ name: "api", mountPath: repo }],
      say: async () => {},
    });
  const store = new Map<string, Buffer>();
  ctx = { ...ctx, artifacts: { put: async (key: string, data: Buffer) => void store.set(key, data) } } as unknown as AppContext;

  await capture();
  await capture();

  const rows = await db.select().from(runArtifacts).where(eq(runArtifacts.swarmId, swarm.id));
  assert.deepEqual(rows.map((row) => [row.path, row.kind]), [["docs/header.PNG", "image"]]);
  assert.ok(existsSync(join(repo, "docs", "header.PNG")), "the agent's file stays in its checkout");
});

test("a theme an agent wrote is kept as text under its own kind", async () => {
  const { swarm, first, run } = await swarmWithTwoLeaves();
  const theRun = await run(first.id);
  const theme = JSON.stringify({ name: "Harbor", scene: { kind: "shader", source: "fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_bg(); }" } });

  await captureFor(swarm.id, first.id, theRun.id, theme, undefined, "harbor.bentotheme.json");

  const rows = await db.select().from(runArtifacts).where(eq(runArtifacts.swarmTaskId, first.id));
  assert.deepEqual(
    rows.map((row) => [row.path, row.kind, row.mime, row.content, row.storageKey]),
    [["artifacts/harbor.bentotheme.json", "theme", "application/json", theme, null]],
  );
});
