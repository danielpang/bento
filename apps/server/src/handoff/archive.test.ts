import { test } from "node:test";
import assert from "node:assert/strict";
import { HANDOFF_MAGIC, headerLine, type EntryHeader, type HandoffRows, type Manifest } from "./archive.js";
import { readArchive } from "./import.js";

const CARD = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const STAGE = "44444444-4444-4444-8444-444444444444";
const PROFILE = "55555555-5555-4555-8555-555555555555";
const HANDOFF = "66666666-6666-4666-8666-666666666666";
const ARTIFACT = "77777777-7777-4777-8777-777777777777";
const SHA = "a".repeat(40);
const NOW = "2026-12-17T00:00:00.000Z";

function manifest(): Manifest {
  return {
    format: 1,
    handoffId: HANDOFF,
    featureId: CARD,
    createdAt: NOW,
    source: { version: null, migrations: 90, label: "mac" },
    repositories: [{ name: "app", key: "github.com/acme/app", branch: "bento/card", head: SHA, work: "b".repeat(40), base: SHA, dirtyFiles: 1 }],
    profiles: [{ id: PROFILE, name: "Fake", cli: "fake", model: "fake-1", skill: null, permissionPreset: "sandboxed-full", extraArgs: [] }],
    stages: [{ id: STAGE, name: "Build", slug: "build" }],
    sessions: [],
    artifacts: [],
  };
}

function rows(): HandoffRows {
  return {
    feature: {
      id: CARD, title: "Card", description: "", status: "backlog", currentStageId: null, boardPosition: "0",
      branchName: "bento/card", prNumber: null, pushedHeads: {}, parentId: null, standalone: true, kind: "card",
      createdAt: NOW, updatedAt: NOW,
    },
    runs: [{
      id: RUN, featureId: CARD, stageId: STAGE, agentProfileId: PROFILE, sandboxProvider: null, startedBy: "local",
      status: "succeeded", prompt: "hi", type: "pipeline", role: "stage", executor: "server", cliSessionId: "fake-session-1",
      liveSession: false, exitCode: 0, costUsd: "0.01", costTier: "measured", inputTokens: null, outputTokens: null,
      pricePerMtok: null, sharedAgentAuth: false, numTurns: 1, error: null, queuedAt: NOW, startedAt: NOW,
      agentStartedAt: NOW, endedAt: NOW, billable: true,
    }],
    runEvents: [{ runId: RUN, seq: 0, ts: NOW, type: "message", payload: { type: "message", role: "assistant", text: "hi" } }],
    messages: [],
    questions: [],
    artifacts: [],
    featureEvents: [],
    pullRequests: [],
    pullRequestUpdates: [],
    gateChecks: [],
  };
}

type Part = { header: EntryHeader | Record<string, unknown>; body?: Uint8Array | string };

function archive(parts: Part[], magic = HANDOFF_MAGIC): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [enc.encode(magic)];
  for (const part of parts) {
    chunks.push(headerLine(part.header as EntryHeader));
    if (part.body !== undefined) chunks.push(typeof part.body === "string" ? enc.encode(part.body) : part.body);
  }
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function standard(m: unknown = manifest(), r: unknown = rows(), extra: Part[] = [], bundle = "BUNDLE"): Part[] {
  const mj = JSON.stringify(m);
  const rj = JSON.stringify(r);
  return [
    { header: { name: "manifest", size: Buffer.byteLength(mj) }, body: mj },
    { header: { name: "rows", size: Buffer.byteLength(rj) }, body: rj },
    { header: { name: "bundle", repository: "app", size: bundle.length }, body: bundle },
    ...extra,
    { header: { name: "end" } },
  ];
}

async function refused(parts: Part[], pattern: RegExp, magic?: string) {
  await assert.rejects(readArchive(archive(parts, magic)), (err: Error) => {
    assert.equal(err.name, "HandoffRefused", err.message);
    assert.match(err.message, pattern);
    return true;
  });
}

