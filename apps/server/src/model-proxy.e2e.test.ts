import { personalKey, personalMarker } from "./agent-accounts/store.js";
import { subscriptionRunToken } from "./agent-accounts/run.js";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { and, eq, isNull } from "drizzle-orm";
import pg from "pg";
import PgBoss from "pg-boss";
import { claudeCodeAdapter, piAdapter } from "@bento/agents";
import { MODEL_PROVIDERS, upstreamModelPath, type ModelProxyRoute } from "@bento/core";
import {
  agentAccounts,
  member,
  agentProfiles,
  agentRuns,
  createDb,
  createPool,
  features,
  mcpRunGrants,
  pipelines,
  projects,
  runMigrations,
  secrets,
  stages,
} from "@bento/db";
import { collectExec, LocalProcessDriver, WorktreeManager, type ExecChunk, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import {
  extendRunGrant,
  hashGrantToken,
  markModelProxyFailed,
  mintRunGrant,
  resolveGrant,
  revokeRunGrant,
  runGrantUses,
  runHadModelProxyFailure,
  setRunGrantServers,
} from "./mcp/grants.js";
import { attachPgBus, type PgBus } from "./pg-bus.js";
import { resolveAgentEnv } from "./orchestrator/agent-env.js";
import {
  MODEL_PROXY_UNREACHABLE_NOTE,
  namesThisMachine,
  proxyModelCredentials,
} from "./orchestrator/model-proxy-env.js";
import { executeRun } from "./orchestrator/run-executor.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { decodedByFetch, modelProxyCacheFor, resetRefusalReports, upstreamUrl } from "./routes/model-proxy.js";
import { SecretBox } from "./secrets.js";

/**
 * The model proxy against a real database, HTTP server and a loopback
 * stand-in provider. Runs in local mode, where safeFetch allows plain http
 * loopback. The bus is replicated through Postgres so grant announcements
 * (migration 0068) reach the cache.
 */

const exec = promisify(execFile);
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "model_proxy_test";
const testUrl = baseUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let ctx: AppContext;
let bento: ReturnType<typeof serve>;
let bentoUrl: string;
let upstream: Server;
let upstreamBase: string;
let userId: string;
let repoDir: string;
let pgBus: PgBus;
const reports: { error: unknown; properties: Record<string, unknown> | undefined }[] = [];

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
const seen: Seen[] = [];
/** Released by the streaming test once its client has the first chunk. */
let releaseSecondChunk: () => void = () => {};

/** Every run row hangs off a project in org-a, org-b, or no organization. */
const projectsByOrg: Record<string, { feature: string; stage: string; profile: string }> = {};

before(async () => {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);

  repoDir = await mkdtemp(path.join(tmpdir(), "bento-proxy-repo-"));
  await exec("git", ["-C", repoDir, "init", "-b", "main"]);
  await writeFile(path.join(repoDir, "README.md"), "fixture\n");
  await exec("git", ["-C", repoDir, "add", "-A"]);
  await exec("git", ["-C", repoDir, "-c", "user.email=t@bento.dev", "-c", "user.name=t", "commit", "-qm", "init"]);

  const dataDir = await mkdtemp(path.join(tmpdir(), "bento-proxy-"));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: testUrl,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_LIVE_IDLE_SEC: "0",
  } as NodeJS.ProcessEnv);
  const pool = createPool(testUrl);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: testUrl, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
  userId = await ensureLocalUser(db);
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
  };

  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
    if (req.url?.includes("mode=stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "x-upstream": "stream" });
      res.write("data: first\n\n");
      await new Promise<void>((resolve) => {
        releaseSecondChunk = resolve;
      });
      res.end("data: second\n\n");
      return;
    }
    if (req.url?.includes("mode=gzip")) {
      const zipped = gzipSync(JSON.stringify({ ok: true, zipped: "readable" }));
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(zipped.length) });
      res.end(zipped);
      return;
    }
    if (req.url?.includes("mode=limited")) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "7", "x-upstream": "limited" });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "slow down, upstream says" } }));
      return;
    }
    res.writeHead(201, { "content-type": "application/json", "x-upstream": "yes" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

  const app = createApp(ctx);
  bentoUrl = await new Promise<string>((resolve) => {
    bento = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(`http://127.0.0.1:${info.port}`));
  });
  // Where a sandbox reaches Bento: this server, on loopback.
  ctx.env.BETTER_AUTH_URL = bentoUrl;

  await pool.query(
    `insert into identity.organization (id,name,slug) values ('org-a','A','org-a'), ('org-b','B','org-b'), ('org-c','C','org-c')`,
  );
  for (const org of ["org-a", "org-b", "org-c", null]) {
    const [project] = await db
      .insert(projects)
      .values({ ownerId: userId, organizationId: org, name: `p-${org}`, defaultBranch: "main" })
      .returning({ id: projects.id });
    const [pipeline] = await db.insert(pipelines).values({ projectId: project!.id, name: "p" }).returning({ id: pipelines.id });
    const [stage] = await db
      .insert(stages)
      .values({ pipelineId: pipeline!.id, slug: "s", name: "S", position: 0 })
      .returning({ id: stages.id });
    const [feature] = await db
      .insert(features)
      .values({ projectId: project!.id, pipelineId: pipeline!.id, title: "f" })
      .returning({ id: features.id });
    const [profile] = await db
      .insert(agentProfiles)
      .values({ ownerId: userId, organizationId: org, name: "a", cli: "claude-code", model: "claude-sonnet-5" })
      .returning({ id: agentProfiles.id });
    projectsByOrg[org ?? "none"] = { feature: feature!.id, stage: stage!.id, profile: profile!.id };
  }

  await saveSecret("org-a", "ANTHROPIC_API_KEY", "sk-ant-real-a");
  await saveSecret("org-a", "ANTHROPIC_BASE_URL", `${upstreamBase}/anthropic-root`);
  await saveSecret("org-a", "OPENAI_API_KEY", "sk-openai-real-a");
  await saveSecret("org-a", "OPENAI_BASE_URL", `${upstreamBase}/openai-root/v1`);
  await saveSecret("org-a", "GEMINI_API_KEY", "AIza-real-a");
  await saveSecret("org-a", "GOOGLE_GEMINI_BASE_URL", `${upstreamBase}/gemini-root`);

  pgBus = await attachPgBus({ bus: ctx.bus, pool, connectionString: testUrl, loadRunEvent: async () => null });
  ctx.analytics = {
    capture() {},
    captureException(error, _userId, _organizationId, properties) {
      reports.push({ error, properties });
    },
    async shutdown() {},
  };
});

after(async () => {
  releaseSecondChunk();
  await pgBus?.stop();
  bento?.close();
  upstream?.close();
  await ctx.boss.stop({ close: true, timeout: 1000 });
  await ctx.pool.end();
});

async function saveSecret(org: string | null, name: string, value: string) {
  await ctx.db.insert(secrets).values({
    ownerId: userId,
    organizationId: org,
    name,
    ciphertext: ctx.secretBox.encrypt(value),
    hint: "",
  });
}

type Org = "org-a" | "org-b" | "org-c";

async function newRun(org: Org | "none" = "org-a", status = "running"): Promise<string> {
  const ids = projectsByOrg[org]!;
  const [row] = await ctx.db
    .insert(agentRuns)
    .values({
      type: "pipeline",
      featureId: ids.feature,
      stageId: ids.stage,
      agentProfileId: ids.profile,
      status: status as "running",
      prompt: "model proxy test",
    })
    .returning({ id: agentRuns.id });
  return row!.id;
}

async function grant(modelCredentials: string[], org: Org = "org-a", ttlMs = 60_000, serverIds: string[] = []) {
  const runId = await newRun(org);
  const token = await mintRunGrant(ctx, {
    runId,
    organizationId: org,
    actingUserId: null,
    serverIds,
    modelCredentials,
    ttlMs,
  });
  return { runId, token };
}

/** Points each provider's default upstream at the stand-in while `fn` runs. */
async function withVendorUpstreams<T>(fn: () => Promise<T>): Promise<T> {
  const routes = MODEL_PROVIDERS.flatMap((provider) => (provider.proxy ? [provider.proxy as { upstream: string } & ModelProxyRoute] : []));
  const saved = routes.map((route) => route.upstream);
  for (const route of routes) route.upstream = `${upstreamBase}/vendor/${route.segment}`;
  try {
    return await fn();
  } finally {
    routes.forEach((route, index) => {
      route.upstream = saved[index]!;
    });
  }
}

