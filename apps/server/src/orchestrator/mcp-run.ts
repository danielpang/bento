import { and, eq, isNull, or } from "drizzle-orm";
import { mcpCredentials, mcpServers } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import { resolveSandboxPath, writeFileCommand, type AgentAdapter, type McpRemoteServer } from "@bento/agents";
import type { AppContext } from "../context.js";
import { CONTAINER_HOME } from "./agent-auth.js";
import { BENTO_SERVER_ID } from "../mcp/bento-tools.js";
import { mintRunGrant, revokeRunGrant, setRunGrantServers } from "../mcp/grants.js";

/**
 * Attaches the organization's MCP servers, and Bento's own
 * (mcp/bento-tools.ts), to one run. No real credential enters the sandbox: a
 * run-scoped token points each config at the gateway. A worker path, so
 * organization_id is filtered by hand. Nothing here fails the run.
 */

const EXEC_TIMEOUT_MS = 30_000;
/** The run's whole budget plus an hour, so a reattach after a restart still authenticates. */
const GRANT_SLACK_MS = 60 * 60_000;

/** How long a run's grant lives from its mint, for MCP and the model proxy alike. */
export function runGrantTtlMs(ctx: AppContext): number {
  return ctx.env.BENTO_RUN_TIMEOUT_MIN * 60_000 + GRANT_SLACK_MS;
}

export interface PrepareRunMcpInput {
  runId: string;
  organizationId: string | null;
  /** agent_runs.started_by: whose per-user connections this run may use. */
  actingUserId: string | null;
  driver: SandboxDriver;
  adapter: AgentAdapter;
  handle: SandboxHandle;
  restrictNetwork: boolean;
  /** Absolute container paths mounted read-only, from agentAuthMounts. */
  mountedConfigPaths: string[];
  /**
   * Bento's own servers, on the same grant. No row or credential filters
   * them. A resumed run gets exactly what its grant says its first life had.
   */
  ownServers?: { id: string; slug: string }[];
  /** Copied onto the grant, so the swarm tools can check it per call. */
  swarmId?: string | null;
  /**
   * The grant token the run already holds when its keys are proxied. A second
   * mint would replace it.
   */
  grantToken?: string | null;
  say: (text: string) => Promise<void>;
}

