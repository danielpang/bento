import { credentialNamesFor, runsOnOllama } from "@bento/agents";
import { missingOllamaCredentials, ollamaCredentialsOnly, ollamaUrlFromSandbox } from "@bento/core";
import { credentialRows, type PersonalCredentialIds } from "../agent-accounts/credentials.js";
import type { SandboxDriver } from "@bento/sandbox";
import type { AppContext } from "../context.js";

/**
 * The environment an agent runs with. Multi mode: only stored personal or
 * organization secrets, never the server's own credentials. Local mode:
 * stored secrets over the process environment. `ollama` means the run goes to
 * Bento's Ollama.
 */
export async function resolveAgentEnv(
  ctx: AppContext,
  organizationId: string | null,
  adapter: {
    cli?: string;
    requiredEnv: string[];
    optionalEnv?: string[];
    authAlternatives?: string[];
    requiredEnvFor?(model: string): string[];
  },
  model?: string,
  /** The run's sandbox. The Ollama base URL is rewritten for docker only. */
  driver: SandboxDriver = ctx.drivers.default,
  actingUserId: string | null = null,
  personalCredentialIds: PersonalCredentialIds = {},
): Promise<{ env: Record<string, string>; missing: string[]; ollama: boolean }> {
  const env: Record<string, string> = {};
  // requiredEnvFor replaces requiredEnv, so a Codex OpenRouter run does not
  // also get OPENAI_API_KEY. An ollama/ model looks up Ollama's credentials
  // (credentialNamesFor).
  const names = credentialNamesFor(adapter, model);
  const required = names.required;
  const alternatives = names.alternatives;
  const wanted = [...new Set([...required, ...names.optional, ...alternatives,
    ...Object.keys(personalCredentialIds).filter((name) => !name.includes(":")),
  ])];
  if (wanted.length === 0) return { env, missing: [], ollama: false };

  if (ctx.env.BENTO_MODE !== "multi") {
    for (const name of wanted) {
      const value = process.env[name];
      if (value && !Object.hasOwn(personalCredentialIds, name)) env[name] = value;
    }
  }

  const rows = await credentialRows(ctx, organizationId, wanted, actingUserId, personalCredentialIds);
  for (const row of rows) {
    if (ctx.env.BENTO_MODE === "multi" && row.name === "CLAUDE_CODE_OAUTH_TOKEN") continue;
    try {
      env[row.name] = ctx.secretBox.decrypt(row.ciphertext);
    } catch (error) {
      if (Object.hasOwn(personalCredentialIds, row.name)) throw error;
      // A secret encrypted with a rotated key is treated as missing.
    }
  }

  /**
   * A run on Bento's Ollama keeps only Ollama's credentials. A saved base URL
   * alone is enough to start.
   */
  if (runsOnOllama(names, env)) {
    const ollama = ollamaCredentialsOnly(env);
    if (ollama.OLLAMA_BASE_URL) ollama.OLLAMA_BASE_URL = ollamaUrlFromSandbox(ollama.OLLAMA_BASE_URL, driver.provider);
    return { env: ollama, missing: missingOllamaCredentials(ollama), ollama: true };
  }

  /**
   * Only one of a login token and an API key may reach the CLI (given both,
   * Claude Code takes the key). The token is dropped when a base URL
   * redirects the tool, since it is valid only at the provider's own API;
   * otherwise the key is.
   */
  const redirected = wanted.some((name) => name.endsWith("_BASE_URL") && env[name]);
  if (!redirected && alternatives.some((name) => env[name])) {
    for (const name of required) delete env[name];
    return { env, missing: [], ollama: false };
  }
  for (const name of alternatives) delete env[name];
  return { env, missing: required.filter((name) => !env[name]), ollama: false };
}
