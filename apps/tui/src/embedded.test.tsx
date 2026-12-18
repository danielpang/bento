import assert from "node:assert/strict";
import { test } from "node:test";
import { servePlan } from "./embedded.js";

const base = { sandbox: "docker" as const, sandboxChosen: false, dataDir: "/d" };

test("serve on a machine with no Docker keeps its own database and runs agents as processes", () => {
  assert.deepEqual(servePlan(base, false, false), { database: "own", sandbox: "local-process" });
});

test("serve with Docker keeps the container database and the Docker sandbox", () => {
  assert.deepEqual(servePlan(base, true, false), { database: "docker", sandbox: "docker" });
});

test("a database serve once made stays the database after Docker is installed", () => {
  assert.deepEqual(servePlan(base, true, true), { database: "own", sandbox: "docker" });
});

test("a sandbox someone chose is never swapped, and --db is always used", () => {
  assert.deepEqual(servePlan({ ...base, sandboxChosen: true, db: "postgres://x/app" }, false, false), {
    database: "given",
    sandbox: "docker",
  });
});