test("a well formed archive is read", async () => {
  const staged = await readArchive(archive(standard()));
  assert.equal(staged.manifest.featureId, CARD);
  assert.equal(staged.bundles.size, 1);
});

test("something that is not an archive is refused", async () => {
  await refused(standard(), /not a Bento handoff/, "GIT BUNDLE\n");
});

test("rows of another card mixed in are refused", async () => {
  const r = rows();
  r.runs.push({ ...r.runs[0]!, id: OTHER, featureId: OTHER });
  await refused(standard(manifest(), r), /another card/);
  const m = rows();
  m.messages.push({ id: OTHER, featureId: OTHER, text: "x", userId: null, source: "person", status: "queued", runId: null, createdAt: NOW, sentAt: null, deliveredAt: null });
  await refused(standard(manifest(), m), /another card/);
  const e = rows();
  e.runEvents.push({ runId: OTHER, seq: 1, ts: NOW, type: "message", payload: {} });
  await refused(standard(manifest(), e), /another card/);
  const wrongCard = rows();
  wrongCard.feature.id = OTHER;
  await refused(standard(manifest(), wrongCard), /does not match/);
});

test("names that could reach outside are refused", async () => {
  await refused(standard(manifest(), rows(), [], "x").map((p, i) => (i === 2 ? { header: { name: "bundle", repository: "../../etc", size: 1 }, body: "x" } : p)), /does not accept/);
  await refused([...standard().slice(0, 2), { header: { name: "session", sessionId: "../../.ssh/id_rsa", size: 1 }, body: "x" }, { header: { name: "end" } }], /does not accept/);
  await refused([...standard().slice(0, 2), { header: { name: "artifact", id: "../x", size: 1 }, body: "x" }, { header: { name: "end" } }], /does not accept/);
  const m = manifest();
  m.repositories[0]!.name = "../app";
  await refused(standard(m), /manifest is not valid/);
  const b = manifest();
  b.repositories[0]!.branch = "--upload-pack=evil";
  await refused(standard(b), /manifest is not valid/);
  const r = rows();
  r.feature.branchName = "bento/../../x";
  await refused(standard(manifest(), r), /rows is not valid/);
  const s = rows();
  s.runs[0]!.cliSessionId = "a/../../b";
  await refused(standard(manifest(), s), /rows is not valid/);
});

test("oversized fields and entries are refused", async () => {
  const r = rows();
  r.feature.title = "x".repeat(5000);
  await refused(standard(manifest(), r), /rows is not valid/);
  await refused([{ header: { name: "manifest", size: 2 * 1024 * 1024 }, body: "{}" }], /does not accept/);
  await refused([{ header: { name: "x".repeat(5000) } }], /too long/);
});

test("unknown tables and entries are refused", async () => {
  const r = { ...rows(), secrets: [{ name: "OPENAI_API_KEY", value: "sk-x" }] };
  await refused(standard(manifest(), r), /rows is not valid/);
  await refused([...standard().slice(0, 3), { header: { name: "secrets", size: 1 }, body: "x" }, { header: { name: "end" } }], /does not accept/);
  const m = { ...manifest(), mcpCredentials: [] };
  await refused(standard(m), /manifest is not valid/);
});

test("a bundle, artifact or session the manifest does not list is refused, and a missing one too", async () => {
  await refused([...standard().slice(0, 3), { header: { name: "bundle", repository: "other", size: 1 }, body: "x" }, { header: { name: "end" } }], /does not list/);
  await refused([...standard().slice(0, 3), { header: { name: "artifact", id: ARTIFACT, size: 1 }, body: "x" }, { header: { name: "end" } }], /does not list/);
  await refused([...standard().slice(0, 2), { header: { name: "end" } }], /missing/);
  const m = manifest();
  m.sessions.push({ sessionId: "nobody-used-this", cli: "claude-code", cwd: "/x" });
  await refused(standard(m), /session no run/);
});

