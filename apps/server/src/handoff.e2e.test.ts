import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, asc, eq, inArray } from "drizzle-orm";
import { agentProfiles, agentRuns, createDb, createPool, features, repositories, runArtifacts, runEvents, runMigrations } from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import PgBoss from "pg-boss";
import pg from "pg";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { SecretBox } from "./secrets.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { registerJobs } from "./orchestrator/run-executor.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";

const git = promisify(execFile);

/** Two local servers, each with its own database, data directory and clone. */

const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const REMOTE = "ssh://git.invalid/acme/handoff.git";

interface Server {
  name: string;
  ctx: AppContext;
  app: ReturnType<typeof createApp>;
  repo: string;
}

let a: Server;
let b: Server;

async function makeServer(name: string, repo: string): Promise<Server> {
  const dbName = `handoff_e2e_${name}`;
  const url = baseUrl.replace(/\/[^/]+$/, `/${dbName}`);
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  await runMigrations(url);

  const dataDir = await mkdtemp(path.join(tmpdir(), `bento-handoff-${name}-`));
  const env = loadEnv({
    BENTO_MODE: "local",
    BENTO_BETA_FEATURES: "true",
    DATABASE_URL: url,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
  } as NodeJS.ProcessEnv);
  const pool = createPool(url);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: url, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
  const ctx: AppContext = {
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
  await registerJobs(ctx);
  return { name, ctx, app: createApp(ctx), repo };
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) assert.fail(`unexpected status ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

function post(server: Server, url: string, body: unknown): Promise<Response> {
  return server.app.request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function makeProject(server: Server): Promise<string> {
  const project = await json<{ id: string }>(await post(server, "/api/projects", { name: "Handoff", localPath: server.repo }));
  // Seeded agents come off the stages, or a card arriving there could start a real CLI.
  const pipeline = await json<{ stages: { id: string }[] }>(await server.app.request(`/api/projects/${project.id}/pipeline`));
  for (const stage of pipeline.stages) {
    await json(
      await server.app.request(`/api/stages/${stage.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultAgentProfileId: null }),
      }),
    );
  }
  return project.id;
}

async function waitFor<T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function runToEnd(server: Server, featureId: string, profileId: string, prompt: string): Promise<string> {
  const started = await json<{ id: string }>(await post(server, "/api/runs", { featureId, agentProfileId: profileId, prompt }));
  const row = await waitFor(`run on ${server.name}`, async () => {
    const [r] = await server.ctx.db.select().from(agentRuns).where(eq(agentRuns.id, started.id));
    return r && !["queued", "starting", "running"].includes(r.status) ? r : null;
  });
  assert.equal(row.status, "succeeded", `the run on ${server.name} succeeded: ${row.error ?? ""}`);
  return started.id;
}

async function fakeProfile(server: Server): Promise<string> {
  const [row] = await server.ctx.db.select().from(agentProfiles).where(eq(agentProfiles.name, "Mover"));
  return row!.id;
}

async function transcript(server: Server, featureId: string) {
  const runs = await server.ctx.db
    .select({ id: agentRuns.id, status: agentRuns.status, prompt: agentRuns.prompt })
    .from(agentRuns)
    .where(eq(agentRuns.featureId, featureId))
    .orderBy(asc(agentRuns.queuedAt));
  const events = runs.length
    ? await server.ctx.db
        .select({ runId: runEvents.runId, seq: runEvents.seq, payload: runEvents.payload })
        .from(runEvents)
        .where(inArray(
          runEvents.runId,
          runs.map((r) => r.id),
        ))
        .orderBy(asc(runEvents.runId), asc(runEvents.seq))
    : [];
  return { runs, events };
}

async function worktreeOf(server: Server, featureId: string): Promise<string> {
  const [card] = await server.ctx.db.select().from(features).where(eq(features.id, featureId));
  assert.ok(card, "the card exists");
  const [repo] = await server.ctx.db.select().from(repositories).where(eq(repositories.projectId, card.projectId));
  return server.ctx.worktrees.worktreePath(featureId, repo!.name);
}

async function status(dir: string): Promise<string[]> {
  const { stdout } = await git("git", ["-C", dir, "status", "--porcelain=v1", "--untracked-files=all"]);
  return stdout.split("\n").filter(Boolean).filter((l) => !l.endsWith(".bento-fake-output")).sort();
}

async function head(repo: string, branch: string): Promise<string> {
  return (await git("git", ["-C", repo, "rev-parse", `refs/heads/${branch}`])).stdout.trim();
}

