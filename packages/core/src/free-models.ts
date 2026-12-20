/**
 * What Bento runs on when nobody set up a model provider: the opencode CLI
 * on OpenCode Zen's free models. Signed out, opencode enables only its free
 * models and sends them as itself, which is the one client Zen's free tier
 * serves, so no other harness can take this place.
 */
export const FREE_AGENT_CLI = "opencode" as const;

/** opencode's own signed-out default (its PREFERRED_FREE list), so the likeliest to stay free. */
export const FREE_AGENT_MODEL = "opencode/big-pickle";

export const FREE_PROVIDER_ID = "opencode";

/** Whether a profile runs on Zen's free tier, which needs no key. */
export function runsOnFreeModels(cli: string, model: string): boolean {
  return cli === FREE_AGENT_CLI && model.startsWith(`${FREE_PROVIDER_ID}/`);
}
