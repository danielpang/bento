import { test } from "node:test";
import assert from "node:assert/strict";
import { createDrivers, type AppContext } from "../context.js";
import { loadEnv } from "../env.js";
import { candidateDrivers, driverForProject, driverForSandbox } from "./sandbox-driver.js";

/** Registry resolution. Constructors open no socket. */
function driversFor(overrides: NodeJS.ProcessEnv) {
  return createDrivers(loadEnv(overrides));
}

test("a docker row on a local-process default resolves to local-process", () => {
  const drivers = driversFor({ BENTO_SANDBOX_DRIVER: "local-process" });
  assert.equal(drivers.default.provider, "local-process");
  const resolved = driverForSandbox(drivers, { provider: "docker" });
  assert.equal(resolved, drivers.default);
  assert.equal(resolved.provider, "local-process");
});

test("a provider this server has no driver for throws and does not fall through to the default", () => {
  const drivers = driversFor({ BENTO_SANDBOX_DRIVER: "docker" });
  assert.equal(drivers.default.provider, "docker");
  assert.throws(() => driverForSandbox(drivers, { provider: "sprite" }), /no sprite driver configured on this server/);
});

test("every stored provider setting means the driver this server runs", async () => {
  const drivers = driversFor({ BENTO_SANDBOX_DRIVER: "docker" });
  for (const setting of [null, "auto", "docker", "sprite", "modal"]) {
    const choice = candidateDrivers(drivers, setting);
    assert.equal(choice.driver, drivers.default, `${setting}`);
    assert.deepEqual(choice.fallbacks, []);
  }
  const ctx = { drivers } as AppContext;
  assert.equal(await driverForProject(ctx, { sandboxProvider: "auto", ownerId: "owner" }, null), drivers.default);
});