/** Check, export, import and complete, as the Mac app relays it. Returns the archive. */
async function move(from: Server, to: Server, featureId: string): Promise<{ archive: Buffer; handoffId: string }> {
  const plan = await json<Record<string, unknown> & { refusal: string | null }>(await from.app.request(`/api/features/${featureId}/handoff`));
  assert.equal(plan.refusal, null, "the card can move");
  const check = await json<{ ok: boolean; fullBundle: string[]; items: { status: string; message: string }[] }>(
    await post(to, "/api/handoff/check", { plan, source: from.name }),
  );
  assert.ok(check.ok, `the destination takes it: ${JSON.stringify(check.items)}`);
  const handoffId = randomUUID();
  const exported = await post(from, `/api/features/${featureId}/handoff/export`, {
    handoffId,
    destination: to.name,
    fullBundle: check.fullBundle,
  });
  assert.equal(exported.status, 200, "the export streams");
  const archive = Buffer.from(await exported.arrayBuffer());
  const arrived = async () => (await json<{ arrived: boolean }>(await post(to, "/api/handoff/arrived", { kind: "card", id: featureId, handoffId }))).arrived;
  assert.equal(await arrived(), false, "nothing arrived before the import");
  const imported = await to.app.request("/api/handoff/import", { method: "POST", body: archive });
  assert.equal(imported.status, 201, `the import lands: ${await imported.clone().text()}`);
  assert.equal(await arrived(), true, "the destination says the move arrived");
  await json(await post(from, `/api/features/${featureId}/handoff/complete`, { handoffId, destination: to.name }));
  return { archive, handoffId };
}

before(async () => {
  const repoA = await mkdtemp(path.join(tmpdir(), "bento-handoff-repo-a-"));
  await git("git", ["-C", repoA, "init", "-q", "-b", "main"]);
  await writeFile(path.join(repoA, "README.md"), "fixture\n");
  await git("git", ["-C", repoA, "add", "-A"]);
  await git("git", ["-C", repoA, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "init"]);
  const parent = await mkdtemp(path.join(tmpdir(), "bento-handoff-repo-b-"));
  const repoB = path.join(parent, path.basename(repoA));
  await git("git", ["clone", "-q", repoA, repoB]);
  // One project on both machines: the same remote, by key.
  await git("git", ["-C", repoA, "remote", "add", "origin", REMOTE]);
  await git("git", ["-C", repoB, "remote", "set-url", "origin", REMOTE]);

  a = await makeServer("a", repoA);
  b = await makeServer("b", repoB);
});

after(async () => {
  for (const server of [a, b]) {
    if (!server) continue;
    await server.ctx.boss.stop({ close: true, timeout: 1000 });
    await server.ctx.pool.end();
  }
});

