import { test } from "node:test";
import assert from "node:assert/strict";
import { startLogExport } from "./log-export.js";
import { loadEnv } from "./env.js";

/** An unroutable host, so flushes fail fast and nothing ever sends. */
const FAKE_ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1" };

test("no endpoint means no export and an untouched console", () => {
  const before = console.log;
  assert.equal(startLogExport(loadEnv({})), null);
  assert.equal(console.log, before);
});

test("an OTLP endpoint starts the export", async () => {
  const before = console.log;
  const logExport = startLogExport(
    loadEnv({ BENTO_MODE: "local", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1" }),
  );
  assert.ok(logExport);
  assert.equal(logExport.destination, "otlp");
  assert.equal(logExport.url, "http://127.0.0.1:1/v1/logs");
  assert.notEqual(console.log, before);
  await logExport.stop();
  assert.equal(console.log, before);
});

test("stop restores the exact console functions, aliasing included", async () => {
  const originals = {
    debug: console.debug,
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const logExport = startLogExport(loadEnv(FAKE_ENV));
  assert.ok(logExport);
  assert.notEqual(console.log, originals.log, "console must be wrapped while the export is live");
  await logExport.stop();
  // Identity, not equivalence: a bound copy would break anything that
  // compares console methods.
  assert.equal(console.debug, originals.debug);
  assert.equal(console.log, originals.log);
  assert.equal(console.info, originals.info);
  assert.equal(console.warn, originals.warn);
  assert.equal(console.error, originals.error);
});

test("a second start while one is live is refused, not stacked", async () => {
  const logExport = startLogExport(loadEnv(FAKE_ENV));
  assert.ok(logExport);
  // Nested wrappers cannot be restored safely, so the second caller gets
  // nothing.
  assert.equal(startLogExport(loadEnv(FAKE_ENV)), null);
  await logExport.stop();
  const again = startLogExport(loadEnv(FAKE_ENV));
  assert.ok(again);
  await again.stop();
});

test("stop leaves a wrapper installed on top of ours alone", async () => {
  const original = console.warn;
  const logExport = startLogExport(loadEnv(FAKE_ENV));
  assert.ok(logExport);
  // Something else patches console afterwards, as a library or test harness
  // would.
  const foreign = (...args: unknown[]) => {
    void args;
  };
  console.warn = foreign;
  await logExport.stop();
  assert.equal(console.warn, foreign, "stop must not tear off somebody else's wrapper");
  console.warn = original;
});

test("stop returns promptly when the OTLP endpoint is unreachable", async () => {
  const logExport = startLogExport(loadEnv(FAKE_ENV));
  assert.ok(logExport);
  console.info("one buffered record");
  const began = Date.now();
  await logExport.stop();
  assert.ok(Date.now() - began < 8000, "stop must stay inside the process's shutdown deadline");
});