async function evicted(token: string): Promise<void> {
  const cache = modelProxyCacheFor(ctx);
  const deadline = Date.now() + 10_000;
  while (cache.get(hashGrantToken(token))) {
    if (Date.now() > deadline) assert.fail("the grant was never evicted from the proxy's cache");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function countReads(fn: () => Promise<void>): Promise<number> {
  const db = ctx.db as unknown as { select: (...args: unknown[]) => unknown };
  const original = db.select;
  let reads = 0;
  db.select = (...args: unknown[]) => {
    reads += 1;
    return original.apply(ctx.db, args);
  };
  try {
    await fn();
  } finally {
    db.select = original;
  }
  return reads;
}

/** A raw request: no headers added by fetch, and the answer is not decoded. */
function rawRequest(
  pathAndQuery: string,
  init: { method: string; headers: Record<string, string>; body?: string; waitForContinue?: boolean },
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${bentoUrl}/api/model-proxy/${pathAndQuery}`, { method: init.method, headers: init.headers });
    req.on("response", async (res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
    });
    req.on("error", reject);
    if (init.waitForContinue) {
      req.on("continue", () => req.end(init.body));
      req.flushHeaders();
    } else {
      req.end(init.body);
    }
  });
}

function proxied(pathAndQuery: string, init: RequestInit = {}) {
  return fetch(`${bentoUrl}/api/model-proxy/${pathAndQuery}`, init);
}

/** A WebSocket upgrade, which fetch will not send. Codex opens each turn with one. */
function upgradeRequest(pathAndQuery: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${bentoUrl}/api/model-proxy/${pathAndQuery}`, {
      headers: { ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    req.on("response", async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode ?? 0, body });
    });
    req.on("upgrade", () => reject(new Error("the proxy accepted a WebSocket upgrade")));
    req.on("error", reject);
    req.end();
  });
}

const ANTHROPIC = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"];

test("the organization's key reaches the provider and the run token does not", async () => {
  const { token } = await grant(ANTHROPIC);
  seen.length = 0;
  const body = JSON.stringify({ model: "claude-sonnet-5", messages: [{ role: "user", content: "hi" }] });
  const res = await proxied("anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": token,
      "anthropic-version": "2023-06-01",
      cookie: "session=from-the-sandbox",
      "x-forwarded-for": "10.0.0.7",
    },
    body,
  });
  assert.equal(res.status, 201, "the provider's status, as it gave it");
  assert.equal(res.headers.get("x-upstream"), "yes", "and its headers");
  assert.deepEqual(await res.json(), { ok: true }, "and its body");

  assert.equal(seen.length, 1);
  const call = seen[0]!;
  assert.equal(call.method, "POST");
  assert.equal(call.url, "/anthropic-root/v1/messages?beta=true", "the saved base URL, then the path and query asked for");
  assert.equal(call.headers["x-api-key"], "sk-ant-real-a", "the real key, where Anthropic reads it");
  assert.equal(call.headers["anthropic-version"], "2023-06-01");
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers["x-forwarded-for"], undefined);
  assert.ok(!JSON.stringify(call.headers).includes(token), "the token never leaves Bento");
  assert.equal(call.body.toString(), body, "the body as sent");
});

