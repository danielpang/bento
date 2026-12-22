import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import pg from "pg";
import PgBoss from "pg-boss";
import { FREE_AGENT_CLI, FREE_AGENT_MODEL } from "@bento/core";
import { agentProfiles, createDb, createPool, runMigrations, secrets, SEED_CLI, SEED_MODEL } from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { loadEnv } from "./env.js";
import { EventBus } from "./events.js";
import { freeModelsApply } from "./free-models.js";
import { addBentoToolsToPath, bentoToolsBin, installOpencode, opencodeAsset } from "./opencode-install.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { SecretBox } from "./secrets.js";

const run = promisify(execFile);
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "free_models_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let repoDir: string;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  // A key in the test runner's environment would count as a provider.
  for (const name of Object.keys(process.env)) {
    if (/_API_KEY$|_AUTH_TOKEN$|_OAUTH_TOKEN$|^OLLAMA_BASE_URL$/.test(name)) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
  }
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  repoDir = await mkdtemp(path.join(tmpdir(), "bento-free-repo-"));
  await run("git", ["-C", repoDir, "init", "-q", "-b", "main"]);
  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-free-data-"));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_SHARE_AGENT_AUTH: "false",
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
  app = createApp(ctx);
});

after(async () => {
  Object.assign(process.env, savedEnv);
  await ctx.boss.stop({ close: true, timeout: 1000 });
  await ctx.pool.end();
});

async function freeModels(): Promise<{ active: boolean; cli: string; model: string }> {
  return (await app.request("/api/profiles/free-models")).json() as never;
}

async function profiles(): Promise<{ name: string; cli: string; model: string }[]> {
  return (await app.request("/api/profiles")).json() as never;
}

test("with no provider set up, new agents run on OpenCode Zen's free model", async () => {
  assert.deepEqual(await freeModels(), { active: true, cli: FREE_AGENT_CLI, model: FREE_AGENT_MODEL });
  const res = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Free", localPath: repoDir }),
  });
  assert.equal(res.status, 201);
  const seeded = await profiles();
  assert.ok(seeded.length > 0);
  for (const p of seeded) assert.deepEqual([p.cli, p.model], [FREE_AGENT_CLI, FREE_AGENT_MODEL], p.name);
});

test("skipping setup moves only untouched default agents, and is refused once a provider exists", async () => {
  await ctx.db.insert(agentProfiles).values([
    { ownerId: ctx.userId!, name: "Default", cli: SEED_CLI, model: SEED_MODEL },
    { ownerId: ctx.userId!, name: "Chosen", cli: "codex", model: "gpt-5-codex" },
  ]);
  const moved = await app.request("/api/profiles/free-models", { method: "POST" });
  assert.equal(moved.status, 200);
  assert.equal(((await moved.json()) as { moved: number }).moved, 1);
  const byName = Object.fromEntries((await profiles()).map((p) => [p.name, `${p.cli} ${p.model}`]));
  assert.equal(byName.Chosen, "codex gpt-5-codex");
  assert.equal(byName.Default, `${FREE_AGENT_CLI} ${FREE_AGENT_MODEL}`);

  await ctx.db.insert(secrets).values({ ownerId: ctx.userId!, name: "ANTHROPIC_API_KEY", ciphertext: ctx.secretBox.encrypt("sk-test") });
  assert.equal((await freeModels()).active, false);
  assert.equal((await app.request("/api/profiles/free-models", { method: "POST" })).status, 409);
  await ctx.db.delete(secrets).where(eq(secrets.name, "ANTHROPIC_API_KEY"));
});

test("a key in the environment Bento started with counts as a provider", async () => {
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  try {
    assert.equal((await freeModels()).active, false);
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("hosted Bento never falls back to the free tier", async () => {
  ctx.env.BENTO_MODE = "multi";
  try {
    assert.equal(await freeModelsApply(ctx, ctx.db, ctx.userId!, null), false);
  } finally {
    ctx.env.BENTO_MODE = "local";
  }
});

test("opencode installs from its release into Bento's tools folder, found on PATH", async () => {
  assert.equal(opencodeAsset("darwin", "arm64"), "opencode-darwin-arm64.zip");
  assert.equal(opencodeAsset("linux", "x64"), "opencode-linux-x64.tar.gz");
  assert.equal(opencodeAsset("win32", "x64"), null);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-tools-"));
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  addBentoToolsToPath(dataDir, env);
  addBentoToolsToPath(dataDir, env);
  assert.equal(env.PATH, `/usr/bin${path.delimiter}${bentoToolsBin(dataDir)}`);

  // An archive shaped like the release: the binary at its root.
  const stage = await mkdtemp(path.join(tmpdir(), "bento-release-"));
  await writeFile(path.join(stage, "opencode"), "#!/bin/sh\necho opencode\n");
  const zip = process.platform === "darwin";
  const archive = path.join(stage, zip ? "release.zip" : "release.tar.gz");
  if (zip) await run("zip", ["-q", "-j", archive, path.join(stage, "opencode")]);
  else await run("tar", ["-czf", archive, "-C", stage, "opencode"]);
  const bytes = await readFile(archive);
  let asked = "";
  const fetcher = (async (url: string) => {
    asked = url;
    return new Response(bytes);
  }) as unknown as typeof fetch;
  const installed = await installOpencode(dataDir, fetcher);
  assert.match(asked, /^https:\/\/github\.com\/anomalyco\/opencode\/releases\/download\/v2\.6\.6\/opencode-/);
  assert.equal(installed, path.join(bentoToolsBin(dataDir), "opencode"));
  await access(installed);
  const { stdout } = await run(installed);
  assert.equal(stdout.trim(), "opencode");
});
