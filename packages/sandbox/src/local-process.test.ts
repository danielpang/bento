import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LocalProcessDriver } from "./local-process.js";
import { collectExec, isExecTimeout } from "./driver.js";

test("local driver streams stdout and exit code", async () => {
  const driver = new LocalProcessDriver();
  const handle = await driver.provision({
    projectId: "p1",
    workspaceKey: "f1",
    hostWorkspacePath: tmpdir(),
  });
  const result = await collectExec(driver.exec(handle, ["sh", "-c", "echo hello; echo err >&2; exit 3"]));
  assert.equal(result.stdout.trim(), "hello");
  assert.equal(result.stderr.trim(), "err");
  assert.equal(result.exitCode, 3);
});

test("local driver reports missing binary as exit 127", async () => {
  const driver = new LocalProcessDriver();
  const handle = await driver.provision({
    projectId: "p1",
    workspaceKey: "f2",
    hostWorkspacePath: tmpdir(),
  });
  const result = await collectExec(driver.exec(handle, ["definitely-not-a-real-binary-xyz"]));
  assert.equal(result.exitCode, 127);
});

/**
 * The server tells a run limit from any other death by the driver's
 * timeout line in the stream. A local process killed without one read
 * as "stopped before reporting a result".
 */
test("local driver names a timeout in the stream it kills", async () => {
  const driver = new LocalProcessDriver();
  const handle = await driver.provision({
    projectId: "p1",
    workspaceKey: "f3",
    hostWorkspacePath: tmpdir(),
  });
  const result = await collectExec(driver.exec(handle, ["sleep", "5"], { timeoutMs: 100 }));
  assert.ok(isExecTimeout(result.stderr), result.stderr);
  assert.notEqual(result.exitCode, 0);
});

test("local driver finds a tool on the PATH it spawns with, and only there", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bento-tools-"));
  await writeFile(join(dir, "fake-agent-cli"), "#!/bin/sh\nexit 0\n");
  await chmod(join(dir, "fake-agent-cli"), 0o755);
  await writeFile(join(dir, "not-executable-cli"), "plain text");
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ""}`;
  try {
    const found = await new LocalProcessDriver().checkTools(["fake-agent-cli", "not-executable-cli", "definitely-not-a-real-binary-xyz", "sh"]);
    assert.deepEqual(found, {
      "fake-agent-cli": true,
      "not-executable-cli": false,
      "definitely-not-a-real-binary-xyz": false,
      sh: true,
    });
  } finally {
    process.env.PATH = before;
  }
});
