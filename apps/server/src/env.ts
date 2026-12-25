import os from "node:os";
import path from "node:path";
import { z } from "zod";

const envSchema = z.object({
  /** The only mode. Kept so a leftover BENTO_MODE=multi is refused at boot, not ignored. */
  BENTO_MODE: z.literal("local").default("local"),
  /** 0 asks the OS for any free port, which embedded mode uses. */
  PORT: z.coerce.number().int().min(0).max(65535).default(4400),
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5439/app"),
  /**
   * A direct (non pooled) connection for what a transaction mode pooler
   * cannot carry: the event bus's LISTEN connection and the migration
   * advisory lock. Unset, both use DATABASE_URL.
   */
  BENTO_DIRECT_DATABASE_URL: z.string().optional(),
  BENTO_DATA_DIR: z.string().default(path.join(os.homedir(), ".bento")),
  /**
   * docker is isolated containers; local-process runs agents on the host with
   * no isolation; sandbox-runtime runs them on the host inside the operating
   * system's sandbox.
   */
  BENTO_SANDBOX_DRIVER: z.enum(["docker", "local-process", "sandbox-runtime"]).default("docker"),
  /** sandbox-runtime only: comma separated hosts agents may reach. Unset leaves the network open. */
  BENTO_SANDBOX_ALLOWED_DOMAINS: z.string().optional(),
  /** sandbox-runtime only: extra folders agents may write, separated like PATH. */
  BENTO_SANDBOX_WRITE_PATHS: z.string().optional(),
  /** Warns below this much free sandbox disk, in GB. 0 turns it off. */
  BENTO_LOW_DISK_WARNING_GB: z.coerce.number().min(0).default(10),
  BENTO_SANDBOX_IMAGE: z.string().default("bento-sandbox:dev"),
  /** Forwarded into sandboxes for the agent adapters when set. */
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  CURSOR_API_KEY: z.string().optional(),

  /** Agents this process has working at once. One that only waits for a message does not count. */
  BENTO_MAX_CONCURRENT_RUNS: z.coerce.number().int().positive().default(4),
  /** A runner-claimed run with no report for this long is requeued. */
  BENTO_RUNNER_CLAIM_TIMEOUT_MIN: z.coerce.number().int().positive().default(45),
  /** Minutes one agent run may execute. A backstop against runaway processes. */
  BENTO_RUN_TIMEOUT_MIN: z.coerce.number().int().positive().default(120),
  /**
   * Seconds a live agent stays open for another message after a turn on a
   * manual stage or in a session. 0 closes stdin at once. Read through
   * liveIdleSeconds in @bento/core, never directly.
   */
  BENTO_LIVE_IDLE_SEC: z.coerce.number().int().min(0).optional(),
  /** Estimated tokens a project coordinator's session may hold before it starts a fresh one. 0 never does. */
  BENTO_COORDINATOR_ROLLOVER_TOKENS: z.coerce.number().int().min(0).optional(),
  /**
   * Seconds a swarm planner stays open after a turn while a leaf is assigned
   * or being worked. 0 closes it. Unset, plannerHoldSeconds decides.
   */
  BENTO_SWARM_PLANNER_HOLD_SEC: z.coerce.number().int().min(0).optional(),

  /** Signs MCP OAuth state when BENTO_SECRET_KEY is unset. */
  BETTER_AUTH_SECRET: z.string().optional(),
  /** This server's own address, as agents and callbacks reach it. */
  BETTER_AUTH_URL: z.string().default("http://localhost:4400"),

  /**
   * Base URL a sandbox uses to reach the MCP gateway and the model proxy.
   * Defaults to BETTER_AUTH_URL. Set it when sandboxes cannot reach that
   * address.
   */
  BENTO_MCP_GATEWAY_URL: z.string().optional(),

  /**
   * Where the MCP catalog is read from. A URL that does not resolve hides the
   * catalog.
   */
  BENTO_MCP_REGISTRY_URL: z.string().optional(),
  /**
   * A personal access token for publishing without the GitHub App.
   * Server-side only, never in an agent's environment.
   */
  GITHUB_TOKEN: z.string().optional(),

  /**
   * An operator-created Docker network with no route out. Without it a
   * network lock is refused.
   */
  BENTO_SANDBOX_RESTRICTED_NETWORK: z.string().optional(),

  /** A folder whose index.html is shown after a browser sign in (an MCP server's OAuth). The desktop app sets it. */
  BENTO_WEB_DIR: z.string().optional(),

  /** Encrypts secrets at rest. Unset, one is derived from the data directory. */
  BENTO_SECRET_KEY: z.string().optional(),

  /** Address to bind. Defaults to loopback. */
  BENTO_HOST: z.string().optional(),

  /** Share the user's agent logins with sandboxes. */
  BENTO_SHARE_AGENT_AUTH: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /** Beta features, read at startup. */
  BENTO_BETA_FEATURES: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /** Whether agents are taught to answer with views. On unless "false". Read through viewsEnabled. */
  BENTO_VIEWS: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /** The model proxy. On unless "false". Read through modelProxyEnabled. */
  BENTO_MODEL_PROXY: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * The S3-compatible bucket for binary run artifacts. All four must be set.
   * These names win over the AWS_* and BUCKET_NAME ones below.
   */
  BENTO_ARTIFACTS_BUCKET: z.string().optional(),
  BENTO_ARTIFACTS_ENDPOINT: z.string().optional(),
  BENTO_ARTIFACTS_ACCESS_KEY_ID: z.string().optional(),
  BENTO_ARTIFACTS_SECRET_ACCESS_KEY: z.string().optional(),
  BENTO_ARTIFACTS_REGION: z.string().optional(),
  /** The names `fly storage create` sets. Read only as fallbacks for the above. */
  BUCKET_NAME: z.string().optional(),
  AWS_ENDPOINT_URL_S3: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  AWS_REGION: z.string().optional(),

  /**
   * Log export as OTLP over HTTP, under the standard OpenTelemetry names.
   * Takes precedence over PostHog for logs, in any mode. The LOGS names win
   * over the general ones.
   */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: z.string().optional(),
  /** The service.name resource attribute on every record. */
  OTEL_SERVICE_NAME: z.string().default("bento-server"),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const given = withoutEmpty(source);
  const env = envSchema.parse(given);
  return env;
}

/** Whether provider keys go through the model proxy. */
export function modelProxyEnabled(env: Pick<Env, "BENTO_MODEL_PROXY">): boolean {
  return env.BENTO_MODEL_PROXY !== false;
}

/** Whether a new session's prompt teaches views. A session already taught keeps what it learned until it ends. */
export function viewsEnabled(env: Pick<Env, "BENTO_VIEWS">): boolean {
  return env.BENTO_VIEWS !== false;
}

export function runSlots(env: Pick<Env, "BENTO_MAX_CONCURRENT_RUNS">): number {
  return env.BENTO_MAX_CONCURRENT_RUNS;
}

export interface LogExportTarget {
  destination: "otlp";
  url: string;
  /** Sent with every export request. Credentials live here. */
  headers: Record<string, string>;
}

/**
 * Where logs are shipped, or null when no OTLP endpoint is set.
 */
export function logExportTarget(env: Env): LogExportTarget | null {
  const logsEndpoint = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim();
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (logsEndpoint || baseEndpoint) {
    // Per OTLP: the general endpoint gets the signal path, the logs one is
    // used as written.
    const url = logsEndpoint ?? `${baseEndpoint!.replace(/\/+$/, "")}/v1/logs`;
    return {
      destination: "otlp",
      url,
      // General headers first, so a logs specific header overrides.
      headers: {
        ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
        ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS),
      },
    };
  }
  return null;
}

/**
 * Parses OTEL_EXPORTER_OTLP_HEADERS: comma separated `key=value` pairs,
 * values optionally percent encoded. A pair with no `=` is dropped.
 */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) return headers;
  for (const pair of raw.split(",")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (!key) continue;
    headers[key] = decodeHeaderValue(value);
  }
  return headers;
}

function decodeHeaderValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Not percent encoded after all (a bare `%`). Send it as written.
    return value;
  }
}

/**
 * Drops variables set to an empty string, which `.env.example` and docker
 * compose pass along and `??` does not fall back from.
 */
function withoutEmpty(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== "") out[key] = value;
  }
  return out;
}
