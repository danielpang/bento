import { hasPersonalKeys, PERSONAL_KEYS_MARKER, type PersonalCredentialIds } from "../agent-accounts/credentials.js";
import type { AgentAdapter } from "@bento/agents";
import { MODEL_PROXY_PATH, modelProviderForKey } from "@bento/core";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { modelProxyEnabled } from "../env.js";
import { mintRunGrant } from "../mcp/grants.js";
import { checkFetchable, safeFetchPolicy } from "../mcp/safe-fetch.js";
import { MODEL_PROXY_READY } from "../routes/model-proxy.js";
import { resolveGatewayBase, runGrantTtlMs } from "./mcp-run.js";

/**
 * Provider keys reach a sandbox only as run tokens: always in multi mode, and
 * in local mode on Docker unless modelProxyEnabled says no. Each key in
 * `adapter.modelProxy` becomes the run's grant token, with its base URL at
 * the proxy. The local process driver is never proxied.
 */

export interface ModelProxyPlan {
  keys: string[];
  /** Null when the sandbox cannot reach a gateway. */
  gatewayBase: string | null;
  /** Keys left unproxied because the server will not fetch their saved base URL. */
  unreachableBaseUrls: { key: string; baseUrlKey: string }[];
}

/**
 * Which of a run's keys go through the proxy. The Modal allowlist and the
 * executor both ask this, so they agree. A saved base URL safeFetch would
 * refuse is never proxied.
 */
export async function planModelProxy(
  ctx: AppContext,
  adapter: Pick<AgentAdapter, "modelProxy">,
  driver: SandboxDriver,
  env: Readonly<Record<string, string>>,
): Promise<ModelProxyPlan> {
  const none = { keys: [], gatewayBase: null, unreachableBaseUrls: [] };
  if (!modelProxyEnabled(ctx.env) || !adapter.modelProxy) return none;
  const local = ctx.env.BENTO_MODE !== "multi";
  // A local process agent is the user, on the host, and reads the environment
  // the key came from. A token would protect nothing.
  if (local && driver.provider === "local-process") return none;
  // The local process driver writes nothing into the home it shares with the
  // operator, so a tool wired through a file there would get a token and no
  // address.
  if (adapter.modelProxy.homeFile && driver.provider === "local-process") return none;
  const candidates = adapter.modelProxy.keys.filter((key) => env[key]?.trim() && modelProviderForKey(key)?.proxy);
  const keys: string[] = [];
  const unreachableBaseUrls: ModelProxyPlan["unreachableBaseUrls"] = [];
  const policy = safeFetchPolicy(ctx.env);
  for (const key of candidates) {
    const baseUrlKey = modelProviderForKey(key)?.baseUrlKey;
    const saved = baseUrlKey ? env[baseUrlKey]?.trim() : undefined;
    const keep = saved && (local ? namesThisMachine(saved) : !(await fetchable(saved, policy)));
    if (baseUrlKey && keep) {
      unreachableBaseUrls.push({ key, baseUrlKey });
      continue;
    }
    keys.push(key);
  }
  if (keys.length === 0) return { ...none, unreachableBaseUrls };
  return { keys, gatewayBase: resolveGatewayBase(ctx, driver), unreachableBaseUrls };
}