test("a bearer provider gets a bearer key, and Gemini's key is taken from the query and moved to its header", async () => {
  const openai = await grant(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
  seen.length = 0;
  const res = await proxied("openai/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${openai.token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 201);
  assert.equal(seen[0]!.url, "/openai-root/v1/responses");
  assert.equal(seen[0]!.headers.authorization, "Bearer sk-openai-real-a");

  const gemini = await grant(["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]);
  seen.length = 0;
  const answer = await proxied(`gemini/v1beta/models/m:streamGenerateContent?alt=sse&key=${gemini.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(answer.status, 201);
  assert.equal(seen[0]!.url, "/gemini-root/v1beta/models/m:streamGenerateContent?alt=sse", "the token's query parameter is gone");
  assert.equal(seen[0]!.headers["x-goog-api-key"], "AIza-real-a");
});

test("the provider's own errors pass through as they are", async () => {
  const { token } = await grant(ANTHROPIC);
  const res = await proxied("anthropic/v1/messages?mode=limited", { method: "POST", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  assert.deepEqual(await res.json(), { error: { type: "rate_limit_error", message: "slow down, upstream says" } });
});

test("every refusal is the same 404, and nothing reaches the provider", async () => {
  const live = await grant(ANTHROPIC);
  const revoked = await grant(ANTHROPIC);
  await revokeRunGrant(ctx, revoked.runId);
  const expired = await grant(ANTHROPIC, "org-a", -1_000);
  const otherProvider = await grant(["OPENAI_API_KEY"]);
  // org-b holds no Anthropic key: a grant can only spend its own
  // organization's.
  const foreign = await grant(ANTHROPIC, "org-b");
  // A run closed by a bare update, never revoked: its token is dead too.
  const ended = await grant(ANTHROPIC);
  await ctx.db.update(agentRuns).set({ status: "failed", endedAt: new Date() }).where(eq(agentRuns.id, ended.runId));

  seen.length = 0;
  const attempts: [string, RequestInit][] = [
    ["anthropic/v1/messages", { method: "POST", body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": "sk-ant-not-a-token" }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": "bmg_never-minted" }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": revoked.token }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": expired.token }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": otherProvider.token }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": foreign.token }, body: "{}" }],
    ["anthropic/v1/messages", { method: "POST", headers: { "x-api-key": ended.token }, body: "{}" }],
    ["nowhere/v1/messages", { method: "POST", headers: { "x-api-key": live.token }, body: "{}" }],
  ];
  for (const [where, init] of attempts) {
    const res = await proxied(where, init);
    assert.equal(res.status, 404, `${where} with ${JSON.stringify(init.headers ?? {})}`);
    assert.deepEqual(await res.json(), { error: "not found" });
  }
  // A WebSocket upgrade without a token is a refusal like any other.
  const upgrade = await upgradeRequest("openai/responses", {});
  assert.equal(upgrade.status, 404);
  assert.deepEqual(JSON.parse(upgrade.body), { error: "not found" });
  assert.equal(seen.length, 0, "no refused request reached the provider");
});

test("the upstream host never comes from the request", async () => {
  const { token } = await grant(ANTHROPIC);
  seen.length = 0;
  for (const where of ["anthropic//evil.example/v1/messages", "anthropic/@evil.example/v1", "anthropic/v1/messages?host=evil.example"]) {
    const res = await proxied(where, {
      method: "POST",
      headers: { "x-api-key": token, "x-forwarded-host": "evil.example", forwarded: "host=evil.example" },
      body: "{}",
    });
    // Either it reached the stand-in under the saved base or it was refused.
    // It never went anywhere else.
    assert.ok(res.status === 201 || res.status === 404, `${where}: ${res.status}`);
  }
  for (const call of seen) {
    assert.ok(call.url.startsWith("/anthropic-root/"), `stayed under the saved base: ${call.url}`);
    assert.equal(call.headers["x-forwarded-host"], undefined);
    assert.equal(call.headers.forwarded, undefined);
    assert.equal(call.headers.host, new URL(upstreamBase).host);
  }

  const asked = (p: string) => new URL(`https://bento.example/api/model-proxy/openai${p}`);
  assert.equal(upstreamUrl("https://api.openai.com/v1", asked("/responses"), "openai"), "https://api.openai.com/v1/responses");
  assert.equal(
    upstreamUrl("https://api.openai.com/v1", asked("//evil.example/responses"), "openai"),
    "https://api.openai.com/v1//evil.example/responses",
    "a doubled slash is a path on the provider, not a host",
  );
  assert.equal(upstreamUrl("https://api.openai.com/v1", asked("?key=bmg_x&alt=sse"), "openai"), "https://api.openai.com/v1?alt=sse");
  assert.equal(
    upstreamUrl("https://api.openai.com/v1", new URL("https://bento.example/api/model-proxy/openaix/responses"), "openai"),
    null,
    "a path that is not this provider's",
  );
});

test("a streamed answer reaches the agent chunk by chunk", async () => {
  const { token } = await grant(ANTHROPIC);
  const res = await proxied("anthropic/v1/messages?mode=stream", { method: "POST", headers: { "x-api-key": token }, body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  // The provider holds its second chunk until the first has arrived here, so
  // a buffering proxy would never finish this read.
  let first = "";
  while (!first.includes("first")) {
    const { value, done } = await reader.read();
    assert.ok(!done, "the stream ended before its first chunk");
    first += decoder.decode(value, { stream: true });
  }
  assert.ok(!first.includes("second"), "the second chunk was not sent yet");
  releaseSecondChunk();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
  }
  assert.match(rest, /data: second/);
});

test("a WebSocket upgrade with a live token is told to use HTTP", async () => {
  const { token } = await grant(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
  seen.length = 0;
  const res = await upgradeRequest("openai/responses", { authorization: `Bearer ${token}` });
  assert.equal(res.status, 426);
  // An upgrade on a path that is not a Responses endpoint is refused like any other.
  const elsewhere = await upgradeRequest("openai/realtime", { authorization: `Bearer ${token}` });
  assert.equal(elsewhere.status, 404);
  assert.equal(seen.length, 0);
});

test("a provider Bento cannot reach is the provider's failure: a retryable 502, and nothing stamped", async () => {
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadBase = `http://127.0.0.1:${(closed.address() as { port: number }).port}`;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  // A provider of its own for this test, so the other tests keep theirs.
  await saveSecret("org-b", "DEEPSEEK_API_KEY", "sk-deepseek-b");
  await saveSecret("org-b", "DEEPSEEK_BASE_URL", deadBase);
  const failing = await grant(["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"], "org-b");

  const res = await proxied("deepseek/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${failing.token}` },
    body: "{}",
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-should-retry"), "true", "every client the proxy serves retries this");
  const answer = (await res.json()) as { error: { type: string; message: string } };
  assert.equal(answer.error.type, "api_error");
  assert.doesNotMatch(answer.error.message, /not billed/);
  // A provider outage is billed like any provider failure, so no stamp.
  assert.equal(await runHadModelProxyFailure(ctx, failing.runId), false);
  await ctx.db.delete(secrets).where(eq(secrets.organizationId, "org-b"));
});

test("a stamp is a fact about the run's last model calls: a re-mint drops it, and so does the next answered request", async () => {
  const stamped = await grant(ANTHROPIC);
  const [row] = await ctx.db.select().from(mcpRunGrants).where(eq(mcpRunGrants.runId, stamped.runId));
  await markModelProxyFailed(ctx, row!.id);
  assert.equal(await runHadModelProxyFailure(ctx, stamped.runId), true);

  const res = await proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": stamped.token }, body: "{}" });
  assert.equal(res.status, 201);
  assert.equal(await runHadModelProxyFailure(ctx, stamped.runId), false, "the provider answered, so the proxy did its part");

  // Any answer counts: the provider's own error is not Bento's.
  await markModelProxyFailed(ctx, row!.id);
  await evicted(stamped.token);
  const limited = await proxied("anthropic/v1/messages?mode=limited", { method: "POST", headers: { "x-api-key": stamped.token }, body: "{}" });
  assert.equal(limited.status, 429);
  assert.equal(await runHadModelProxyFailure(ctx, stamped.runId), false);

  // A restarted run gets a new grant without the last life's failure.
  const again = await grant(ANTHROPIC);
  const [againRow] = await ctx.db.select().from(mcpRunGrants).where(eq(mcpRunGrants.runId, again.runId));
  await markModelProxyFailed(ctx, againRow!.id);
  await mintRunGrant(ctx, { runId: again.runId, organizationId: "org-a", actingUserId: null, serverIds: [], modelCredentials: [], ttlMs: 60_000 });
  assert.equal(await runHadModelProxyFailure(ctx, again.runId), false);
  assert.equal(await resolveGrant(ctx, again.token), null, "and the old token is dead");
});

test("a key that cannot be decrypted is Bento's failure too", async () => {
  const runId = await newRun("org-b");
  await saveSecret("org-b", "OPENAI_API_KEY", "sk-openai-b");
  await ctx.db.update(secrets).set({ ciphertext: "not-a-ciphertext" }).where(eq(secrets.name, "OPENAI_API_KEY"));
  const token = await mintRunGrant(ctx, { runId, organizationId: "org-b", actingUserId: null, serverIds: [], modelCredentials: ["OPENAI_API_KEY"], ttlMs: 60_000 });
  const res = await proxied("openai/responses", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
  assert.equal(res.status, 502);
  assert.equal(await runHadModelProxyFailure(ctx, runId), true);
  await ctx.db.delete(secrets).where(eq(secrets.organizationId, "org-b"));
  await ctx.db.delete(secrets).where(eq(secrets.name, "OPENAI_API_KEY"));
  await saveSecret("org-a", "OPENAI_API_KEY", "sk-openai-real-a");
});

async function inMulti<T>(fn: () => Promise<T>): Promise<T> {
  const was = ctx.env.BENTO_MODE;
  ctx.env.BENTO_MODE = "multi";
  try {
    return await fn();
  } finally {
    ctx.env.BENTO_MODE = was;
  }
}

function proxyInput(runId: string, env: Record<string, string>, extra: Partial<Parameters<typeof proxyModelCredentials>[1]> = {}) {
  const notes: string[] = [];
  return {
    notes,
    input: {
      runId,
      organizationId: "org-a",
      actingUserId: null,
      adapter: claudeCodeAdapter,
      driver: ctx.drivers.default,
      env,
      say: async (text: string) => {
        notes.push(text);
      },
      ...extra,
    },
  };
}

test("in multi mode a run's keys become its token, and its base URLs the proxy", async () => {
  await saveSecret("org-c", "ANTHROPIC_API_KEY", "sk-ant-real-c");
  const runId = await newRun("org-c");
  const resolved = await inMulti(() => resolveAgentEnv(ctx, "org-c", claudeCodeAdapter, "claude-sonnet-5"));
  assert.equal(resolved.env.ANTHROPIC_API_KEY, "sk-ant-real-c", "resolved from the organization's secrets");
  const { input, notes } = proxyInput(runId, resolved.env, { organizationId: "org-c" });
  const { env, grantToken } = await inMulti(() => proxyModelCredentials(ctx, input));

  assert.ok(grantToken?.startsWith("bmg_"));
  assert.equal(env.ANTHROPIC_API_KEY, grantToken, "the key's own variable holds the token");
  assert.equal(env.ANTHROPIC_BASE_URL, `${bentoUrl}/api/model-proxy/anthropic`);
  assert.ok(!Object.values(env).some((value) => value.includes("sk-ant-real-c")), "the key is nowhere in the sandbox");
  assert.deepEqual(notes, []);

  const resolvedGrant = await resolveGrant(ctx, grantToken!);
  assert.deepEqual(resolvedGrant?.modelCredentials, ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(resolvedGrant?.serverIds, []);

  // The token works at the address it was given and reaches the provider with
  // the real key.
  seen.length = 0;
  const res = await withVendorUpstreams(() =>
    fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY! },
      body: "{}",
    }),
  );
  assert.equal(res.status, 201);
  assert.equal(seen[0]!.url, "/vendor/anthropic/v1/messages");
  assert.equal(seen[0]!.headers["x-api-key"], "sk-ant-real-c");

  // A public https base URL the organization saved goes into the grant.
  const withBase = await inMulti(() =>
    proxyModelCredentials(ctx, proxyInput(runId, { ANTHROPIC_API_KEY: "sk", ANTHROPIC_BASE_URL: "https://1.1.1.1/gw" }).input),
  );
  assert.deepEqual((await resolveGrant(ctx, withBase.grantToken!))?.modelCredentials.sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
});

test("a saved base URL the proxy could never fetch keeps its key in the sandbox, as before the proxy", async () => {
  // org-a saved a plain http loopback ANTHROPIC_BASE_URL, which the proxy
  // would refuse in multi mode.
  const runId = await newRun();
  const resolved = await inMulti(() => resolveAgentEnv(ctx, "org-a", claudeCodeAdapter, "claude-sonnet-5"));
  assert.equal(resolved.env.ANTHROPIC_BASE_URL, `${upstreamBase}/anthropic-root`);
  const { input, notes } = proxyInput(runId, resolved.env);
  const out = await inMulti(() => proxyModelCredentials(ctx, input));
  assert.deepEqual(out, { env: resolved.env, grantToken: null }, "the raw key and the saved base URL, exactly as resolved");
  assert.equal(await runGrantUses(ctx, runId), null, "and no grant was minted for it");
  assert.deepEqual(notes, [
    "ANTHROPIC_BASE_URL is not a public https address that Bento's model proxy can reach, so this run's ANTHROPIC_API_KEY is in its sandbox rather than behind the proxy.",
  ]);

  // A grant naming such a base URL (saved after the run began) is refused in
  // words that name the setting.
  const late = await grant(ANTHROPIC);
  seen.length = 0;
  const res = await inMulti(() =>
    proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": late.token }, body: "{}" }),
  );
  assert.equal(res.status, 502);
  const answer = (await res.json()) as { error: { type: string; message: string } };
  assert.equal(answer.error.type, "model_proxy_upstream_refused");
  assert.match(answer.error.message, /ANTHROPIC_BASE_URL/);
  assert.doesNotMatch(answer.error.message, /MCP/);
  assert.equal(seen.length, 0);
  assert.equal(await runHadModelProxyFailure(ctx, late.runId), false, "the organization's setting, not Bento failing");
});

test("local mode on the local process driver, a login token, and a sandbox with no gateway keep what they had", async () => {
  const keyed = { ANTHROPIC_API_KEY: "sk-ant-real-a" };

  const local = proxyInput(await newRun(), keyed);
  const inLocal = await proxyModelCredentials(ctx, local.input);
  assert.deepEqual(inLocal, { env: keyed, grantToken: null }, "a local agent run as a process is the user, on the host");
  assert.deepEqual(local.notes, [], "and nothing to say about it");
  for (const setting of [true, false, undefined]) {
    ctx.env.BENTO_MODEL_PROXY = setting;
    try {
      const run = proxyInput(await newRun("none"), keyed, { organizationId: null });
      assert.deepEqual(await proxyModelCredentials(ctx, run.input), { env: keyed, grantToken: null }, `whatever the setting (${setting})`);
    } finally {
      ctx.env.BENTO_MODEL_PROXY = undefined;
    }
  }

  const login = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-login" };
  const loginRun = await newRun();
  const withLogin = await inMulti(() => proxyModelCredentials(ctx, proxyInput(loginRun, login).input));
  assert.deepEqual(withLogin, { env: login, grantToken: null }, "a login is not a key, and no base URL is set for it");
  assert.equal(await runGrantUses(ctx, loginRun), null, "and no grant was minted");

  const remote = { provider: "sprite", workspace: "clone" } as SandboxDriver;
  const unreachable = proxyInput(await newRun(), keyed, { driver: remote });
  const withoutGateway = await inMulti(() => proxyModelCredentials(ctx, unreachable.input));
  assert.deepEqual(withoutGateway, { env: keyed, grantToken: null }, "a sprite cannot reach a loopback Bento");
  assert.match(unreachable.notes.join("\n"), /no gateway URL a sandbox can reach/);

  const pi = proxyInput(await newRun(), keyed, { adapter: piAdapter });
  const piLocal = await inMulti(() => proxyModelCredentials(ctx, pi.input));
  assert.equal(piLocal.grantToken, null, "pi's addresses travel in a home file, which the local process driver never writes");
});

/**
 * A Docker driver whose "sandbox" is this machine: host.docker.internal is
 * rewritten to loopback. Exec is real unless `answer` stands in.
 */
function desktopDocker(answer?: (argv: string[]) => ExecChunk[] | Error) {
  const calls: string[][] = [];
  const driver = {
    provider: "docker",
    workspace: "host",
    async *exec(_handle: SandboxHandle, argv: string[]): AsyncIterable<ExecChunk> {
      calls.push(argv);
      const stubbed = answer?.(argv);
      if (stubbed instanceof Error) throw stubbed;
      if (stubbed) {
        yield* stubbed;
        return;
      }
      const [cmd, ...args] = argv.map((arg) => arg.replaceAll("host.docker.internal", "127.0.0.1"));
      const result = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
        execFile(cmd!, args, (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
          resolve({ stdout, stderr, code });
        });
      });
      if (result.stdout) yield { kind: "stdout", data: result.stdout };
      if (result.stderr) yield { kind: "stderr", data: result.stderr };
      yield { kind: "exit", exitCode: result.code };
    },
  } as unknown as SandboxDriver;
  return { driver, calls };
}

const sandboxHandle: SandboxHandle = { externalId: "local-docker-test", provider: "docker", workdir: "/workspace" };

async function withProcessEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A grant for the project with no organization: what a local server mints. */
async function localGrant(modelCredentials: string[]) {
  const runId = await newRun("none");
  const token = await mintRunGrant(ctx, { runId, organizationId: null, actingUserId: null, serverIds: [], modelCredentials, ttlMs: 60_000 });
  return { runId, token };
}

/** The address a sandbox was given, as this host reaches it. */
const fromHost = (url: string) => url.replace("host.docker.internal", "127.0.0.1");

test("a local Docker run gets a token once its sandbox reached the proxy, and the key comes from the environment", async () => {
  await withProcessEnv({ ANTHROPIC_API_KEY: "sk-ant-from-process-env", ANTHROPIC_BASE_URL: undefined }, async () => {
    const resolved = await resolveAgentEnv(ctx, null, claudeCodeAdapter, "claude-sonnet-5");
    assert.equal(resolved.env.ANTHROPIC_API_KEY, "sk-ant-from-process-env", "local mode reads the process environment");
    const runId = await newRun("none");
    const docker = desktopDocker();
    const { input, notes } = proxyInput(runId, resolved.env, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
    const { env, grantToken } = await proxyModelCredentials(ctx, input);

    assert.ok(grantToken?.startsWith("bmg_"), "proxied by default in local mode");
    assert.equal(env.ANTHROPIC_API_KEY, grantToken);
    assert.equal(env.ANTHROPIC_BASE_URL, `${bentoUrl.replace("127.0.0.1", "host.docker.internal")}/api/model-proxy/anthropic`);
    assert.ok(!Object.values(env).some((value) => value.includes("sk-ant-from-process-env")), "the key is nowhere in the sandbox");
    assert.deepEqual(notes, []);
    assert.equal(docker.calls.length, 1, "one probe, once per run");
    assert.match(docker.calls[0]!.join(" "), /curl/);

    // The model call from a separate process (curl), with exactly the values
    // the sandbox was given.
    seen.length = 0;
    const call = await withVendorUpstreams(() =>
      collectExec(
        docker.driver.exec(sandboxHandle, [
          "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST",
          "-H", `x-api-key: ${env.ANTHROPIC_API_KEY}`, "-H", "content-type: application/json",
          "-d", "{}", `${env.ANTHROPIC_BASE_URL}/v1/messages`,
        ]),
      ),
    );
    assert.equal(call.stdout, "201", call.stderr);
    assert.equal(seen[0]!.headers["x-api-key"], "sk-ant-from-process-env", "the proxy added the environment's key");
    assert.ok(fromHost(env.ANTHROPIC_BASE_URL!).startsWith(bentoUrl));
  });
});

test("a local grant reads a key and base URL from the environment, and a stored secret wins as it does for resolveAgentEnv", async () => {
  await ctx.db.delete(secrets).where(isNull(secrets.organizationId));
  try {
    await withProcessEnv(
      { OPENAI_API_KEY: "sk-openai-from-env", OPENAI_BASE_URL: `${upstreamBase}/env-root/v1` },
      async () => {
        const { token } = await localGrant(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
        seen.length = 0;
        const res = await proxied("openai/responses", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
        assert.equal(res.status, 201);
        assert.equal(seen[0]!.url, "/env-root/v1/responses", "the environment's base URL, plain http loopback and all");
        assert.equal(seen[0]!.headers.authorization, "Bearer sk-openai-from-env");

        // A stored secret with no organization wins over the environment, as
        // in resolveAgentEnv.
        await saveSecret(null, "OPENAI_API_KEY", "sk-openai-stored-local");
        const resolved = await resolveAgentEnv(ctx, null, { requiredEnv: ["OPENAI_API_KEY"] });
        assert.equal(resolved.env.OPENAI_API_KEY, "sk-openai-stored-local");
        const second = await localGrant(["OPENAI_API_KEY"]);
        seen.length = 0;
        const stored = await withVendorUpstreams(() =>
          proxied("openai/responses", { method: "POST", headers: { authorization: `Bearer ${second.token}` }, body: "{}" }),
        );
        assert.equal(stored.status, 201);
        assert.equal(seen[0]!.headers.authorization, "Bearer sk-openai-stored-local", "the same key the run would have had");

        // A stored secret that cannot be decrypted counts as missing, so the
        // environment's key is used.
        await ctx.db.update(secrets).set({ ciphertext: "broken" }).where(and(isNull(secrets.organizationId), eq(secrets.name, "OPENAI_API_KEY")));
        const third = await localGrant(["OPENAI_API_KEY"]);
        seen.length = 0;
        const fallback = await withVendorUpstreams(() =>
          proxied("openai/responses", { method: "POST", headers: { authorization: `Bearer ${third.token}` }, body: "{}" }),
        );
        assert.equal(fallback.status, 201);
        assert.equal(seen[0]!.headers.authorization, "Bearer sk-openai-from-env");
      },
    );
  } finally {
    await ctx.db.delete(secrets).where(isNull(secrets.organizationId));
  }
});

test("a multi mode server never reads its environment, for any grant", async () => {
  await ctx.db.delete(secrets).where(and(isNull(secrets.organizationId), eq(secrets.name, "DEEPSEEK_API_KEY")));
  await withProcessEnv({ DEEPSEEK_API_KEY: "sk-deepseek-operator", ANTHROPIC_API_KEY: "sk-ant-operator" }, async () => {
    const withoutOrg = await localGrant(["DEEPSEEK_API_KEY"]);
    const withOrg = await grant(["DEEPSEEK_API_KEY"], "org-c");
    // org-b holds no Anthropic key: the operator's must not stand in.
    const orgB = await grant(ANTHROPIC, "org-b");
    seen.length = 0;
    for (const { token, path: where } of [
      { token: withoutOrg.token, path: "deepseek/chat/completions" },
      { token: withOrg.token, path: "deepseek/chat/completions" },
      { token: orgB.token, path: "anthropic/v1/messages" },
    ]) {
      const res = await withVendorUpstreams(() =>
        inMulti(() => proxied(where, { method: "POST", headers: { authorization: `Bearer ${token}`, "x-api-key": token }, body: "{}" })),
      );
      assert.equal(res.status, 404, `${where} in multi mode`);
    }
    // Nor does a local server, for a grant that names an organization.
    const orgInLocal = await grant(["DEEPSEEK_API_KEY"], "org-c");
    const res = await withVendorUpstreams(() =>
      proxied("deepseek/chat/completions", { method: "POST", headers: { authorization: `Bearer ${orgInLocal.token}` }, body: "{}" }),
    );
    assert.equal(res.status, 404, "an organization's grant reads its organization's secrets only");
    assert.equal(seen.length, 0, "no operator key reached any provider");

    // The control: the same grant with no organization, on a local server, is
    // served from the environment, so the refusals above are the mode's and
    // the organization's.
    const res2 = await withVendorUpstreams(() =>
      proxied("deepseek/chat/completions", { method: "POST", headers: { authorization: `Bearer ${withoutOrg.token}` }, body: "{}" }),
    );
    assert.equal(res2.status, 201);
    assert.equal(seen[0]!.headers.authorization, "Bearer sk-deepseek-operator");
  });
});

test("a grant with no organization never spends an organization's secrets, nor the reverse", async () => {
  // org-a has an Anthropic key stored; nothing without an organization does.
  await ctx.db.delete(secrets).where(isNull(secrets.organizationId));
  await withProcessEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined }, async () => {
    const none = await localGrant(ANTHROPIC);
    seen.length = 0;
    for (const mode of ["local", "multi"] as const) {
      const call = () => proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": none.token }, body: "{}" });
      const res = await withVendorUpstreams(() => (mode === "multi" ? inMulti(call) : call()));
      assert.equal(res.status, 404, `in ${mode} mode`);
    }
    // And a key stored with no organization is not org-b's.
    await saveSecret(null, "ANTHROPIC_API_KEY", "sk-ant-no-org");
    try {
      const orgB = await grant(ANTHROPIC, "org-b");
      for (const mode of ["local", "multi"] as const) {
        const call = () => proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": orgB.token }, body: "{}" });
        const res = await withVendorUpstreams(() => (mode === "multi" ? inMulti(call) : call()));
        assert.equal(res.status, 404, `org-b in ${mode} mode`);
      }
    } finally {
      await ctx.db.delete(secrets).where(isNull(secrets.organizationId));
    }
    assert.equal(seen.length, 0);
  });
});

test("BENTO_MODEL_PROXY=false keeps a local run's raw keys, and cannot turn the proxy off in multi mode", async () => {
  const keyed = { ANTHROPIC_API_KEY: "sk-ant-local" };
  ctx.env.BENTO_MODEL_PROXY = false;
  try {
    const docker = desktopDocker();
    const runId = await newRun("none");
    const off = proxyInput(runId, keyed, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
    assert.deepEqual(await proxyModelCredentials(ctx, off.input), { env: keyed, grantToken: null });
    assert.deepEqual(off.notes, []);
    assert.equal(docker.calls.length, 0, "nothing asked of the sandbox");
    assert.equal(await runGrantUses(ctx, runId), null, "and no grant minted");

    const multi = proxyInput(await newRun("org-c"), keyed, { organizationId: "org-c" });
    const proxiedInMulti = await inMulti(() => proxyModelCredentials(ctx, multi.input));
    assert.ok(proxiedInMulti.grantToken?.startsWith("bmg_"), "multi mode proxies whatever the variable says");
    assert.equal(proxiedInMulti.env.ANTHROPIC_API_KEY, proxiedInMulti.grantToken);
  } finally {
    ctx.env.BENTO_MODEL_PROXY = undefined;
  }
});

test("a local sandbox that cannot reach the proxy keeps its raw keys, and the transcript says so", async () => {
  const keyed = { ANTHROPIC_API_KEY: "sk-ant-local" };
  const failures: [string, (argv: string[]) => ExecChunk[] | Error][] = [
    // curl's exit for a refused connection, which Docker on Linux gives a
    // server bound to 127.0.0.1.
    ["refused", () => [{ kind: "stderr", data: "curl: (7) Failed to connect\n" }, { kind: "exit", exitCode: 7 }]],
    ["no curl or wget", () => [{ kind: "stderr", data: "neither curl nor wget is installed\n" }, { kind: "exit", exitCode: 127 }]],
    ["something else answered", () => [{ kind: "stdout", data: "<html>not Bento</html>" }, { kind: "exit", exitCode: 0 }]],
    ["the exec itself failed", () => new Error("container is not running")],
  ];
  for (const [why, answer] of failures) {
    const docker = desktopDocker(answer);
    const runId = await newRun("none");
    const { input, notes } = proxyInput(runId, keyed, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
    assert.deepEqual(await proxyModelCredentials(ctx, input), { env: keyed, grantToken: null }, why);
    assert.deepEqual(notes, [MODEL_PROXY_UNREACHABLE_NOTE], why);
    assert.equal(docker.calls.length, 1, `${why}: asked once`);
    assert.equal(await runGrantUses(ctx, runId), null, `${why}: no grant minted`);
  }

  // A real probe at an address nothing answers on fails the same way.
  const saved = ctx.env.BETTER_AUTH_URL;
  ctx.env.BETTER_AUTH_URL = "http://127.0.0.1:9";
  try {
    const docker = desktopDocker();
    const { input, notes } = proxyInput(await newRun("none"), keyed, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
    assert.deepEqual(await proxyModelCredentials(ctx, input), { env: keyed, grantToken: null });
    assert.deepEqual(notes, [MODEL_PROXY_UNREACHABLE_NOTE]);
  } finally {
    ctx.env.BETTER_AUTH_URL = saved;
  }
});

test("a local base URL is proxied unless it names this machine", async () => {
  assert.equal(namesThisMachine("http://localhost:4000"), true);
  assert.equal(namesThisMachine("http://127.0.0.2:4000/v1"), true);
  assert.equal(namesThisMachine("http://[::1]:4000"), true);
  assert.equal(namesThisMachine("http://host.docker.internal:11434"), true);
  assert.equal(namesThisMachine("http://192.168.1.20:4000"), false);
  assert.equal(namesThisMachine("https://gateway.example.com"), false);

  const docker = desktopDocker();
  const loopback = { ANTHROPIC_API_KEY: "sk-ant-local", ANTHROPIC_BASE_URL: "http://localhost:4000" };
  const kept = proxyInput(await newRun("none"), loopback, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
  assert.deepEqual(await proxyModelCredentials(ctx, kept.input), { env: loopback, grantToken: null });
  assert.deepEqual(kept.notes, [
    "ANTHROPIC_BASE_URL names this machine, which is a different address inside the sandbox than it is to Bento, so this run's ANTHROPIC_API_KEY is in its sandbox rather than behind the model proxy.",
  ]);

  // A plain http, private gateway goes through the proxy in local mode:
  // safeFetch's refusals protect tenants, and there are none here.
  const lan = { ANTHROPIC_API_KEY: "sk-ant-local", ANTHROPIC_BASE_URL: "http://192.168.1.20:4000" };
  const runId = await newRun("none");
  const through = proxyInput(runId, lan, { organizationId: null, driver: docker.driver, handle: sandboxHandle });
  const out = await proxyModelCredentials(ctx, through.input);
  assert.ok(out.grantToken);
  assert.deepEqual(through.notes, []);
  assert.deepEqual((await runGrantUses(ctx, runId))?.modelCredentials.sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
});

test("the resolver refuses organization subscription tokens", async () => {
  await saveSecret("org-b", "CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat-org-b");
  try {
    const resolved = await inMulti(() => resolveAgentEnv(ctx, "org-b", claudeCodeAdapter, "claude-sonnet-5"));
    assert.deepEqual(resolved.missing, ["ANTHROPIC_API_KEY"]);
    const runId = await newRun("org-b");
    const proxiedEnv = await inMulti(() => proxyModelCredentials(ctx, proxyInput(runId, resolved.env, { organizationId: "org-b" }).input));
    assert.deepEqual(proxiedEnv.env, {});
  } finally {
    await ctx.db.delete(secrets).where(eq(secrets.name, "CLAUDE_CODE_OAUTH_TOKEN"));
  }
});

test("MCP joins the proxy's grant, and a reattach extends it for either", async () => {
  const runId = await newRun();
  const { env, grantToken } = await inMulti(() => proxyModelCredentials(ctx, proxyInput(runId, { ANTHROPIC_API_KEY: "sk-ant-real-a" }).input));
  assert.ok(grantToken);

  // What prepareRunMcp does with a token in hand: the servers join the row
  // and the token still works.
  await setRunGrantServers(ctx, runId, ["bento"]);
  const joined = await resolveGrant(ctx, grantToken);
  assert.deepEqual(joined?.serverIds, ["bento"]);
  assert.deepEqual(joined?.modelCredentials, ["ANTHROPIC_API_KEY"]);
  // A config that could not be written detaches the servers, not the model.
  await setRunGrantServers(ctx, runId, []);
  assert.ok(await resolveGrant(ctx, grantToken), "the proxy's token survives a failed MCP write");
  assert.deepEqual(await runGrantUses(ctx, runId), { serverIds: [], modelCredentials: ["ANTHROPIC_API_KEY"] });

  // A reattach extends the grant the sandbox's environment still holds.
  await ctx.db.update(mcpRunGrants).set({ expiresAt: new Date(Date.now() + 1_000) }).where(eq(mcpRunGrants.runId, runId));
  await extendRunGrant(ctx, runId, 60 * 60_000);
  const [row] = await ctx.db.select().from(mcpRunGrants).where(eq(mcpRunGrants.runId, runId));
  assert.ok(row!.expiresAt.getTime() > Date.now() + 30 * 60_000);
  assert.equal(env.ANTHROPIC_API_KEY, grantToken);
});

/**
 * The whole path through executeRun, with a stand-in `claude` on PATH that
 * makes one model call per step when told, then fails its run.
 */
let stubRepo = false;
async function runStubAgent(steps: { before: () => Promise<void>; expect: number }[]) {
  const bin = await mkdtemp(path.join(tmpdir(), "bento-proxy-bin-"));
  const script = `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(bin)};
fs.writeFileSync(dir + "/env.json", JSON.stringify({ key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL }));
(async () => {
  const statuses = [];
  for (let step = 0; step < ${steps.length}; step++) {
    while (!fs.existsSync(dir + "/go-" + step)) await new Promise((r) => setTimeout(r, 50));
    const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "content-type": "application/json" },
      body: "{}",
    });
    statuses.push(res.status);
    fs.writeFileSync(dir + "/done-" + step, String(res.status));
  }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "stub-1", model: "claude-sonnet-5" }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "API Error: " + statuses.join(","), session_id: "stub-1" }));
  process.exit(1);
})();
`;
  await writeFile(path.join(bin, "claude"), script);
  await chmod(path.join(bin, "claude"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;

  if (!stubRepo) {
    stubRepo = true;
    await ctx.pool.query(`insert into repositories (project_id, name, local_path, default_branch)
      select id, 'repo', $1, 'main' from projects where organization_id is null`, [repoDir]);
  }
  const ids = projectsByOrg.none!;
  await ctx.db.update(features).set({ currentStageId: ids.stage, status: "active" }).where(eq(features.id, ids.feature));
  await ctx.db.delete(secrets).where(isNull(secrets.organizationId));
  await saveSecret(null, "ANTHROPIC_API_KEY", "sk-ant-local-org");
  const runId = await newRun("none", "queued");

  const waitFor = async (file: string) => {
    const deadline = Date.now() + 60_000;
    while (!existsSync(path.join(bin, file))) {
      if (Date.now() > deadline) assert.fail(`the agent never wrote ${file}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    const finished = inMulti(() => executeRun(ctx, runId));
    await waitFor("env.json");
    const given = JSON.parse(readFileSync(path.join(bin, "env.json"), "utf8")) as { key: string; base: string };
    assert.ok(given.key.startsWith("bmg_"), "the sandbox got the token");
    assert.equal(given.base, `${bentoUrl}/api/model-proxy/anthropic`, "and the proxy's address");
    for (const [index, step] of steps.entries()) {
      await step.before();
      writeFileSync(path.join(bin, `go-${index}`), "");
      await waitFor(`done-${index}`);
      assert.equal(Number(readFileSync(path.join(bin, `done-${index}`), "utf8")), step.expect, `call ${index}`);
    }
    await finished;
    const [run] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    const [row] = await ctx.db.select().from(mcpRunGrants).where(eq(mcpRunGrants.runId, runId));
    return { run: run!, grant: row! };
  } finally {
    process.env.PATH = savedPath;
  }
}

const breakKey = async () => {
  await ctx.db.update(secrets).set({ ciphertext: "broken" }).where(and(isNull(secrets.organizationId), eq(secrets.name, "ANTHROPIC_API_KEY")));
};
const mendKey = async () => {
  await ctx.db
    .update(secrets)
    .set({ ciphertext: ctx.secretBox.encrypt("sk-ant-local-org") })
    .where(and(isNull(secrets.organizationId), eq(secrets.name, "ANTHROPIC_API_KEY")));
};

test("a run the model proxy failed under is not billed", async () => {
  // The proxy cannot read the key it is meant to swap in.
  const { run, grant: row } = await runStubAgent([{ before: breakKey, expect: 502 }]);
  assert.equal(run.status, "failed");
  assert.equal(run.billable, false, "Bento failed it, so it is not billed");
  assert.ok(row.proxyFailedAt, "the proxy recorded its own failure");
  assert.ok(row.revokedAt, "and the token died with the run");
});

test("a run whose model calls recovered from a proxy failure is billed for its own", async () => {
  const { run, grant: row } = await withVendorUpstreams(() =>
    runStubAgent([
      { before: breakKey, expect: 502 },
      { before: mendKey, expect: 201 },
    ]),
  );
  assert.equal(seen.at(-1)?.headers["x-api-key"], "sk-ant-local-org", "the second call reached the provider");
  assert.equal(row.proxyFailedAt, null, "the answered call cleared the first one's stamp");
  assert.equal(run.status, "failed");
  assert.equal(run.billable, true, "the run failed on its own, after the proxy recovered");
});

test("a run cancelled by a bare update loses its token at the proxy and the MCP gateway at once", async () => {
  const { runId, token } = await grant(ANTHROPIC, "org-a", 60_000, ["bento"]);
  const initialize = () =>
    fetch(`${bentoUrl}/api/mcp-gateway/bento`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }),
    });
  const call = () => proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": token }, body: "{}" });
  assert.equal((await call()).status, 201);
  assert.equal((await initialize()).status, 200);
  assert.ok(modelProxyCacheFor(ctx).get(hashGrantToken(token)), "the proxy holds the grant");

  // What a cancel route does: the status, and no revoke.
  await ctx.db.update(agentRuns).set({ status: "cancelled", endedAt: new Date() }).where(eq(agentRuns.id, runId));
  await evicted(token);
  seen.length = 0;
  const after = await call();
  assert.equal(after.status, 404);
  assert.deepEqual(await after.json(), { error: "not found" });
  assert.equal((await initialize()).status, 404);
  assert.equal(seen.length, 0);
});

test("a cached grant costs no database read, and ends with its run's grant", async () => {
  const { runId, token } = await grant(ANTHROPIC);
  const call = () => proxied("anthropic/v1/messages", { method: "POST", headers: { "x-api-key": token }, body: "{}" });
  const first = await countReads(async () => {
    assert.equal((await call()).status, 201);
  });
  assert.ok(first >= 2, "the first call reads the grant and the key");
  const second = await countReads(async () => {
    assert.equal((await call()).status, 201);
  });
  assert.equal(second, 0, "the second reads nothing");
  assert.equal(seen.at(-1)?.headers["x-api-key"], "sk-ant-real-a");

  // Revoked through the one path that does: the next call is refused.
  await revokeRunGrant(ctx, runId);
  await evicted(token);
  assert.equal((await call()).status, 404);
});

test("the proxy calls only the inference endpoints its providers list", async () => {
  await withVendorUpstreams(async () => {
    const keys = MODEL_PROVIDERS.filter((provider) => provider.proxy && !provider.key.startsWith("BENTO_PERSONAL_")).map((provider) => provider.key);
    await ctx.db.delete(secrets).where(eq(secrets.organizationId, "org-c"));
    for (const key of keys) await saveSecret("org-c", key, `${key.toLowerCase()}-real-c`);
    const { token } = await grant(keys, "org-c");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    for (const provider of MODEL_PROVIDERS) {
      if (!provider.proxy || provider.key.startsWith("BENTO_PERSONAL_")) continue;
      for (const endpoint of provider.proxy.endpoints) {
        const asked = endpoint.path.replaceAll("{id}", "some-model-1");
        const where = `${provider.proxy.segment}${asked}`;
        if (endpoint.method === "WEBSOCKET") {
          assert.equal((await upgradeRequest(where, headers)).status, 426, where);
          continue;
        }
        seen.length = 0;
        const res = await proxied(where, { method: endpoint.method, headers, ...(endpoint.method === "POST" ? { body: "{}" } : {}) });
        assert.equal(res.status, 201, `${endpoint.method} ${where}`);
        assert.equal(seen[0]?.url, `/vendor/${provider.proxy.segment}${upstreamModelPath(provider.proxy, asked)}`);
      }
    }

    // The rest of the API is refused, reported, and never reaches the provider.
    reports.length = 0;
    resetRefusalReports();
    seen.length = 0;
    const refused: [string, string][] = [
      ["POST", "openai/files"],
      ["GET", "openai/files/file-1/content"],
      ["POST", "openai/fine_tuning/jobs"],
      ["DELETE", "openai/models/ft-model"],
      ["DELETE", "anthropic/v1/messages"],
      ["POST", "anthropic/v1/files"],
      ["GET", "anthropic/v1/organizations/api_keys"],
      ["POST", "gemini/v1beta/files"],
      ["GET", "openrouter/api/v1/keys"],
    ];
    for (const [method, where] of refused) {
      const res = await proxied(`${where}?key=${token}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(res.status, 404, `${method} ${where}`);
      assert.deepEqual(await res.json(), { error: "not found" });
    }
    assert.equal(seen.length, 0, "nothing refused reached the provider");
    const endpointReports = reports.filter((report) => report.properties?.source === "model_proxy_endpoint");
    assert.equal(endpointReports.length, refused.length, "each refused endpoint went to error tracking");
    assert.deepEqual(endpointReports[0]!.properties, {
      source: "model_proxy_endpoint",
      provider: "openai",
      method: "POST",
      path: "/files",
      run_id: endpointReports[0]!.properties!.run_id,
    });
    assert.ok(!JSON.stringify(endpointReports.map((report) => report.properties)).includes(token), "never the token");
    await ctx.db.delete(secrets).where(eq(secrets.organizationId, "org-c"));
  });
});

test("Expect and Accept-Encoding stay with the agent, and a compressed answer reaches it decoded", async () => {
  const { token } = await grant(ANTHROPIC);
  seen.length = 0;
  const continued = await rawRequest("anthropic/v1/messages", {
    method: "POST",
    headers: { "x-api-key": token, "content-type": "application/json", expect: "100-continue", "content-length": "2" },
    body: "{}",
    waitForContinue: true,
  });
  assert.equal(continued.status, 201, continued.body.toString());
  assert.equal(seen[0]!.headers.expect, undefined);
  assert.equal(seen[0]!.body.toString(), "{}");

  seen.length = 0;
  const zipped = await rawRequest("anthropic/v1/messages?mode=gzip", {
    method: "POST",
    headers: { "x-api-key": token, "content-type": "application/json", "accept-encoding": "made-up-coding" },
    body: "{}",
  });
  assert.equal(zipped.status, 200);
  assert.notEqual(seen[0]!.headers["accept-encoding"], "made-up-coding", "fetch asks for codings it decodes");
  assert.equal(zipped.headers["content-encoding"], undefined, "the body was decoded, so the header would lie");
  if (zipped.headers["content-length"] !== undefined) {
    assert.equal(Number(zipped.headers["content-length"]), zipped.body.length, "no length of the compressed bytes");
  }
  assert.deepEqual(JSON.parse(zipped.body.toString()), { ok: true, zipped: "readable" });

  assert.equal(decodedByFetch("POST", 200, "gzip"), true);
  assert.equal(decodedByFetch("POST", 200, "gzip, br"), true);
  assert.equal(decodedByFetch("POST", 200, "compress"), false, "a coding fetch does not know passes through with its header");
  assert.equal(decodedByFetch("HEAD", 200, "gzip"), false);
  assert.equal(decodedByFetch("POST", 204, "gzip"), false);
  assert.equal(decodedByFetch("POST", 200, null), false);
});

test("personal subscriptions cannot be borrowed, survive disconnect, or outlive membership", async () => {
  await withVendorUpstreams(async () => {
    const [account] = await ctx.db.insert(agentAccounts).values({ userId, provider: "openai-codex",
      ciphertext: ctx.secretBox.encrypt(JSON.stringify({ access: "personal-access", refresh: "private-refresh", accountId: "real-account", expires: Date.now() + 3600_000 })),
      expiresAt: new Date(Date.now() + 3600_000) }).returning();
    const runId = await newRun("org-a");
    await ctx.db.update(agentRuns).set({ startedBy: userId, personalAccountId: account!.id }).where(eq(agentRuns.id, runId));
    const token = await mintRunGrant(ctx, { runId, organizationId: "org-a", actingUserId: userId, serverIds: [],
      modelCredentials: [personalKey("openai-codex"), personalMarker(account!.id)], ttlMs: 60_000 });
    const request = () => fetch(`${bentoUrl}/api/model-proxy/subscription-codex/codex/responses`, { method: "POST",
      headers: { authorization: `Bearer ${subscriptionRunToken(token, "openai-codex")}`, "chatgpt-account-id": "attacker-account" }, body: "{}" });
    assert.equal((await request()).status, 201);
    assert.equal(seen.at(-1)?.headers.authorization, "Bearer personal-access");
    assert.equal(seen.at(-1)?.headers["chatgpt-account-id"], "real-account");
    assert.ok(seen.at(-1)?.url.endsWith("/responses"));
    assert.ok(!seen.at(-1)?.url.includes("/codex/responses"));
    const previousMode = ctx.env.BENTO_MODE;
    ctx.env.BENTO_MODE = "multi";
    try {
      assert.equal((await request()).status, 401, "no membership, even after a successful request");
      await ctx.db.insert(member).values({ id: crypto.randomUUID(), organizationId: "org-a", userId, role: "member" });
      assert.equal((await request()).status, 201);
      await ctx.db.delete(member).where(and(eq(member.userId, userId), eq(member.organizationId, "org-a")));
      assert.equal((await request()).status, 401, "removal takes effect immediately");
    } finally { ctx.env.BENTO_MODE = previousMode; }
    await ctx.db.update(agentRuns).set({ startedBy: null }).where(eq(agentRuns.id, runId));
    assert.equal((await request()).status, 401, "a grant cannot borrow another starter's account");
    await ctx.db.update(agentRuns).set({ startedBy: userId }).where(eq(agentRuns.id, runId));
    await ctx.db.delete(agentAccounts).where(eq(agentAccounts.id, account!.id));
    assert.equal((await request()).status, 401, "disconnect is immediate, with no cached token or API fallback");
    await ctx.db.insert(agentAccounts).values({ userId, provider: "openai-codex", ciphertext: "new connection", expiresAt: new Date(Date.now() + 3600_000) });
    assert.equal((await request()).status, 401, "reconnecting does not authorize an old grant");
    await ctx.db.delete(agentAccounts).where(eq(agentAccounts.userId, userId));
  });
});

test("concurrent personal requests rotate a refresh token only once", async () => {
  const { personalCredentials } = await import("./agent-accounts/store.js");
  const [account] = await ctx.db.insert(agentAccounts).values({ userId, provider: "anthropic",
    ciphertext: ctx.secretBox.encrypt(JSON.stringify({ access: "expired-access", refresh: "rotate-once", expires: 0 })), expiresAt: new Date(0) }).returning();
  const runId = await newRun("none");
  await ctx.db.update(agentRuns).set({ startedBy: userId, personalAccountId: account!.id }).where(eq(agentRuns.id, runId));
  const token = await mintRunGrant(ctx, { runId, organizationId: null, actingUserId: userId, serverIds: [],
    modelCredentials: [personalKey("anthropic"), personalMarker(account!.id)], ttlMs: 60_000 });
  const resolved = await resolveGrant(ctx, token);
  let refreshes = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    refreshes++;
    assert.equal(JSON.parse(String(init?.body)).refresh_token, "rotate-once");
    return Response.json({ access_token: "fresh-access", refresh_token: "rotated-refresh", expires_in: 3600 });
  };
  try {
    const results = await Promise.all([personalCredentials(ctx, resolved!, "anthropic"), personalCredentials(ctx, resolved!, "anthropic")]);
    assert.equal(refreshes, 1);
    assert.ok(results.every((result) => result?.access === "fresh-access"));
    const [stored] = await ctx.db.select().from(agentAccounts).where(eq(agentAccounts.id, account!.id));
    assert.ok(!stored!.ciphertext.includes("fresh-access"));
    assert.equal(JSON.parse(ctx.secretBox.decrypt(stored!.ciphertext)).refresh, "rotated-refresh");
  } finally {
    globalThis.fetch = originalFetch;
    await ctx.db.delete(agentAccounts).where(eq(agentAccounts.id, account!.id));
  }
});

test("personal API keys use the existing proxy without leaking to shared endpoints or caching revocation", async () => {
  const { userSecrets } = await import("@bento/db");
  const { pinPersonalCredentials, PERSONAL_KEYS_MARKER } = await import("./agent-accounts/credentials.js");
  await withVendorUpstreams(async () => {
    const [own] = await ctx.db.insert(userSecrets).values({ userId, name: "ANTHROPIC_API_KEY", ciphertext: ctx.secretBox.encrypt("private-model-key") }).returning();
    await ctx.db.insert(secrets).values({ ownerId: userId, organizationId: "org-a", name: "ANTHROPIC_BASE_URL", ciphertext: ctx.secretBox.encrypt("https://not-the-persons-endpoint.example.test") })
      .onConflictDoUpdate({ target: [secrets.organizationId, secrets.name], set: { ciphertext: ctx.secretBox.encrypt("https://not-the-persons-endpoint.example.test") } });
    const bindings = await pinPersonalCredentials(ctx.db, userId, "org-a", "claude-code", "claude-sonnet-5");
    const runId = await newRun("org-a");
    await ctx.db.update(agentRuns).set({ startedBy: userId, personalCredentialIds: bindings }).where(eq(agentRuns.id, runId));
    const token = await mintRunGrant(ctx, { runId, organizationId: "org-a", actingUserId: userId, serverIds: [], modelCredentials: ["ANTHROPIC_API_KEY", PERSONAL_KEYS_MARKER], ttlMs: 60_000 });
    const request = () => fetch(`${bentoUrl}/api/model-proxy/anthropic/v1/messages`, { method: "POST", headers: { "x-api-key": token }, body: "{}" });
    assert.equal((await request()).status, 201);
    assert.equal(seen.at(-1)?.headers["x-api-key"], "private-model-key");
    await ctx.db.update(userSecrets).set({ ciphertext: ctx.secretBox.encrypt("rotated-private-key") }).where(eq(userSecrets.id, own!.id));
    assert.equal((await request()).status, 201);
    assert.equal(seen.at(-1)?.headers["x-api-key"], "rotated-private-key");
    const calls = seen.length;
    const mode = ctx.env.BENTO_MODE;
    ctx.env.BENTO_MODE = "multi";
    try {
      assert.notEqual((await request()).status, 201, "membership is rechecked even after a successful call");
    } finally { ctx.env.BENTO_MODE = mode; }
    await ctx.db.delete(userSecrets).where(eq(userSecrets.id, own!.id));
    assert.notEqual((await request()).status, 201, "removal never falls back to the shared key");
    assert.equal(seen.length, calls);
    await ctx.db.insert(userSecrets).values({ userId, name: "ANTHROPIC_API_KEY", ciphertext: ctx.secretBox.encrypt("replacement-key") });
    assert.notEqual((await request()).status, 201, "recreating a personal key cannot revive a previous run");
    await ctx.db.delete(userSecrets).where(eq(userSecrets.userId, userId));
  });
});

test("an OpenCode login spends Go through the proxy, each API under its own prefix", async () => {
  await withVendorUpstreams(async () => {
    const [account] = await ctx.db.insert(agentAccounts).values({ userId, provider: "opencode",
      ciphertext: ctx.secretBox.encrypt(JSON.stringify({ access: "console-access", refresh: "console-refresh", expires: Date.now() + 3600_000 })),
      expiresAt: new Date(Date.now() + 3600_000) }).returning();
    try {
      const runId = await newRun("org-a");
      await ctx.db.update(agentRuns).set({ startedBy: userId, personalAccountId: account!.id }).where(eq(agentRuns.id, runId));
      const token = await mintRunGrant(ctx, { runId, organizationId: "org-a", actingUserId: userId, serverIds: [],
        modelCredentials: [personalKey("opencode"), personalMarker(account!.id)], ttlMs: 60_000 });
      // As opencode 2.5.1 sends them, base URL <proxy>/v1, each SDK with its own auth header.
      const sent: [string, Record<string, string>, string][] = [
        ["/v1/chat/completions", { authorization: `Bearer ${subscriptionRunToken(token, "opencode")}` }, "/openai/v1/chat/completions"],
        ["/v1/responses", { authorization: `Bearer ${token}` }, "/openai/v1/responses"],
        ["/v1/messages", { "x-api-key": token }, "/anthropic/v1/messages"],
        ["/v1/interactions", { "x-goog-api-key": token }, "/google/v1beta/interactions"],
        // As pi 1.10.0 and dsh send them, base URL <proxy>.
        ["/chat/completions", { authorization: `Bearer ${token}` }, "/openai/v1/chat/completions"],
        ["/responses", { authorization: `Bearer ${token}` }, "/openai/v1/responses"],
        ["/models/gemini-4-argon:streamGenerateContent", { "x-goog-api-key": token }, "/google/v1beta/models/gemini-4-argon:streamGenerateContent"],
      ];
      for (const [path, auth, upstream] of sent) {
        const res = await fetch(`${bentoUrl}/api/model-proxy/subscription-opencode${path}`, { method: "POST",
          headers: { ...auth, "content-type": "application/json", "x-opencode-session": "ses_1" }, body: "{}" });
        assert.equal(res.status, 201, path);
        assert.equal(seen.at(-1)?.url, `/vendor/subscription-opencode${upstream}`);
        assert.equal(seen.at(-1)?.headers.authorization, "Bearer console-access");
        assert.equal(seen.at(-1)?.headers["x-api-key"], undefined);
        assert.equal(seen.at(-1)?.headers["x-goog-api-key"], undefined);
        assert.equal(seen.at(-1)?.headers["x-opencode-session"], "ses_1", "Go routes and caches by session");
      }
      const zen = await fetch(`${bentoUrl}/api/model-proxy/subscription-opencode/zen/v1/chat/completions`, { method: "POST",
        headers: { authorization: `Bearer ${token}` }, body: "{}" });
      assert.equal(zen.status, 404, "only Go's inference endpoints");
    } finally {
      await ctx.db.delete(agentAccounts).where(eq(agentAccounts.id, account!.id));
    }
  });
});
