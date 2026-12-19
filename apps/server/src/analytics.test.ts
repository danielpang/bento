import { test } from "node:test";
import assert from "node:assert/strict";
import { createAnalytics, captureJobErrors, captureQuietly, type Analytics } from "./analytics.js";
import { loadEnv } from "./env.js";

/** A key-shaped token and an unroutable host, so nothing ever sends. */
const FAKE_ENV = {
  BENTO_MODE: "multi",
  POSTHOG_API_KEY: "phc_test_key_never_sent_anywhere",
  POSTHOG_HOST: "http://127.0.0.1:1",
};

test("no key means no analytics, quietly", () => {
  assert.equal(createAnalytics(loadEnv({})), null);
  assert.equal(createAnalytics(loadEnv({ BENTO_MODE: "multi" })), null);
});

test("local mode never constructs a client, even with a leftover key", () => {
  assert.equal(
    createAnalytics(loadEnv({ BENTO_MODE: "local", POSTHOG_API_KEY: "phc_leftover_from_hosted" })),
    null,
  );
});

test("capture and captureException accept every identity shape without throwing", async () => {
  const analytics = createAnalytics(loadEnv(FAKE_ENV));
  assert.ok(analytics);
  // A user, an organization fallback, and the bare server fallback.
  analytics.capture({ event: "test event", userId: "user-1", organizationId: "org-1" });
  analytics.capture({ event: "test event", organizationId: "org-1" });
  analytics.capture({ event: "test event" });
  analytics.captureException(new Error("boom"), "user-1", "org-1", { path: "/x" });
  analytics.captureException("a string, not an Error");
  await analytics.shutdown();
});

test("shutdown removes the exception listeners autocapture installed", async () => {
  const exceptionsBefore = process.listeners("uncaughtException").length;
  const rejectionsBefore = process.listeners("unhandledRejection").length;
  const analytics = createAnalytics(loadEnv(FAKE_ENV));
  assert.ok(analytics);
  await analytics.shutdown();
  // Leaked listeners accumulate across the embedded TUI's restarts, each
  // another handler racing to exit the process on a crash.
  assert.equal(process.listeners("uncaughtException").length, exceptionsBefore);
  assert.equal(process.listeners("unhandledRejection").length, rejectionsBefore);
});

test("shutdown returns promptly when PostHog is unreachable", async () => {
  const analytics = createAnalytics(loadEnv(FAKE_ENV));
  assert.ok(analytics);
  analytics.capture({ event: "queued but never deliverable" });
  const began = Date.now();
  await analytics.shutdown();
  // The flush must give up well inside the process's ten second shutdown
  // deadline, not spend the SDK's default thirty.
  assert.ok(Date.now() - began < 8000, "shutdown must not wait out the SDK's 30s default");
});

test("captureJobErrors reports the failure and still rethrows", async () => {
  const captured: Array<{ error: unknown; properties?: Record<string, unknown> }> = [];
  const analytics: Analytics = {
    capture: () => {},
    captureException: (error, _userId, _organizationId, properties) => {
      captured.push({ error, ...(properties ? { properties } : {}) });
    },
    shutdown: async () => {},
  };
  const wrapped = captureJobErrors(analytics, "test.queue", async () => {
    throw new Error("job failed");
  });
  await assert.rejects(wrapped(), /job failed/);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.properties?.queue, "test.queue");
});

test("captureQuietly never throws into the caller", () => {
  captureQuietly(null, { event: "test event" });
  captureQuietly(
    {
      capture: () => {
        throw new Error("posthog down");
      },
      captureException: () => {},
      shutdown: async () => {},
    },
    { event: "test event", userId: "user-1" },
  );
});

test("captureJobErrors without analytics is a plain passthrough", async () => {
  let ran = false;
  await captureJobErrors(undefined, "test.queue", async () => {
    ran = true;
  })();
  assert.ok(ran);
});

test("a feature flag is asked with the person properties it is evaluated on", async () => {
  const { createServer } = await import("node:http");
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      asked.push({ path: req.url ?? "", body });
      const email = (body.person_properties as { email?: string } | undefined)?.email;
      const enabled = email === "in@bento.test";
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          featureFlags: { "hosted-swarms": enabled },
          flags: { "hosted-swarms": { key: "hosted-swarms", enabled, variant: null, reason: {}, metadata: { id: 1, version: 1 } } },
          errorsWhileComputingFlags: false,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const analytics = createAnalytics(loadEnv({ ...FAKE_ENV, POSTHOG_HOST: `http://127.0.0.1:${port}` }))!;
  try {
    assert.equal(await analytics.isFeatureEnabled!("hosted-swarms", "u1", { email: "in@bento.test" }), true);
    assert.equal(await analytics.isFeatureEnabled!("hosted-swarms", "u2", { email: "out@bento.test" }), false);
    const flagCalls = asked.filter((call) => call.path.startsWith("/flags"));
    assert.ok(flagCalls.length >= 2, `the SDK asked ${asked.map((call) => call.path).join(", ")}`);
    assert.deepEqual(flagCalls[0]!.body.person_properties, { email: "in@bento.test" });
  } finally {
    await analytics.shutdown();
    server.close();
  }
});