async function fetchable(url: string, policy: ReturnType<typeof safeFetchPolicy>): Promise<boolean> {
  try {
    await checkFetchable(url, policy);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a base URL names this machine (loopback, host.docker.internal),
 * which is a different machine inside a sandbox.
 */
export function namesThisMachine(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\./.test(host) ||
    host === "0.0.0.0" ||
    host === "host.docker.internal"
  );
}

export function unreachableBaseUrlNote(entry: { key: string; baseUrlKey: string }, mode: "local" | "multi" = "multi"): string {
  if (mode === "local") {
    return `${entry.baseUrlKey} names this machine, which is a different address inside the sandbox than it is to Bento, so this run's ${entry.key} is in its sandbox rather than behind the model proxy.`;
  }
  return `${entry.baseUrlKey} is not a public https address that Bento's model proxy can reach, so this run's ${entry.key} is in its sandbox rather than behind the proxy.`;
}

export const MODEL_PROXY_UNREACHABLE_NOTE =
  "This run's sandbox could not reach Bento's model proxy, so its model provider keys are in the sandbox for this run.";

/** Seconds for the sandbox's one request to the proxy. */
const PROBE_TIMEOUT_SEC = 3;
/** The exec around the probe. */
const PROBE_EXEC_TIMEOUT_MS = 10_000;

/**
 * Asks from inside the sandbox whether the proxy answers (curl, else wget).
 * Anything but the proxy's own answer is false.
 */
export async function probeModelProxy(
  driver: SandboxDriver,
  handle: SandboxHandle,
  gatewayBase: string,
): Promise<{ ok: boolean; detail: string }> {
  const url = `${gatewayBase.replace(/\/+$/, "")}${MODEL_PROXY_PATH}`;
  const script = [
    'if command -v curl >/dev/null 2>&1; then exec curl -fsS --max-time "$2" "$1";',
    'elif command -v wget >/dev/null 2>&1; then exec wget -q -O - -T "$2" "$1";',
    'else echo "neither curl nor wget is installed" >&2; exit 127; fi',
  ].join(" ");
  try {
    const result = await collectExec(
      driver.exec(handle, ["sh", "-c", script, "bento-probe", url, String(PROBE_TIMEOUT_SEC)], {
        timeoutMs: PROBE_EXEC_TIMEOUT_MS,
      }),
    );
    if (result.exitCode === 0 && result.stdout.includes(MODEL_PROXY_READY)) return { ok: true, detail: url };
    const said = (result.stderr || result.stdout).trim().split("\n").at(-1)?.slice(0, 200) ?? "";
    return { ok: false, detail: `${url}: exit ${result.exitCode}${said ? `, ${said}` : ""}` };
  } catch (err) {
    return { ok: false, detail: `${url}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The environment once `keys` are proxied: token values and proxy base URLs. */
export function proxiedAgentEnv(
  env: Readonly<Record<string, string>>,
  keys: readonly string[],
  gatewayBase: string,
  token: string,
): Record<string, string> {
  const out = { ...env };
  for (const key of keys) {
    const route = modelProviderForKey(key)?.proxy;
    if (!route) continue;
    out[key] = token;
    out[route.baseUrlEnv] = `${gatewayBase.replace(/\/+$/, "")}${MODEL_PROXY_PATH}/${route.segment}`;
  }
  return out;
}

/**
 * The stored secrets the proxy may read for this run: the keys, and a saved
 * base URL only when the adapter forwarded it.
 */
export function grantedModelCredentials(env: Readonly<Record<string, string>>, keys: readonly string[]): string[] {
  const names = new Set<string>();
  for (const key of keys) {
    names.add(key);
    const baseUrlKey = modelProviderForKey(key)?.baseUrlKey;
    if (baseUrlKey && env[baseUrlKey]?.trim()) names.add(baseUrlKey);
  }
  return [...names];
}

/**
 * Swaps a run's provider keys for its grant token, minting the grant.
 * prepareRunMcp must reuse the returned token: a second mint would replace
 * it.
 */
export async function proxyModelCredentials(
  ctx: AppContext,
  input: {
    runId: string;
    organizationId: string | null;
    actingUserId: string | null;
    swarmId?: string | null;
    adapter: Pick<AgentAdapter, "modelProxy">;
    driver: SandboxDriver;
    /** The machine the run executes in, which a local run probes first. */
    handle?: SandboxHandle;
    env: Record<string, string>;
    personalCredentialIds?: PersonalCredentialIds;
    say: (text: string) => Promise<void>;
  },
): Promise<{ env: Record<string, string>; grantToken: string | null }> {
  const mode = ctx.env.BENTO_MODE === "multi" ? "multi" : "local";
  const plan = await planModelProxy(ctx, input.adapter, input.driver, input.env);
  for (const entry of plan.unreachableBaseUrls) await input.say(unreachableBaseUrlNote(entry, mode));
  if (plan.keys.length === 0) return { env: input.env, grantToken: null };
  if (!plan.gatewayBase) {
    await input.say(
      "This deployment has no gateway URL a sandbox can reach, so the model provider keys for this run are in its sandbox rather than behind Bento's model proxy. Set BENTO_MCP_GATEWAY_URL.",
    );
    return { env: input.env, grantToken: null };
  }
  /*
   * Multi mode is not probed and never falls back to keys. A local run is
   * probed, because reaching a loopback server depends on the user's Docker,
   * and the proxy must never leave a local run without its model.
   */
  if (mode === "local") {
    const probe = input.handle
      ? await probeModelProxy(input.driver, input.handle, plan.gatewayBase)
      : { ok: false, detail: "no sandbox to ask" };
    if (!probe.ok) {
      console.warn(`run ${input.runId}: the sandbox could not reach the model proxy (${probe.detail}); keeping its keys`);
      await input.say(MODEL_PROXY_UNREACHABLE_NOTE);
      return { env: input.env, grantToken: null };
    }
  }
  const token = await mintRunGrant(ctx, {
    runId: input.runId,
    organizationId: input.organizationId,
    actingUserId: input.actingUserId,
    serverIds: [],
    modelCredentials: [...grantedModelCredentials(input.env, plan.keys), ...(hasPersonalKeys(input.personalCredentialIds ?? {}) ? [PERSONAL_KEYS_MARKER] : [])],
    swarmId: input.swarmId ?? null,
    ttlMs: runGrantTtlMs(ctx),
  });
  return { env: proxiedAgentEnv(input.env, plan.keys, plan.gatewayBase, token), grantToken: token };
}
