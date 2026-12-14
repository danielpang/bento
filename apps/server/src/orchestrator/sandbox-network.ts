import { and, eq, isNull } from "drizzle-orm";
import { MAX_ALLOWED_HOSTS, parseAllowedHost, type AgentCli } from "@bento/core";
import { getAdapter } from "@bento/agents";
import { mcpServers, organizationPolicies, repositories, type Db } from "@bento/db";
import type { SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import type { PersonalCredentialIds } from "../agent-accounts/credentials.js";
import { resolveAgentEnv } from "./agent-env.js";
import { customProviderRunEnv } from "./custom-provider.js";
import { modalRunHosts } from "./modal-hosts.js";
import { planModelProxy } from "./model-proxy-env.js";

/**
 * The network a Modal sandbox for this project must use, for provision and
 * rollback alike. Unrestricted is an empty object. Beyond Bento's own hosts,
 * only the team's stored list is added.
 */
export async function modalNetworkForProject(
  ctx: AppContext,
  projectId: string,
  organizationId: string | null,
  cli: AgentCli,
  model: string,
  actingUserId: string | null = null,
  personalCredentialIds: PersonalCredentialIds = {},
): Promise<Pick<SandboxHandle, "network" | "allowedHosts">> {
  const policy = await organizationNetworkPolicy(ctx, organizationId);
  if (!policy.restrictNetwork) return {};
  const repos = await ctx.db
    .select({ repoUrl: repositories.repoUrl })
    .from(repositories)
    .where(eq(repositories.projectId, projectId));
  const adapter = getAdapter(cli);
  const driver = ctx.drivers.get("modal") ?? ctx.drivers.default;
  const { env: resolved } = await resolveAgentEnv(ctx, organizationId, adapter, model, driver, actingUserId, personalCredentialIds);
  const custom = await customProviderRunEnv(ctx, organizationId, cli, model, actingUserId, personalCredentialIds);
  const env = custom ? custom.env : resolved;
  // Proxied keys are reached through the gateway, so their providers' hosts
  // stay off the list. The same plan the executor makes.
  const proxy = custom ? null : await planModelProxy(ctx, adapter, driver, resolved);
  return {
    network: "restricted",
    allowedHosts: modalRunHosts({
      gatewayUrl: ctx.env.BENTO_MCP_GATEWAY_URL ?? ctx.env.BETTER_AUTH_URL,
      cloneUrls: repos.map((row) => row.repoUrl),
      env,
      ...(custom?.selection?.baseUrl ? { customBaseUrl: custom.selection.baseUrl } : {}),
      ...(proxy?.gatewayBase ? { proxiedKeys: proxy.keys } : {}),
      extraHosts: policy.allowedHosts,
    }),
  };
}

export async function organizationRestrictsNetwork(ctx: AppContext, organizationId: string | null): Promise<boolean> {
  return (await organizationNetworkPolicy(ctx, organizationId)).restrictNetwork;
}

/** The lock and the team's allowed sites. A worker path, so scoped by hand. */
async function organizationNetworkPolicy(
  ctx: AppContext,
  organizationId: string | null,
): Promise<{ restrictNetwork: boolean; allowedHosts: string[] }> {
  if (!organizationId) return { restrictNetwork: false, allowedHosts: [] };
  const [row] = await ctx.db
    .select({ restrictNetwork: organizationPolicies.restrictNetwork, allowedHosts: organizationPolicies.allowedHosts })
    .from(organizationPolicies)
    .where(eq(organizationPolicies.organizationId, organizationId))
    .limit(1);
  return { restrictNetwork: row?.restrictNetwork === true, allowedHosts: row?.allowedHosts ?? [] };
}

/**
 * Adds team MCP servers' hosts to a locked team's allowed sites. Never
 * personal servers: any member may add one, and the lock is an admin's to
 * widen. No lock, nothing added.
 */
export async function allowMcpHosts(handle: Db, organizationId: string, urls?: readonly string[]): Promise<void> {
  const [policy] = await handle
    .select({ restrictNetwork: organizationPolicies.restrictNetwork, allowedHosts: organizationPolicies.allowedHosts })
    .from(organizationPolicies)
    .where(eq(organizationPolicies.organizationId, organizationId))
    .limit(1);
  if (!policy?.restrictNetwork) return;
  const sources =
    urls ??
    (
      await handle
        .select({ url: mcpServers.url })
        .from(mcpServers)
        .where(
          and(
            eq(mcpServers.organizationId, organizationId),
            eq(mcpServers.enabled, true),
            isNull(mcpServers.userId),
          ),
        )
    ).map((row) => row.url);
  const hosts = [...policy.allowedHosts];
  for (const url of sources) {
    const parsed = parseAllowedHost(url);
    if (hosts.length >= MAX_ALLOWED_HOSTS) break;
    if ("host" in parsed && !hosts.includes(parsed.host)) hosts.push(parsed.host);
  }
  if (hosts.length === policy.allowedHosts.length) return;
  await handle
    .update(organizationPolicies)
    .set({ allowedHosts: hosts, updatedAt: new Date() })
    .where(eq(organizationPolicies.organizationId, organizationId));
}
