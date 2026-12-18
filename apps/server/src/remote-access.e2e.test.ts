import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import pg from "pg";
import PgBoss from "pg-boss";
import {
  agentProfiles,
  agentRuns,
  createDb,
  createPool,
  features,
  pipelines,
  projects,
  runMigrations,
  secrets,
  stages,
} from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { mintRunGrant } from "./mcp/grants.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { remoteAccessVerifier, rotateRemoteToken } from "./remote-access.js";
import { SecretBox } from "./secrets.js";
import { startServer } from "./server.js";

/**
 * A local mode server with remote access on: one app with the guard, one
 * without, over the same database and over real HTTP.
 */

const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "remote_access_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let guarded: ReturnType<typeof serve>;
let open: ReturnType<typeof serve>;
let guardedUrl: string;
let openUrl: string;
let upstream: Server;
let token: string;
let projectId: string;
let runId: string;
let dataDir: string;

async function listen(app: ReturnType<typeof createApp>): Promise<{ handle: ReturnType<typeof serve>; url: string }> {
  return new Promise((resolve) => {
    const handle = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
      resolve({ handle, url: `http://127.0.0.1:${info.port}` }),
    );
  });
}

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  dataDir = await mkdtemp(path.join(tmpdir(), "bento-remote-e2e-"));
  token = rotateRemoteToken(dataDir);
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_REMOTE_ACCESS: "true",
  } as NodeJS.ProcessEnv);
  const pool = createPool(testUrl);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: testUrl, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
  const userId = await ensureLocalUser(db);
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
    userId,
    version: "v9.9.9-test",
  };

  upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(201, { "content-type": "application/json", "x-upstream": "yes" });
    res.end(JSON.stringify({ ok: true, auth: req.headers["x-api-key"] ?? null }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  ({ handle: open, url: openUrl } = await listen(createApp(ctx)));
  ({ handle: guarded, url: guardedUrl } = await listen(createApp({ ...ctx, remoteAccess: remoteAccessVerifier(dataDir) })));
  ctx.env.BETTER_AUTH_URL = guardedUrl;

  const [project] = await db
    .insert(projects)
    .values({ ownerId: userId, organizationId: null, name: "remote", defaultBranch: "main" })
    .returning({ id: projects.id });
  projectId = project!.id;
  const [pipeline] = await db.insert(pipelines).values({ projectId, name: "p" }).returning({ id: pipelines.id });
  const [stage] = await db
    .insert(stages)
    .values({ pipelineId: pipeline!.id, slug: "s", name: "S", position: 0 })
    .returning({ id: stages.id });
  const [feature] = await db
    .insert(features)
    .values({ projectId, pipelineId: pipeline!.id, title: "f" })
    .returning({ id: features.id });
  const [profile] = await db
    .insert(agentProfiles)
    .values({ ownerId: userId, organizationId: null, name: "a", cli: "claude-code", model: "claude-sonnet-5" })
    .returning({ id: agentProfiles.id });
  const [run] = await db
    .insert(agentRuns)
    .values({ type: "pipeline", featureId: feature!.id, stageId: stage!.id, agentProfileId: profile!.id, status: "running", prompt: "p" })
    .returning({ id: agentRuns.id });
  runId = run!.id;
  for (const [name, value] of [
    ["ANTHROPIC_API_KEY", "sk-ant-real"],
    ["ANTHROPIC_BASE_URL", `${upstreamBase}/anthropic-root`],
  ] as const) {
    await db.insert(secrets).values({ ownerId: userId, organizationId: null, name, ciphertext: ctx.secretBox.encrypt(value), hint: "" });
  }
});

after(async () => {
  guarded?.close();
  open?.close();
  upstream?.close();
  await ctx?.boss.stop({ close: true, timeout: 1000 });
  await ctx?.pool.end();
});

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

/** Representative of every kind of route behind the guard. */
const GUARDED = [
  "/api/projects",
  "/api/profiles",
  "/api/settings",
  "/api/machine",
  "/api/clones/x",
  "/api/flags",
  "/api/catalog/models",
  "/api/swarms",
  "//api/projects",
];

