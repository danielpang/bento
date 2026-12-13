import { and, eq, isNull, or } from "drizzle-orm";
import { mcpCredentials, mcpServers } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import { resolveSandboxPath, writeFileCommand, type AgentAdapter, type McpRemoteServer } from "@bento/agents";
import type { AppContext } from "../context.js";
import { CONTAINER_HOME } from "./agent-auth.js";
import { BENTO_SERVER_ID } from "../mcp/bento-tools.js";
import { mintRunGrant, revokeRunGrant, setRunGrantServers } from "../mcp/grants.js";

/**
 * Attaches the organization's MCP servers to one run.
 *
 * The whole point of the gateway is that this function puts no real
 * credential in the sandbox: it mints a run-scoped token, writes each
 * harness's config pointing every server at the gateway with that
 * token, and returns the argv the CLI needs. The gateway attaches the
 * real credential upstream, and the token dies when the run settles.
 *
 * A worker path, so it reads on the owner pool and filters
 * organization_id by hand, the way resolveAgentEnv does. Nothing here
 * ever fails the run: a server that cannot be attached is left out with
 * a line in the transcript.
 *
 * One of the servers is Bento itself (see mcp/bento-tools.ts), which
 * has no row, no upstream and no credential: it is how the agent
 * working a card can file the parts of a task too large for one
 * branch. It rides the same grant as everything else, so a harness
 * with no MCP support, an organization that restricts sandbox network
 * access on a driver other than Modal, and the local-process driver
 * each run without it, which is the same limitation their MCP servers
 * already have.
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
   * Bento's own servers, served in process by the gateway.
   *
   * They travel the same path as the team's: the same grant, the same
   * token, the same config file, the same rate limit. What is different
   * is that there is no row to enable and no credential to attach, so
   * they are not filtered by either, and a run that gets one gets it
   * whatever the organization's registry holds.
   *
   * Decided by the caller: a fresh run is given the set its board can
   * have, and a resumed run is given exactly what its grant says its
   * first life had.
   */
  ownServers?: { id: string; slug: string }[];
  /** Copied onto the grant, so the swarm tools can check it per call. */
  swarmId?: string | null;
  /**
   * The token of the grant this run already holds, when its model keys
   * are proxied (see model-proxy-env.ts). The sandbox's environment
   * carries it in place of each key, so the servers join that grant
   * rather than minting a second token that would replace it.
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
  // Whether this run has any server to attach at all: Bento's own, team
  // servers, plus the acting member's. Decides only whether a skip is
  // worth a note.
  const hasServers = async () =>
    own.length > 0 || (await hasEnabledServers(ctx, input.organizationId, input.actingUserId));
  if (!capability) {
    // No note for tools nobody expected to support MCP, only when there
    // actually are servers this tool will silently lack.
    if (await hasServers()) {
      await input.say(
        `${input.adapter.cli} does not support remote MCP servers yet, so this organization's MCP servers are not attached to this run.`,
      );
    }
    return none;
  }
  // A local process agent is the person's own CLI with their own MCP
  // config, which an attached config would overwrite, so nothing is
  // attached. Nothing is said either: Bento's own card tools count as
  // servers, so the note opened every local run's transcript and told
  // nobody anything they could act on.
  if (input.driver.provider === "local-process") return none;
  // A locked Modal sandbox has the gateway on its allowlist, so its
  // servers attach as usual. Any other locked network (Docker's, named
  // by the operator) is not known to reach the gateway.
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

  // Writing a config into a path mounted read-only from the host would
  // fail the exec; skip the adapter rather than half-attach. Mounts
  // exist only in Docker, so `~` resolves against its home.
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

  // The run draws from the team registry plus the acting member's own
  // personal servers. An auto-started run has no acting member, so it
  // gets team servers only.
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
    // Overwrite any config a previous run left in this (per-feature,
    // reused) sandbox, so a removed server does not linger.
    await writeConfigs(input.driver, input.handle, capability.renderConfig([]));
    return none;
  }

  const attached: McpRemoteServer[] = [];
  const attachedIds: string[] = [];

  // A personal slug may equal a team slug, and one slug is one tool
  // name to the harness. The team's server wins: the registry is what
  // admins govern, and a member's runs saying so in the transcript
  // beats their config silently shadowing it.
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
    // An sse-transport server is reached at the gateway's /sse endpoint,
    // where the endpoint event and message path live; a streamable-HTTP
    // server is reached at the base path.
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
   * Bento's own servers, which win their slug outright.
   *
   * A team server sharing the name of a Bento tool would mean a call
   * meant for the board (the planner's create_task, a card's split)
   * reached somebody's own endpoint, which is worse than the
   * personal-shadows-team case the rule above covers: the agent would
   * still believe it had changed the board. The team's server is
   * dropped with a line, rather than silently shadowed.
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

  // No server attached (all per-user with no credential, say): clear any
  // stale config and mint no grant. The resume path keys the MCP flags
  // off a live grant, so minting one here would make a resumed run add
  // --mcp-config that the first run never had, and the session would
  // diverge.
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

  // If the config could not be written, the agent has no file to read, so
  // do not hand it the flags. Revoke the grant so a resume does not try
  // to reattach MCP either; a grant the model proxy also rides only
  // drops its servers, because revoking it would take the model too.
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

/** Whether this run has any enabled server: the team's, plus the acting member's own. */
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

  // A personal server's credential is always its owner's own row, and
  // the query above only returns personal servers owned by the acting
  // user, so the per-user branch covers both shapes.
  const perUser =
    server.userId !== null || (server.authType === "oauth" && server.credentialScope === "user");
  if (perUser) {
    if (!actingUserId) {
      // Auto-started runs (a gate evaluator, a judge) have no person to
      // act as, so a per-user server cannot be attached. Silent: no user
      // is present to read a note or act on it.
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

/** Writes each config file into the sandbox. Returns false if any write failed. */
async function writeConfigs(
  driver: SandboxDriver,
  handle: SandboxHandle,
  files: { path: string; content: string }[],
): Promise<boolean> {
  for (const file of files) {
    // Shared writer: `~` expands in the sandbox (/home/sprite on a
    // sprite). The token rides argv, never env, which the sprite
    // driver leaks into the exec URL.
    const argv = writeFileCommand(file);
    // exec throws before it yields when the sandbox cannot be addressed
    // at all (the sprites info endpoint answering "sprite not found"
    // was that throw). Left uncaught, it escaped prepareRunMcp, skipped
    // finishRun, and left the run stuck in "starting". A config that
    // cannot be written is the same outcome as a non-zero exit: this
    // run goes on without MCP.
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
 * The gateway base a sandbox writes into its config, and the base of the
 * model proxy's addresses. A Docker sandbox reaches the host loopback as
 * host.docker.internal, so a localhost base is rewritten to it; an agent
 * running as a local process is on the host already, so loopback is
 * what it should use; an explicit BENTO_MCP_GATEWAY_URL is always
 * honored as given. Returns null when the resolved base is one the
 * sandbox cannot reach (a sprite on a loopback base).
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
  // A sprite (or any remote sandbox) cannot reach the server's own
  // loopback; the caller turns this into a transcript note.
  return null;
}

function orgFilter(organizationId: string | null) {
  return organizationId ? eq(mcpServers.organizationId, organizationId) : isNull(mcpServers.organizationId);
}

/** True when `path` is `mount` itself or sits under it. */
function pathWithin(path: string, mount: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, "");
  return norm(path) === norm(mount) || norm(path).startsWith(`${norm(mount)}/`);
}

