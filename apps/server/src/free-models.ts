import { and, eq, inArray, isNull } from "drizzle-orm";
import { FREE_AGENT_CLI, FREE_AGENT_MODEL, MODEL_PROVIDERS } from "@bento/core";
import { agentAccounts, agentProfiles, customModelProviders, secrets, userSecrets, SEED_CLI, SEED_MODEL, type Db, type SeedAgent } from "@bento/db";
import { getAdapter } from "@bento/agents";
import type { AppContext } from "./context.js";
import { agentAuthMounts } from "./orchestrator/agent-auth.js";
import { addBentoToolsToPath, installOpencode } from "./opencode-install.js";

/** Every name a saved or exported credential for a model provider goes by. */
const PROVIDER_CREDENTIALS = [
  ...new Set(
    MODEL_PROVIDERS.filter((p) => !p.key.startsWith("BENTO_PERSONAL_")).flatMap((p) => [
      p.key,
      ...(p.key.startsWith("OLLAMA_") && p.baseUrlKey ? [p.baseUrlKey] : []),
    ]),
  ),
];

export const FREE_AGENT: SeedAgent = { cli: FREE_AGENT_CLI, model: FREE_AGENT_MODEL };

/**
 * Whether the person has set up any model provider: a saved key (theirs or
 * shared), a connected subscription, a custom provider, a key in the
 * environment local Bento was started with, or a Claude Code or Codex login
 * on this computer that Bento shares with its agents.
 */
export async function hasModelProvider(ctx: AppContext, db: Db, userId: string, organizationId: string | null): Promise<boolean> {
  if (PROVIDER_CREDENTIALS.some((name) => process.env[name]?.trim())) return true;
  for (const cli of ["claude-code", "codex"] as const) {
    if ((await agentAuthMounts(ctx, getAdapter(cli))).length > 0) return true;
  }
  const [personal] = await db
    .select({ id: userSecrets.id })
    .from(userSecrets)
    .where(and(eq(userSecrets.userId, userId), inArray(userSecrets.name, PROVIDER_CREDENTIALS)))
    .limit(1);
  if (personal) return true;
  const [shared] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(and(
      organizationId ? eq(secrets.organizationId, organizationId) : isNull(secrets.organizationId),
      inArray(secrets.name, PROVIDER_CREDENTIALS),
    ))
    .limit(1);
  if (shared) return true;
  const [account] = await db
    .select({ id: agentAccounts.id })
    .from(agentAccounts)
    .where(and(eq(agentAccounts.userId, userId), eq(agentAccounts.reconnectRequired, false)))
    .limit(1);
  if (account) return true;
  const [custom] = await db
    .select({ id: customModelProviders.id })
    .from(customModelProviders)
    .where(and(
      organizationId ? eq(customModelProviders.organizationId, organizationId) : isNull(customModelProviders.organizationId),
      isNull(customModelProviders.deletedAt),
    ))
    .limit(1);
  return Boolean(custom);
}

/**
 * Local Bento with no provider set up runs on OpenCode Zen's free tier. Never
 * hosted: Zen's free allowance is per address, and a hosted server is one
 * address for everybody.
 */
export async function freeModelsApply(ctx: AppContext, db: Db, userId: string, organizationId: string | null): Promise<boolean> {
  if (ctx.env.BENTO_MODE !== "local") return false;
  return !(await hasModelProvider(ctx, db, userId, organizationId));
}

/** The agent new default agents get: Zen's free model when nothing else can run. */
export async function seedAgentFor(ctx: AppContext, db: Db, userId: string, organizationId: string | null): Promise<SeedAgent | undefined> {
  return (await freeModelsApply(ctx, db, userId, organizationId)) ? FREE_AGENT : undefined;
}

/**
 * Moves the person's agents still on Bento's untouched default (Claude Code
 * on its default model) to Zen's free model. An agent someone chose a tool or
 * model for is theirs and stays. Answers how many moved.
 */
export async function moveDefaultAgentsToFreeModels(db: Db, userId: string): Promise<number> {
  const moved = await db
    .update(agentProfiles)
    .set({ cli: FREE_AGENT.cli, model: FREE_AGENT.model })
    .where(and(eq(agentProfiles.ownerId, userId), eq(agentProfiles.cli, SEED_CLI), eq(agentProfiles.model, SEED_MODEL)))
    .returning({ id: agentProfiles.id });
  return moved.length;
}

/** Puts Bento's tools folder on PATH at boot, so an opencode it installed earlier is found. */
export function prepareLocalTools(ctx: Pick<AppContext, "env">): void {
  if (ctx.env.BENTO_MODE === "local") addBentoToolsToPath(ctx.env.BENTO_DATA_DIR);
}

/** Installs opencode for a local server whose PATH lacks it. */
export function installFreeAgent(ctx: Pick<AppContext, "env">): Promise<string> {
  return installOpencode(ctx.env.BENTO_DATA_DIR);
}