test("with remote access on, API routes refuse a missing or wrong token", async () => {
  for (const route of GUARDED) {
    const missing = await fetch(`${guardedUrl}${route}`);
    assert.equal(missing.status, 401, `${route} without a token`);
    assert.deepEqual(await missing.json(), { error: "access token required", code: "REMOTE_TOKEN" });

    const wrong = await fetch(`${guardedUrl}${route}`, { headers: bearer(`${token.slice(0, -2)}xx`) });
    assert.equal(wrong.status, 401, `${route} with a wrong token`);
    assert.equal(((await wrong.json()) as { code: string }).code, "REMOTE_TOKEN");
  }
  const post = await fetch(`${guardedUrl}/api/projects`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(post.status, 401, "a write too");
  const basic = await fetch(`${guardedUrl}/api/projects`, { headers: { authorization: `Basic ${token}` } });
  assert.equal(basic.status, 401, "only a bearer counts");
});

test("with remote access on, the right token is accepted", async () => {
  const projectsRes = await fetch(`${guardedUrl}/api/projects`, { headers: bearer(token) });
  assert.equal(projectsRes.status, 200);
  assert.ok(((await projectsRes.json()) as { id: string }[]).some((p) => p.id === projectId));

  const machine = await fetch(`${guardedUrl}/api/machine`, { headers: bearer(token) });
  assert.equal(machine.status, 200);
  const info = (await machine.json()) as Record<string, unknown> & { agents: { cli: string; installed: boolean | null; signedIn: boolean }[] };
  assert.equal(info.version, "v9.9.9-test");
  assert.equal(info.mode, "local");
  assert.equal(info.remoteAccess, true);
  assert.equal(info.sandboxDriver, "local-process");
  assert.equal(typeof info.hostname, "string");
  assert.equal(info.platform, process.platform);
  assert.equal(typeof info.dataDirFreeBytes, "number");
  assert.deepEqual(info.migrations && Object.keys(info.migrations as object).sort(), ["applied", "known", "latest"]);
  assert.ok(info.agents.some((agent) => agent.cli === "claude-code"));
  assert.ok(info.agents.every((agent) => typeof agent.signedIn === "boolean"));
  assert.ok(!info.agents.some((agent) => agent.cli === "fake"));
});

test("with remote access on, the folder dialog is closed even through a loopback tunnel", async () => {
  const res = await fetch(`${guardedUrl}/api/settings/folder-picker`, { headers: bearer(token) });
  assert.deepEqual(await res.json(), { available: false });
});

test("with remote access on, a stream refuses without the token and streams with it", async () => {
  const refused = await fetch(`${guardedUrl}/api/board/${projectId}/events`);
  assert.equal(refused.status, 401);

  const controller = new AbortController();
  const res = await fetch(`${guardedUrl}/api/board/${projectId}/events`, { headers: bearer(token), signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  setTimeout(() => ctx.bus.emitBoardEvent({ type: "stage_updated", projectId, stageId: "s-1" }), 50);
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /event: board_event[\s\S]*stage_updated/);
  controller.abort();
});

test("run grant routes keep their own authentication", async () => {
  const grant = await mintRunGrant(ctx, {
    runId,
    organizationId: null,
    actingUserId: null,
    serverIds: [],
    modelCredentials: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
    ttlMs: 60_000,
  });
  const proxied = await fetch(`${guardedUrl}/api/model-proxy/anthropic/v1/messages`, {
    method: "POST",
    headers: { ...bearer(grant), "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(proxied.status, 201, "the grant, not the remote token, opened the proxy");
  assert.equal(proxied.headers.get("x-upstream"), "yes");
  assert.equal(((await proxied.json()) as { auth: string }).auth, "sk-ant-real");

  const stranger = await fetch(`${guardedUrl}/api/model-proxy/anthropic/v1/messages`, { method: "POST", headers: bearer(token), body: "{}" });
  assert.equal(stranger.status, 404, "the remote token is not a run grant");

  for (const route of ["/api/health", "/api/model-proxy", "/api/project-tools/list_threads", "/api/mcp-gateway/x"]) {
    const res = await fetch(`${guardedUrl}${route}`, { method: route.includes("tools") || route.includes("gateway") ? "POST" : "GET" });
    const body = await res.text();
    assert.ok(!body.includes("REMOTE_TOKEN"), `${route} answers by its own rules (${res.status})`);
  }
  const health = (await (await fetch(`${guardedUrl}/api/health`)).json()) as Record<string, unknown>;
  const healthOpen = (await (await fetch(`${openUrl}/api/health`)).json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(health).sort(), Object.keys(healthOpen).sort(), "health says what it always said");
});

test("with remote access off, nothing changes", async () => {
  for (const route of ["/api/projects", "/api/profiles", "/api/machine"]) {
    const res = await fetch(`${openUrl}${route}`);
    assert.equal(res.status, 200, route);
  }
  const ignored = await fetch(`${openUrl}/api/projects`, { headers: bearer("bnt_whatever") });
  assert.equal(ignored.status, 200, "a stray bearer is ignored as before");
  const machine = (await (await fetch(`${openUrl}/api/machine`)).json()) as { remoteAccess: boolean };
  assert.equal(machine.remoteAccess, true, "the setting is the environment's; this app simply has no guard");
});

test("a rotated token takes effect without a restart", async () => {
  const next = rotateRemoteToken(dataDir);
  assert.equal((await fetch(`${guardedUrl}/api/projects`, { headers: bearer(token) })).status, 401);
  assert.equal((await fetch(`${guardedUrl}/api/projects`, { headers: bearer(next) })).status, 200);
  token = next;
});

test("a server with remote access on and no token refuses to boot", async () => {
  const empty = await mkdtemp(path.join(tmpdir(), "bento-remote-none-"));
  await assert.rejects(
    startServer({
      env: { BENTO_MODE: "local", DATABASE_URL: testUrl, BENTO_DATA_DIR: empty, BENTO_REMOTE_ACCESS: "true", PORT: "0" },
      quiet: true,
    }),
    /holds no token\. Create one with: bento remote token/,
  );
  await assert.rejects(
    startServer({ env: { BENTO_MODE: "local", DATABASE_URL: testUrl, BENTO_DATA_DIR: empty, BENTO_HOST: "0.0.0.0", PORT: "0" }, quiet: true }),
    /no sign in/,
  );
});
