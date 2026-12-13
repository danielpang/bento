import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { reservePort } from "./reserve.js";

test("a request before the app takes the port is answered as starting, not left open", async () => {
  const http = await reservePort(0);
  try {
    const { port } = http.address() as AddressInfo;
    const early = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(early.status, 503);
    assert.deepEqual(await early.json(), { ok: false, starting: true });

    http.on("request", (_req, res) => res.end("ready"));
    const late = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(late.status, 200);
    assert.equal(await late.text(), "ready");
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

test("a taken port falls back to a free one", async () => {
  const first = await reservePort(0);
  const { port } = first.address() as AddressInfo;
  const second = await reservePort(port);
  try {
    assert.notEqual((second.address() as AddressInfo).port, port);
  } finally {
    await new Promise<void>((resolve) => second.close(() => resolve()));
    await new Promise<void>((resolve) => first.close(() => resolve()));
  }
});