export async function prepareRunMcp(
  ctx: AppContext,
  input: PrepareRunMcpInput,
): Promise<{ extraArgs: string[]; cardTools: boolean; env: Record<string, string> }> {
  const none = { extraArgs: [] as string[], cardTools: false, env: {} };
  const capability = input.adapter.mcp;
  const own = input.ownServers ?? [];
  // Whether this run has any server to attach. Decides only whether a skip is
  // worth a note.
  const hasServers = async () =>
    own.length > 0 || (await hasEnabledServers(ctx, input.organizationId, input.actingUserId));
  if (!capability) {
    // A note only when there are servers this tool will lack.
    if (await hasServers()) {
      await input.say(
        `${input.adapter.cli} does not support remote MCP servers yet, so this organization's MCP servers are not attached to this run.`,
      );
    }
    return none;
  }
  // A local process agent is the person's own CLI with its own MCP config,
  // which an attached config would overwrite. Nothing is attached and nothing
  // is said.
  if (input.driver.provider === "local-process") return none;
  // A locked Modal sandbox has the gateway on its allowlist. Any other locked
  // network is not known to reach it.
  if (input.restrictNetwork && input.driver.provider !== "modal") {
    if (await hasServers()) {
      await input.say(
        "This organization restricts sandbox network access, so its MCP servers are not attached to this run.",
      );
    }
    return none;
  }

  const gatewayBase = resolveGatewayBase(ctx, input.driver);
  if (!gatewayBase) {
    if (await hasServers()) {
      await input.say(
        "MCP servers are configured, but this deployment has no gateway URL a sandbox can reach. Set BENTO_MCP_GATEWAY_URL.",
      );
    }
    return none;
  }

  // Writing a config into a path mounted read-only from the host would fail
  // the exec, so skip the adapter. Mounts exist only in Docker, so `~`
  // resolves against its home.
  const renderPaths = capability.renderConfig([]).map((f) => resolveSandboxPath(f.path, CONTAINER_HOME));
  const collision = renderPaths.find((path) => input.mountedConfigPaths.some((m) => pathWithin(path, m)));
  if (collision) {
    if (await hasServers()) {
      await input.say(
        `MCP servers are not attached: ${input.adapter.cli}'s config path is mounted read-only from your machine on this run.`,
      );
    }
    return none;
  }

  // Team registry plus the acting member's personal servers. An auto-started
  // run has no acting member and gets team servers only.
  const servers = await ctx.db
    .select()
    .from(mcpServers)
    .where(
      and(
        orgFilter(input.organizationId),
        eq(mcpServers.enabled, true),
        input.actingUserId
          ? or(isNull(mcpServers.userId), eq(mcpServers.userId, input.actingUserId))
          : isNull(mcpServers.userId),
      ),
    );
  if (servers.length === 0 && own.length === 0) {
    // Overwrite any config a previous run left in this reused sandbox, so a
    // removed server does not linger.
    await writeConfigs(input.driver, input.handle, capability.renderConfig([]));
    return none;
  }

  const attached: McpRemoteServer[] = [];
  const attachedIds: string[] = [];

  // One slug is one tool name to the harness. A team server wins over a
  // personal one with the same slug, and the transcript says so.
  const teamSlugs = new Set(servers.filter((s) => !s.userId).map((s) => s.slug));
  for (const server of servers) {
    if (server.userId && teamSlugs.has(server.slug)) {
      await input.say(
        `Your personal server ${server.name} shares its tool name with a team server, so the team's is used.`,
      );
      continue;
    }
    const usable = await credentialUsable(ctx, server, input.actingUserId);
    if (!usable.ok) {
      if (usable.note) await input.say(usable.note);
      continue;
    }
    // An sse-transport server is reached at the gateway's /sse endpoint, a
    // streamable-HTTP server at the base path.
    const gatewayPath =
      server.transport === "sse"
        ? `${gatewayBase}/api/mcp-gateway/${server.id}/sse`
        : `${gatewayBase}/api/mcp-gateway/${server.id}`;
    attached.push({
      slug: server.slug,
      url: gatewayPath,
      transport: server.transport,
      headers: {},
    });
    attachedIds.push(server.id);
  }

  /**
   * Bento's own servers win their slug: a team server with the same name is
   * dropped with a line.
   */
  for (const server of own) {
    const clash = attached.findIndex((s) => s.slug === server.slug);
    if (clash >= 0) {
      attached.splice(clash, 1);
      attachedIds.splice(clash, 1);
      await input.say(
        `One of this organization's MCP servers uses the tool name ${server.slug}, which is Bento's own. Bento's is attached to this run and yours is not.`,
      );
    }
    attached.push({
      slug: server.slug,
      url: `${gatewayBase}/api/mcp-gateway/${server.id}`,
      transport: "http",
      headers: {},
    });
    attachedIds.push(server.id);
  }

  // No server attached: clear any stale config and mint no grant. The resume
  // path keys the MCP flags off a live grant, so a grant here would make a
  // resumed run add --mcp-config the first run never had.
  if (attached.length === 0) {
    await writeConfigs(input.driver, input.handle, capability.renderConfig([]));
    return none;
  }

  let token: string;
  if (input.grantToken) {
    await setRunGrantServers(ctx, input.runId, attachedIds);
    token = input.grantToken;
  } else {
    token = await mintRunGrant(ctx, {
      runId: input.runId,
      organizationId: input.organizationId,
      actingUserId: input.actingUserId,
      serverIds: attachedIds,
      swarmId: input.swarmId ?? null,
      ttlMs: runGrantTtlMs(ctx),
    });
  }
  for (const server of attached) {
    server.headers.Authorization = `Bearer ${token}`;
  }

  // No config file means no flags. Revoke the grant so a resume does not
  // reattach MCP either. A grant the model proxy also rides only drops its
  // servers, because revoking it would take the model too.
  const written = await writeConfigs(input.driver, input.handle, capability.renderConfig(attached));
  if (!written) {
    if (input.grantToken) await setRunGrantServers(ctx, input.runId, []);
    else await revokeRunGrant(ctx, input.runId);
    await input.say(
      `Could not write the MCP configuration into the sandbox, so ${input.adapter.cli}'s MCP servers are not attached to this run.`,
    );
    return none;
  }
  return {
    extraArgs: capability.extraArgs?.() ?? [],
    cardTools: attachedIds.includes(BENTO_SERVER_ID),
    env: capability.env?.(attached) ?? {},
  };
}

