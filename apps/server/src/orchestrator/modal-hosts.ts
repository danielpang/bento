import { MODEL_PROVIDERS } from "@bento/core";

/**
 * Where an API key goes when no base URL is set. A key with no host here and
 * no base URL refuses the run.
 */
const DEFAULT_MODEL_HOSTS = MODEL_PROVIDERS;

const KNOWN_MODEL_KEYS = new Set(DEFAULT_MODEL_HOSTS.map((entry) => entry.key));

/**
 * Hosts a restricted Modal run may open: the gateway, clone URLs, resolved
 * base URLs, the team's own sites (`extraHosts`), and default key hosts. A
 * key whose host cannot be named throws before a sandbox exists. A proxied
 * key (`proxiedKeys`) adds no host.
 */
export function modalRunHosts(input: {
  gatewayUrl: string | undefined;
  cloneUrls: readonly (string | null | undefined)[];
  env: Readonly<Record<string, string>>;
  customBaseUrl?: string | undefined;
  proxiedKeys?: readonly string[];
  /** Already validated by parseAllowedHosts, so `*.domain` passes through. */
  extraHosts?: readonly string[];
}): string[] {
  const hosts: string[] = [];
  const push = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) hosts.push(trimmed);
  };
  const proxied = new Set(input.proxiedKeys ?? []);
  // A base URL leaves the list only when every key it serves is proxied. One
  // that also serves an unproxied key (the Anthropic base URL beside a login
  // token) stays.
  const proxiedOnly = (baseUrlKey: string) => {
    const served = DEFAULT_MODEL_HOSTS.filter((entry) => entry.baseUrlKey === baseUrlKey && input.env[entry.key]?.trim());
    return served.length > 0 && served.every((entry) => proxied.has(entry.key));
  };
  push(input.gatewayUrl);
  for (const url of input.cloneUrls) push(url);
  for (const [key, value] of Object.entries(input.env)) {
    if (key.endsWith("_BASE_URL") && !proxiedOnly(key)) push(value);
  }
  push(input.customBaseUrl);
  for (const host of input.extraHosts ?? []) push(host);

  for (const entry of DEFAULT_MODEL_HOSTS) {
    if (!input.env[entry.key]?.trim()) continue;
    if (proxied.has(entry.key)) continue;
    if (entry.baseUrlKey && input.env[entry.baseUrlKey]?.trim()) continue;
    for (const host of entry.hosts) push(host);
  }

  for (const [key, value] of Object.entries(input.env)) {
    if (!value?.trim()) continue;
    if (KNOWN_MODEL_KEYS.has(key) || key.endsWith("_BASE_URL")) continue;
    if (!key.endsWith("_API_KEY") && !key.endsWith("_AUTH_TOKEN") && !key.endsWith("_OAUTH_TOKEN")) continue;
    if (input.customBaseUrl?.trim()) continue;
    throw new Error(
      `This organization requires agents to run without open network access, and the model host for ${key} could not be named. The run was not started.`,
    );
  }
  return hosts;
}