test("a card moves to another machine, works there, and comes back", { timeout: 180_000 }, async () => {
  const projectA = await makeProject(a);
  await makeProject(b);
  const card = await json<{ id: string }>(
    await post(a, "/api/features", { projectId: projectA, title: "Move me", description: "a card that travels" }),
  );
  const profile = await json<{ id: string }>(await post(a, "/api/profiles", { name: "Mover", cli: "fake", model: "fake-1" }));
  await json(await post(a, `/api/features/${card.id}/advance`, {}));
  const firstRun = await runToEnd(a, card.id, profile.id, "ARTIFACT remember the word PELICAN");

  // Committed work, a tracked change and an untracked file, as an agent leaves them.
  const worktreeA = await worktreeOf(a, card.id);
  await writeFile(path.join(worktreeA, "feature.txt"), "committed on a\n");
  await git("git", ["-C", worktreeA, "add", "feature.txt"]);
  await git("git", ["-C", worktreeA, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "work on a"]);
  await writeFile(path.join(worktreeA, "README.md"), "fixture\nchanged, not committed\n");
  await writeFile(path.join(worktreeA, "scratch.txt"), "untracked\n");
  // And what git ignores, which is this machine's own.
  await writeFile(path.join(a.repo, ".git", "info", "exclude"), "local.env\ndeps/\n");
  await writeFile(path.join(worktreeA, "local.env"), "KEY=a\n");
  await mkdir(path.join(worktreeA, "deps", "pkg"), { recursive: true });
  await writeFile(path.join(worktreeA, "deps", "pkg", "index.js"), "installed on a\n");
  const [cardA] = await a.ctx.db.select().from(features).where(eq(features.id, card.id));
  const branch = cardA!.branchName!;
  const headA = await head(a.repo, branch);
  const statusA = await status(worktreeA);
  assert.deepEqual(statusA, [" M README.md", "?? scratch.txt"]);
  const before = await transcript(a, card.id);

  const { archive } = await move(a, b, card.id);

  // The transcript, branch and uncommitted work are on b exactly as they were.
  const onB = await transcript(b, card.id);
  assert.deepEqual(onB, before, "the transcript is identical, ids included");
  assert.equal(await head(b.repo, branch), headA, "the branch is at the same commit");
  const worktreeB = await worktreeOf(b, card.id);
  assert.deepEqual(await status(worktreeB), statusA, "the change is still uncommitted and the new file untracked");
  assert.equal(await readFile(path.join(worktreeB, "README.md"), "utf8"), "fixture\nchanged, not committed\n");
  assert.equal(await readFile(path.join(worktreeB, "scratch.txt"), "utf8"), "untracked\n");
  const artifacts = await b.ctx.db.select().from(runArtifacts).where(eq(runArtifacts.runId, firstRun));
  const shot = artifacts.find((r) => r.path === "artifacts/fake-shot.png");
  assert.ok(shot?.storageKey, "the binary artifact traveled");
  assert.equal((await b.ctx.artifacts.get(shot.storageKey))?.toString(), "not-really-a-png");

  // The same archive again is a no-op.
  const again = await b.app.request("/api/handoff/import", { method: "POST", body: archive });
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as { alreadyHere: boolean }).alreadyHere, true);
  assert.deepEqual(await transcript(b, card.id), before, "nothing was written twice");

  // a now holds a pointer, which refuses work and names where the card went.
  const refused = await post(a, "/api/runs", { featureId: card.id, agentProfileId: profile.id, prompt: "still here?" });
  assert.equal(refused.status, 409);
  const refusal = (await refused.json()) as { error: string; code: string };
  assert.equal(refusal.code, "CARD_MOVED");
  assert.match(refusal.error, /moved to b/);
  const message = await post(a, `/api/features/${card.id}/message`, { text: "hello?" });
  assert.equal(message.status, 409, "a message is refused too");

  // b carries on. No session record traveled for the fake agent, so the
  // run starts fresh with the conversation so far.
  const profileB = await fakeProfile(b);
  await runToEnd(b, card.id, profileB, "what was the word?");
  const prompt = await readFile(path.join(path.dirname(worktreeB), "fake-prompt.txt"), "utf8");
  assert.match(prompt, /PELICAN/, "the fresh session is handed the conversation");
  assert.match(prompt, /what was the word\?/);

  // Back to a, with new uncommitted work from b.
  await writeFile(path.join(worktreeB, "README.md"), "fixture\nchanged on b\n");
  await writeFile(path.join(worktreeB, "from-b.txt"), "untracked on b\n");
  const headB = await head(b.repo, branch);
  const statusB = await status(worktreeB);
  const beforeBack = await transcript(b, card.id);
  await move(b, a, card.id);

  assert.deepEqual(await transcript(a, card.id), beforeBack, "a has every run, b's included");
  assert.equal(await head(a.repo, branch), headB, "a's branch moved to b's commit");
  const worktreeBack = await worktreeOf(a, card.id);
  assert.deepEqual(await status(worktreeBack), statusB);
  assert.equal(await readFile(path.join(worktreeBack, "from-b.txt"), "utf8"), "untracked on b\n");
  assert.equal(await readFile(path.join(worktreeBack, "local.env"), "utf8"), "KEY=a\n", "a's ignored files are still there when the card comes back");
  assert.equal(await readFile(path.join(worktreeBack, "deps", "pkg", "index.js"), "utf8"), "installed on a\n");
  assert.equal(await readFile(path.join(worktreeB, "local.env"), "utf8").catch(() => null), null, "and never went to b");
  const [back] = await a.ctx.db.select().from(features).where(eq(features.id, card.id));
  assert.equal(back!.movedTo, null, "a's pointer was replaced by the card");
  const [pointer] = await b.ctx.db.select().from(features).where(eq(features.id, card.id));
  assert.equal(pointer!.movedTo, "a", "b holds the pointer now");

  // And out again: the round trip leaves nothing that blocks a second move.
  await runToEnd(a, card.id, profile.id, "one more on a");
  await move(a, b, card.id);
  assert.equal(await head(b.repo, branch), await head(a.repo, branch));
  await move(b, a, card.id);
});