test("a truncated archive or bytes past its end are refused", async () => {
  const parts = standard();
  await refused(parts.slice(0, 3), /ended early/);
  await refused([...parts, { header: { name: "end" } }], /after its end/);
  await refused([...parts.slice(0, 2), { header: { name: "bundle", repository: "app", size: 100 }, body: "short" }], /ended early/);
});

test("a run that names a stage or agent the manifest does not list is refused", async () => {
  const r = rows();
  r.runs[0]!.stageId = OTHER;
  await refused(standard(manifest(), r), /stage the manifest/);
  const p = rows();
  p.runs[0]!.agentProfileId = OTHER;
  await refused(standard(manifest(), p), /agent the manifest/);
  const active = rows() as unknown as { runs: { status: string }[] };
  active.runs[0]!.status = "running";
  await refused(standard(manifest(), active), /rows is not valid/);
});

const SESSION = "88888888-8888-4888-8888-888888888888";
const THREAD = "99999999-9999-4999-8999-999999999999";
const THREAD_RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function workstream() {
  const chat = rows();
  const thread = rows();
  thread.feature.id = THREAD;
  thread.feature.branchName = "bento/thread";
  thread.runs[0]!.id = THREAD_RUN;
  thread.runs[0]!.featureId = THREAD;
  thread.runEvents[0]!.runId = THREAD_RUN;
  const m = {
    ...manifest(),
    format: 2,
    kind: "workstream",
    sessionId: SESSION,
    cards: [CARD, THREAD],
    repositories: [
      {
        name: "app",
        key: "github.com/acme/app",
        bases: [SHA],
        branches: [
          { featureId: CARD, branch: "bento/card", head: SHA, work: "b".repeat(40), dirtyFiles: 0 },
          { featureId: THREAD, branch: "bento/thread", head: SHA, work: "c".repeat(40), dirtyFiles: 1 },
        ],
      },
    ],
    files: [],
  };
  const r = {
    session: { id: SESSION, featureId: CARD, coordinatorProfileId: PROFILE, unattendedTurns: 0, sessionSince: NOW, summary: null, summaryAt: null, createdAt: NOW, updatedAt: NOW },
    project: { goal: null, links: [], instructions: null, memory: null, threadProfileId: null, maxThreads: 10 },
    cards: [
      { ...chat, feature: { ...chat.feature, kind: "coordinator", thread: false, projectSessionId: null, coordinatorTold: { event: null } }, messages: [] },
      {
        ...thread,
        feature: { ...thread.feature, kind: "card", thread: true, projectSessionId: SESSION, coordinatorTold: { event: { runId: THREAD_RUN, seq: 0 } } },
        messages: [],
      },
    ],
  };
  return { m, r };
}

test("a workstream archive reads whole", async () => {
  const { m, r } = workstream();
  const { readAnyArchive } = await import("./import.js");
  const read = await readAnyArchive(archive(standard(m, r)));
  assert.equal(read.kind, "workstream");
});

test("a workstream archive is refused by the card reader", async () => {
  const { m, r } = workstream();
  await assert.rejects(readArchive(archive(standard(m, r))), /holds a workstream/);
});

test("a workstream archive may not carry a card of another chat", async () => {
  const { m, r } = workstream();
  r.cards[1]!.feature.projectSessionId = OTHER;
  const { readAnyArchive } = await import("./import.js");
  await assert.rejects(readAnyArchive(archive(standard(m, r))), /another workstream/);
});

test("a thread's report must name a line it carries", async () => {
  const { m, r } = workstream();
  r.cards[1]!.feature.coordinatorTold = { event: { runId: THREAD_RUN, seq: 7 } };
  const { readAnyArchive } = await import("./import.js");
  await assert.rejects(readAnyArchive(archive(standard(m, r))), /does not hold/);
});

test("an archive in a newer format is refused in words", async () => {
  const { m, r } = workstream();
  const { readAnyArchive } = await import("./import.js");
  await assert.rejects(readAnyArchive(archive(standard({ ...m, format: 3 }, r))), /format this machine does not read/);
});
