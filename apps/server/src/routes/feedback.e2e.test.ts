import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import pg from "pg";
import { createDb, createPool, runMigrations, type Db } from "@bento/db";
import type { AppContext } from "../context.js";
import { loadEnv } from "../env.js";
import { actorMiddleware } from "../middleware/actor.js";
import { FEEDBACK_REPOSITORY, feedbackRoutes, type FeedbackResult } from "./feedback.js";

const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "feedback_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let pool: ReturnType<typeof createPool>;
let db: Db;
const realFetch = globalThis.fetch;
let calls: { url: string; init?: RequestInit }[] = [];
let answer: () => Response = () => new Response("{}", { status: 500 });

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);
  pool = createPool(testUrl);
  db = createDb(pool);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return answer();
  }) as typeof fetch;
});

afterEach(() => {
  calls = [];
});

after(async () => {
  globalThis.fetch = realFetch;
  await pool?.end();
});

function app(env: Record<string, string>) {
  const ctx = {
    env: loadEnv({ BENTO_MODE: "local", ...env }),
    db,
    userId: "local",
    secretBox: { decrypt: (s: string) => s },
  } as unknown as AppContext;
  return new Hono().use("*", actorMiddleware(ctx)).route("/api/feedback", feedbackRoutes(ctx));
}

async function send(a: Hono, body: unknown): Promise<{ status: number; json: FeedbackResult }> {
  const res = await a.request("/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as FeedbackResult };
}

const bug = { kind: "bug", title: "Board freezes", details: "It froze.", app: "Bento Native 1.2.3", os: "macOS 15.2" };

test("files the issue with the local token, labelled and signed with the app and system", async () => {
  answer = () => new Response(JSON.stringify({ number: 412, html_url: "https://github.com/x/412" }), { status: 201 });
  const { status, json } = await send(app({ GITHUB_TOKEN: "ghp_local" }), bug);
  assert.equal(status, 200);
  assert.deepEqual(json, { created: true, number: 412, url: "https://github.com/x/412" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `https://api.github.com/repos/${FEEDBACK_REPOSITORY}/issues`);
  assert.equal((calls[0]!.init!.headers as Record<string, string>).authorization, "Bearer ghp_local");
  const sent = JSON.parse(String(calls[0]!.init!.body));
  assert.equal(sent.title, "Board freezes");
  assert.deepEqual(sent.labels, ["bug"]);
  assert.match(sent.body, /^It froze\.\n\n---\nSent from Bento Native 1\.2\.3 on macOS 15\.2\.$/);
});

test("without a token, answers GitHub's prefilled page and calls nothing", async () => {
  const { json } = await send(app({}), { ...bug, kind: "idea" });
  assert.equal(json.created, false);
  assert.equal(calls.length, 0);
  const url = new URL(json.url);
  assert.equal(url.pathname, `/${FEEDBACK_REPOSITORY}/issues/new`);
  assert.equal(url.searchParams.get("template"), "feedback.md");
  assert.equal(url.searchParams.get("title"), "Board freezes");
  assert.equal(url.searchParams.get("labels"), "enhancement");
  assert.match(url.searchParams.get("body") ?? "", /Sent from Bento Native/);
});

test("a token GitHub refuses falls back to the prefilled page", async () => {
  answer = () => new Response("{}", { status: 403 });
  const { json } = await send(app({ GITHUB_TOKEN: "ghp_narrow" }), bug);
  assert.deepEqual([json.created, !json.created && json.reason], [false, "refused"]);
});

test("refuses feedback with no title", async () => {
  const res = await app({}).request("/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...bug, title: "  " }),
  });
  assert.equal(res.status, 400);
});