test("a failed import leaves the source usable once the move is cancelled", { timeout: 120_000 }, async () => {
  const [project] = await a.ctx.db.select({ id: features.projectId }).from(features).limit(1);
  const card = await json<{ id: string }>(await post(a, "/api/features", { projectId: project!.id, title: "Stay", description: "x" }));
  await json(await post(a, `/api/features/${card.id}/advance`, {}));
  const profile = await fakeProfile(a);
  await runToEnd(a, card.id, profile, "first");

  const worktree = await worktreeOf(a, card.id);
  await writeFile(path.join(worktree, ".gitignore"), "secret.env\n");
  await writeFile(path.join(worktree, "secret.env"), "KEY=1\n");

  const plan = await json<Record<string, unknown>>(await a.app.request(`/api/features/${card.id}/handoff`));
  const check = await json<{ fullBundle: string[]; items: { status: string; message: string }[] }>(await post(b, "/api/handoff/check", { plan, source: "a" }));
  assert.ok(
    check.items.some((i) => i.status === "warning" && i.message === "Files git ignores (secret.env) stay on a."),
    `the check names what stays behind: ${JSON.stringify(check.items)}`,
  );

  const elsewhere = { ...plan, repositories: (plan.repositories as { key: string }[]).map((r) => ({ ...r, key: "example.test/none/none" })) };
  const missing = await json<{ ok: boolean; projectMissing: boolean; projectId: string | null }>(await post(b, "/api/handoff/check", { plan: elsewhere, source: "a" }));
  assert.deepEqual(
    { ok: missing.ok, projectMissing: missing.projectMissing, projectId: missing.projectId },
    { ok: true, projectMissing: true, projectId: null },
    "a machine without the project says to clone it first, and does not refuse",
  );
  const handoffId = randomUUID();
  const exported = await post(a, `/api/features/${card.id}/handoff/export`, { handoffId, destination: "b", fullBundle: check.fullBundle });
  const archive = Buffer.from(await exported.arrayBuffer());

  // While the move is under way a refuses work on the card.
  const busy = await post(a, "/api/runs", { featureId: card.id, agentProfileId: profile, prompt: "now?" });
  assert.equal(busy.status, 409);
  assert.equal(((await busy.json()) as { code: string }).code, "CARD_MOVING");

  const removed = await a.app.request(`/api/features/${card.id}`, { method: "DELETE" });
  assert.equal(removed.status, 409, "a card in flight cannot be deleted");
  assert.equal(((await removed.json()) as { code: string }).code, "CARD_MOVING");
  const linked = await post(a, `/api/features/${card.id}/link-pr`, { prNumber: 7 });
  assert.equal(linked.status, 409, "nor relinked");

  const cut = await b.app.request("/api/handoff/import", { method: "POST", body: archive.subarray(0, archive.length - 40) });
  assert.equal(cut.status, 400, "a cut archive is refused");
  const [none] = await b.ctx.db.select().from(features).where(eq(features.id, card.id));
  assert.equal(none, undefined, "nothing of it was written on b");

  await json(await post(a, `/api/features/${card.id}/handoff/cancel`, { handoffId }));
  const [cardA] = await a.ctx.db.select().from(features).where(and(eq(features.id, card.id)));
  assert.equal(cardA!.movingSince, null);
  assert.equal(cardA!.movedTo, null);
  await runToEnd(a, card.id, profile, "still mine");

  const late = await post(a, `/api/features/${card.id}/handoff/complete`, { handoffId, destination: "b" });
  assert.equal(late.status, 409, "a cancelled move cannot be completed");
  const [still] = await a.ctx.db.select().from(features).where(eq(features.id, card.id));
  assert.equal(still!.movedTo, null);
});

test("a move whose lock lapsed does not take a card that was used again", { timeout: 120_000 }, async () => {
  const [project] = await a.ctx.db.select({ id: features.projectId }).from(features).limit(1);
  const card = await json<{ id: string }>(await post(a, "/api/features", { projectId: project!.id, title: "Lapse", description: "x" }));
  await json(await post(a, `/api/features/${card.id}/advance`, {}));
  const profile = await fakeProfile(a);
  await runToEnd(a, card.id, profile, "first");

  const handoffId = randomUUID();
  const exported = await post(a, `/api/features/${card.id}/handoff/export`, { handoffId, destination: "b", fullBundle: [] });
  await exported.arrayBuffer();
  await json(await post(a, `/api/features/${card.id}/handoff/keep`, { handoffId }));

  await a.ctx.db.update(features).set({ movingSince: new Date(Date.now() - 11 * 60_000) }).where(eq(features.id, card.id));
  const kept = await post(a, `/api/features/${card.id}/handoff/keep`, { handoffId });
  assert.equal(kept.status, 409, "a lapsed lock is not taken back");
  await runToEnd(a, card.id, profile, "used again");

  const done = await post(a, `/api/features/${card.id}/handoff/complete`, { handoffId, destination: "b" });
  assert.equal(done.status, 409);
  assert.equal(((await done.json()) as { code: string }).code, "HANDOFF_STALE");
  const [cardA] = await a.ctx.db.select().from(features).where(eq(features.id, card.id));
  assert.equal(cardA!.movedTo, null);
  assert.equal(cardA!.movingSince, null);
});
