import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureStateKey, STATE_KEY_FILE } from "./state-key.js";

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bento-sidecar-key-"));
}

test("makes a key once, owner only, and returns the same key after", async () => {
  const dir = scratch();
  try {
    const first = await ensureStateKey(dir);
    assert.ok(first.length >= 32);
    const file = path.join(dir, STATE_KEY_FILE);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(await ensureStateKey(dir), first);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("replaces a key too short to sign with, and tightens a loose file", async () => {
  const dir = scratch();
  try {
    const file = path.join(dir, STATE_KEY_FILE);
    fs.writeFileSync(file, "short\n", { mode: 0o644 });
    const key = await ensureStateKey(dir);
    assert.notEqual(key, "short");
    assert.ok(key.length >= 32);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    fs.chmodSync(file, 0o644);
    assert.equal(await ensureStateKey(dir), key);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
