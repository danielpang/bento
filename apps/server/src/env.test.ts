import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEnv, logExportTarget, modelProxyEnabled, parseOtlpHeaders } from "./env.js";

test("logExportTarget is null without an OTLP endpoint", () => {
  assert.equal(logExportTarget(loadEnv({})), null);
});

test("OTEL_EXPORTER_OTLP_ENDPOINT gets the logs path appended", () => {
  const target = logExportTarget(
    loadEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc, x-scope-orgid=tenant%2C1",
    }),
  );
  assert.deepEqual(target, {
    destination: "otlp",
    url: "http://collector:4318/v1/logs",
    headers: { "x-api-key": "abc", "x-scope-orgid": "tenant,1" },
  });
});

test("the logs specific endpoint is used as written", () => {
  const target = logExportTarget(
    loadEnv({
      BENTO_MODE: "local",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://logs.example.com/otlp/logs",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Basic%20abc,shared=general",
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: "shared=logs",
    }),
  );
  assert.deepEqual(target, {
    destination: "otlp",
    url: "https://logs.example.com/otlp/logs",
    headers: { authorization: "Basic abc", shared: "logs" },
  });
});

test("parseOtlpHeaders tolerates blanks, stray commas, and a bare percent", () => {
  assert.deepEqual(parseOtlpHeaders(undefined), {});
  assert.deepEqual(parseOtlpHeaders(" , novalue , =nokey , k = v , "), { k: "v" });
  assert.deepEqual(parseOtlpHeaders("token=100%"), { token: "100%" });
});

test("the model proxy is on in local mode unless BENTO_MODEL_PROXY is false", () => {
  assert.equal(modelProxyEnabled(loadEnv({ BENTO_MODE: "local" })), true, "on by default");
  assert.equal(modelProxyEnabled(loadEnv({ BENTO_MODE: "local", BENTO_MODEL_PROXY: "true" })), true);
  assert.equal(modelProxyEnabled(loadEnv({ BENTO_MODE: "local", BENTO_MODEL_PROXY: "" })), true, "empty reads as unset");
  assert.equal(modelProxyEnabled(loadEnv({ BENTO_MODE: "local", BENTO_MODEL_PROXY: "false" })), false);
  assert.throws(() => loadEnv({ BENTO_MODE: "local", BENTO_MODEL_PROXY: "off" }), "a value it does not know is refused");
});
