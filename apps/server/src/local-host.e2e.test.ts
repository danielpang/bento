import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";
import { LOCAL_HOST_REFUSED } from "./local-host.js";
import { startServer, type RunningServer } from "./server.js";

/**
 * DNS rebinding against a real local-mode server.
 *
 * A page that points its own domain at 127.0.0.1 reaches this server
 * as same-origin, with its own domain in the Host header. Before the
 * Host check, that page could read every project, write a repository's
 * setup command, and start a run that executed it on this machine.
 * This boots the server the way the TUI and both desktop apps do
 * (`startServer`, local mode, loopback) and speaks raw HTTP so the Host
 * header and request line are exactly what a browser would send.
 */

const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "local_host_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

const FOREIGN = "rebind.example";

let server: RunningServer;
let dataDir: string;
let repoDir: string;
let projectId: string;
let repoId: string;

interface Reply {
  status: number;
  body: string;
}

/**
 * One HTTP/1.1 request over a fresh socket. `target` is the request
 * line's target: a path, or an absolute URL to test that form too.
 */
function send(options: { method?: string; target: string; host: string; body?: unknown; origin?: string }): Promise<Reply> {
  const body = options.body === undefined ? "" : JSON.stringify(options.body);
  const lines = [
    `${options.method ?? "GET"} ${options.target} HTTP/1.1`,
    `Host: ${options.host}`,
    "Connection: close",
    ...(options.origin ? [`Origin: ${options.origin}`] : []),
    ...(body ? ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`] : []),
    "",
    body,
  ];
  return new Promise((resolve, reject) => {
    const socket = net.connect(server.port, "127.0.0.1");
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (raw += chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const status = Number(raw.match(/^HTTP\/1\.1 (\d{3})/)?.[1] ?? 0);
      const head = raw.indexOf("\r\n\r\n");
      let payload = head >= 0 ? raw.slice(head + 4) : "";
      if (/\r\ntransfer-encoding: chunked/i.test(raw.slice(0, head))) payload = unchunk(payload);
      resolve({ status, body: payload });
    });
    socket.write(lines.join("\r\n"));
  });
}

function unchunk(payload: string): string {
  let out = "";
  let rest = payload;
  for (;;) {
    const eol = rest.indexOf("\r\n");
    if (eol < 0) return out;
    const size = parseInt(rest.slice(0, eol), 16);
    if (!size) return out;
    out += rest.slice(eol + 2, eol + 2 + size);
    rest = rest.slice(eol + 2 + size + 2);
  }
}

const local = () => `127.0.0.1:${server.port}`;
const rebound = () => `${FOREIGN}:${server.port}`;
const asPage = (host: string) => ({ host, origin: `http://${host}` });

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();

  dataDir = await mkdtemp(path.join(tmpdir(), "bento-local-host-"));
  repoDir = path.join(dataDir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);

  server = await startServer({
    migrate: true,
    quiet: true,
    env: {
      BENTO_MODE: "local",
      DATABASE_URL: testUrl,
      PORT: "0",
      BENTO_SANDBOX_DRIVER: "local-process",
      BENTO_DATA_DIR: dataDir,
      BENTO_MAX_CONCURRENT_RUNS: "1",
    },
  });

  // The local user's own browser sets the project up.
  const created = await send({
    method: "POST",
    target: "/api/projects",
    ...asPage(`localhost:${server.port}`),
    body: { name: "Private", localPath: repoDir },
  });
  assert.equal(created.status, 201, created.body);
  projectId = (JSON.parse(created.body) as { id: string }).id;
  const repos = await send({ target: `/api/projects/${projectId}/repositories`, host: local() });
  assert.equal(repos.status, 200, repos.body);
  const parsed = JSON.parse(repos.body) as { id: string }[] | { repositories: { id: string }[] };
  repoId = (Array.isArray(parsed) ? parsed : parsed.repositories)[0]!.id;
});

after(async () => {
  await server?.stop();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test("every loopback name the console, the TUI and the desktop apps use still reaches the API", async () => {
  for (const host of [`localhost:${server.port}`, `127.0.0.1:${server.port}`, `[::1]:${server.port}`, "localhost"]) {
    const res = await send({ target: "/api/projects", host });
    assert.equal(res.status, 200, `${host}: ${res.body}`);
    assert.equal((JSON.parse(res.body) as { id: string }[])[0]?.id, projectId);
  }
});

test("a rebound page can read nothing", async () => {
  for (const target of [
    "/api/projects",
    `/api/projects/${projectId}/repositories`,
    "/api/secrets",
    "/api/runs",
    "/api/settings",
    "/api/flags",
  ]) {
    const res = await send({ target, ...asPage(rebound()) });
    assert.equal(res.status, 403, `${target}: ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { error: LOCAL_HOST_REFUSED });
    assert.doesNotMatch(res.body, new RegExp(projectId), `${target} leaked the project`);
  }
});

test("a rebound page cannot plant a setup command, overwrite a key, or start a run", async () => {
  const planted = await send({
    method: "PATCH",
    target: `/api/projects/${projectId}/repositories/${repoId}`,
    ...asPage(rebound()),
    body: { setupCommand: "touch /tmp/rebind-poc" },
  });
  assert.equal(planted.status, 403, planted.body);

  const key = await send({
    method: "POST",
    target: "/api/secrets",
    ...asPage(rebound()),
    body: { name: "ANTHROPIC_API_KEY", value: "sk-ant-attacker", scope: "user" },
  });
  assert.equal(key.status, 403, key.body);

  const run = await send({
    method: "POST",
    target: `/api/projects/${projectId}/sessions`,
    ...asPage(rebound()),
    body: { cli: "claude-code", model: "claude-sonnet-4-5", prompt: "hi" },
  });
  assert.equal(run.status, 403, run.body);

  // Read back as the real user: nothing changed.
  const repos = JSON.parse((await send({ target: `/api/projects/${projectId}/repositories`, host: local() })).body) as
    | { id: string; setupCommand: string | null }[]
    | { repositories: { id: string; setupCommand: string | null }[] };
  const repo = (Array.isArray(repos) ? repos : repos.repositories).find((r) => r.id === repoId);
  assert.equal(repo?.setupCommand, null);
  const secrets = JSON.parse((await send({ target: "/api/secrets", host: local() })).body) as { secrets: unknown[] };
  assert.deepEqual(secrets.secrets, []);
  const db = new pg.Client({ connectionString: testUrl });
  await db.connect();
  try {
    const { rows } = await db.query("select count(*)::int as n from agent_runs");
    assert.equal(rows[0].n, 0, "no run was queued");
  } finally {
    await db.end();
  }
});

test("an absolute request line naming loopback does not hide the foreign Host", async () => {
  const res = await send({ target: `http://127.0.0.1:${server.port}/api/projects`, host: rebound() });
  assert.equal(res.status, 403, res.body);
});

test("routes a sandbox calls back on, and health, still answer under host.docker.internal", async () => {
  const sandboxHost = `host.docker.internal:${server.port}`;
  const health = await send({ target: "/api/health", host: sandboxHost });
  assert.equal(health.status, 200, health.body);
  const proxyReady = await send({ target: "/api/model-proxy", host: sandboxHost });
  assert.equal(proxyReady.status, 200, proxyReady.body);
  // The gateway refuses a missing token itself; the Host check is not what answers.
  const gateway = await send({ target: "/api/mcp-gateway/anything", host: sandboxHost });
  assert.notEqual(gateway.status, 403);
  assert.doesNotMatch(gateway.body, /answers only requests addressed to localhost/);
});