async function hasEnabledServers(
  ctx: AppContext,
  organizationId: string | null,
  actingUserId: string | null,
): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: mcpServers.id })
    .from(mcpServers)
    .where(
      and(
        orgFilter(organizationId),
        eq(mcpServers.enabled, true),
        actingUserId
          ? or(isNull(mcpServers.userId), eq(mcpServers.userId, actingUserId))
          : isNull(mcpServers.userId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

type CredentialCheck = { ok: true } | { ok: false; note: string | null };

async function credentialUsable(
  ctx: AppContext,
  server: typeof mcpServers.$inferSelect,
  actingUserId: string | null,
): Promise<CredentialCheck> {
  if (server.authType === "none") return { ok: true };

  // The query above returns only personal servers owned by the acting user,
  // so the per-user branch covers both shapes.
  const perUser =
    server.userId !== null || (server.authType === "oauth" && server.credentialScope === "user");
  if (perUser) {
    if (!actingUserId) {
      // An auto-started run has no person to act as, so a per-user server
      // cannot be attached. Silent: nobody is there to read a note.
      return { ok: false, note: null };
    }
    const [row] = await ctx.db
      .select({ id: mcpCredentials.id })
      .from(mcpCredentials)
      .where(and(eq(mcpCredentials.serverId, server.id), eq(mcpCredentials.userId, actingUserId)))
      .limit(1);
    if (!row) {
      return {
        ok: false,
        note: `You have not connected ${server.name}, so it is not available to this run. Connect it under Settings, MCP.`,
      };
    }
    return { ok: true };
  }

  const [row] = await ctx.db
    .select({ id: mcpCredentials.id })
    .from(mcpCredentials)
    .where(and(eq(mcpCredentials.serverId, server.id), isNull(mcpCredentials.userId)))
    .limit(1);
  if (!row) {
    return { ok: false, note: `${server.name} has no credential stored, so it is not attached to this run.` };
  }
  return { ok: true };
}

async function writeConfigs(
  driver: SandboxDriver,
  handle: SandboxHandle,
  files: { path: string; content: string }[],
): Promise<boolean> {
  for (const file of files) {
    // `~` expands in the sandbox. The token rides argv, never env, which the
    // sprite driver leaks into the exec URL.
    const argv = writeFileCommand(file);
    // exec throws before it yields when the sandbox cannot be addressed at
    // all. Caught, so the run goes on without MCP instead of sticking in
    // "starting".
    let result: { exitCode: number; stderr: string };
    try {
      result = await collectExec(driver.exec(handle, argv, { timeoutMs: EXEC_TIMEOUT_MS }));
    } catch (err) {
      console.error(`could not write ${file.path} into the sandbox:`, err);
      return false;
    }
    if (result.exitCode !== 0) {
      console.error(`could not write ${file.path} into the sandbox (exit ${result.exitCode}): ${result.stderr.slice(0, 200)}`);
      return false;
    }
  }
  return true;
}

/**
 * The gateway base a sandbox writes into its config. Docker rewrites
 * localhost to host.docker.internal, and BENTO_MCP_GATEWAY_URL is honored as
 * given. Null when the sandbox cannot reach it (a sprite on loopback).
 */
export function resolveGatewayBase(ctx: AppContext, driver: SandboxDriver): string | null {
  const base = (ctx.env.BENTO_MCP_GATEWAY_URL ?? ctx.env.BETTER_AUTH_URL).replace(/\/$/, "");
  let host: string;
  try {
    host = new URL(base).hostname;
  } catch {
    return null;
  }
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!isLoopback) return base;
  if (ctx.env.BENTO_MCP_GATEWAY_URL) return base; // Operator said so explicitly.
  if (driver.provider === "docker") {
    return base.replace(/\/\/(localhost|127\.0\.0\.1|\[::1\])/, "//host.docker.internal");
  }
  if (driver.provider === "local-process") return base;
  // A remote sandbox cannot reach the server's loopback. The caller turns
  // this into a transcript note.
  return null;
}

function orgFilter(organizationId: string | null) {
  return organizationId ? eq(mcpServers.organizationId, organizationId) : isNull(mcpServers.organizationId);
}

function pathWithin(path: string, mount: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, "");
  return norm(path) === norm(mount) || norm(path).startsWith(`${norm(mount)}/`);
}

