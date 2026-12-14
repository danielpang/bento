import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter } from "@bento/agents";
import { BENTO_SERVER_ID } from "../mcp/bento-tools.js";
import type { SandboxDriver } from "@bento/sandbox";
import { prepareRunMcp, resolveGatewayBase } from "./mcp-run.js";
import type { AppContext } from "../context.js";
import { singleDriver } from "./sandbox-driver.js";

// resolveGatewayBase is the pure host-resolution rule; the full attach flow
// is covered by the e2e suites.

function fakeDriver(provider: "docker" | "sprite" | "local-process"): SandboxDriver {
  return {
    provider,
    workspace: provider === "sprite" ? "clone" : "host",
  } as SandboxDriver;
}

function fakeCtx(env: Partial<AppContext["env"]>, provider: "docker" | "sprite" | "local-process"): AppContext {
  return {
    env: { BETTER_AUTH_URL: "http://localhost:4400", ...env },
    drivers: singleDriver(fakeDriver(provider)),
  } as unknown as AppContext;
}

test("a publicly routable base is used as given", () => {
  const ctx = fakeCtx({ BETTER_AUTH_URL: "https://bento.example.com" }, "sprite");
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), "https://bento.example.com");
});

test("docker rewrites a localhost base to host.docker.internal", () => {
  const ctx = fakeCtx({ BETTER_AUTH_URL: "http://localhost:4400" }, "docker");
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), "http://host.docker.internal:4400");
});

test("an explicit gateway URL is always honored, even on loopback", () => {
  const ctx = fakeCtx(
    { BETTER_AUTH_URL: "http://localhost:4400", BENTO_MCP_GATEWAY_URL: "http://127.0.0.1:9000" },
    "docker",
  );
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), "http://127.0.0.1:9000");
});

test("a sprite on a loopback base has no reachable gateway", () => {
  const ctx = fakeCtx({ BETTER_AUTH_URL: "http://localhost:4400" }, "sprite");
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), null);
});

/** A local process agent shares the server's host, so the loopback base is right. */
test("local-process uses a loopback base as it is", () => {
  const ctx = fakeCtx({ BETTER_AUTH_URL: "http://localhost:4400" }, "local-process");
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), "http://localhost:4400");
});

test("a trailing slash on the base is normalized away", () => {
  const ctx = fakeCtx({ BETTER_AUTH_URL: "https://bento.example.com/" }, "docker");
  assert.equal(resolveGatewayBase(ctx, ctx.drivers.default), "https://bento.example.com");
});

/**
 * Exec throws when the sprite is not found. Attaching MCP must never fail the
 * run: the grant is revoked and the transcript says the servers were left
 * off.
 */
test("prepareRunMcp keeps going when writing the config throws", async () => {
  let writes = 0;
  let revokes = 0;
  const notes: string[] = [];
  const driver = {
    provider: "sprite",
    workspace: "clone",
    async *exec() {
      writes += 1;
      throw new Error("sprite not found");
    },
  } as unknown as SandboxDriver;
  const ctx = {
    env: { BETTER_AUTH_URL: "https://bento.example.com", BENTO_RUN_TIMEOUT_MIN: 30 },
    drivers: singleDriver(driver),
    db: {
      select() {
        return {
          from() {
            return {
              where() {
                return Promise.resolve([]);
              },
            };
          },
        };
      },
      insert() {
        return {
          values() {
            return {
              onConflictDoUpdate() {
                return Promise.resolve();
              },
            };
          },
        };
      },
      update() {
        return {
          set() {
            return {
              where() {
                revokes += 1;
                return Promise.resolve();
              },
            };
          },
        };
      },
    },
  } as unknown as AppContext;
  const adapter = {
    cli: "claude",
    mcp: {
      renderConfig() {
        return [{ path: "/opt/bento/mcp/claude.json", content: "{}" }];
      },
      extraArgs() {
        return ["--mcp-config", "/opt/bento/mcp/claude.json"];
      },
    },
  } as unknown as AgentAdapter;

  const result = await prepareRunMcp(ctx, {
    runId: "run-1",
    organizationId: "org-1",
    actingUserId: null,
    driver,
    adapter,
    handle: { externalId: "bento-feature", provider: "sprite", workdir: "/workspace" },
    restrictNetwork: false,
    mountedConfigPaths: [],
    // Bento's own server, as the explicit list this run attaches. Without one
    // there is nothing to write or revoke.
    ownServers: [{ id: BENTO_SERVER_ID, slug: BENTO_SERVER_ID }],
    say: async (text) => {
      notes.push(text);
    },
  });

  assert.equal(writes, 1);
  assert.equal(revokes, 1);
  assert.deepEqual(result, { extraArgs: [], cardTools: false, env: {} });
  assert.equal(notes.length, 1);
  assert.match(notes[0] ?? "", /Could not write the MCP configuration/);
  assert.doesNotMatch(notes[0] ?? "", /[—–]/);
});

/** Locked MCP servers attach only on Modal, whose allowlist includes the gateway. */
test("a locked run attaches MCP servers on Modal and leaves them off elsewhere", async () => {
  const attempt = async (provider: "modal" | "docker") => {
    let writes = 0;
    const notes: string[] = [];
    const driver = {
      provider,
      workspace: provider === "modal" ? "clone" : "host",
      async *exec() {
        writes += 1;
        throw new Error("stop here");
      },
    } as unknown as SandboxDriver;
    const ctx = {
      env: { BETTER_AUTH_URL: "https://bento.example.com", BENTO_RUN_TIMEOUT_MIN: 30 },
      drivers: singleDriver(driver),
      db: {
        select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: () => Promise.resolve() }) }),
        update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
      },
    } as unknown as AppContext;
    const adapter = {
      cli: "claude",
      mcp: {
        renderConfig: () => [{ path: "/opt/bento/mcp/claude.json", content: "{}" }],
        extraArgs: () => ["--mcp-config", "/opt/bento/mcp/claude.json"],
      },
    } as unknown as AgentAdapter;
    await prepareRunMcp(ctx, {
      runId: "run-1",
      organizationId: "org-1",
      actingUserId: null,
      driver,
      adapter,
      handle: { externalId: "bento-feature", provider, workdir: "/workspace" },
      restrictNetwork: true,
      mountedConfigPaths: [],
      ownServers: [{ id: BENTO_SERVER_ID, slug: BENTO_SERVER_ID }],
      say: async (text) => {
        notes.push(text);
      },
    });
    return { writes, notes };
  };

  const modal = await attempt("modal");
  assert.equal(modal.writes, 1, "Modal went on to write the config");
  assert.equal(modal.notes.some((note) => /restricts sandbox network access/.test(note)), false);

  const docker = await attempt("docker");
  assert.equal(docker.writes, 0, "Docker's locked network attaches nothing");
  assert.match(docker.notes[0] ?? "", /restricts sandbox network access/);
});
