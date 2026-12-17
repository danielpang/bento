import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isLoopbackBind } from "./remote-access.js";

const envSchema = z.object({
  BENTO_MODE: z.enum(["local", "multi"]).default("local"),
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
   * The deployment default: docker is isolated containers, local-process has
   * no isolation (dev and test only). What "auto" means is decided in
   * candidateDrivers.
   */
  BENTO_SANDBOX_DRIVER: z.enum(["docker", "local-process", "sprite"]).default("docker"),
  /** Local mode warns below this much free sandbox disk, in GB. 0 turns it off. */
  BENTO_LOW_DISK_WARNING_GB: z.coerce.number().min(0).default(10),
  /** Required when BENTO_SANDBOX_DRIVER=sprite. */
  SPRITES_TOKEN: z.string().optional(),
  SPRITES_REGION: z.string().optional(),
  /** Both token vars are required for a Modal driver. Never copied into a sandbox. */
  MODAL_TOKEN_ID: z.string().optional(),
  MODAL_TOKEN_SECRET: z.string().optional(),
  MODAL_ENVIRONMENT: z.string().optional(),
  MODAL_SANDBOX_CPU: z.coerce.number().default(2),
  MODAL_SANDBOX_MEMORY_MIB: z.coerce.number().default(4096),
  BENTO_SANDBOX_IMAGE: z.string().default("bento-sandbox:dev"),
  /** Forwarded into sandboxes for the agent adapters when set. */
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  CURSOR_API_KEY: z.string().optional(),

  /**
   * "all" serves HTTP and drives runs. "web" drives no runs, so Fly may
   * suspend it. "worker" drives the runs. Read through runSlots and
   * drivesRuns.
   */
  BENTO_ROLE: z.enum(["all", "web", "worker"]).default("all"),
  /**
   * Runs this process drives at once, not a plan limit. A web role process
   * must not set it.
   */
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

  /** Required in multi mode. Generate with: openssl rand -hex 32 */
  BETTER_AUTH_SECRET: z.string().optional(),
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
  /** Origins allowed to call the API with credentials, comma separated. */
  BENTO_TRUSTED_ORIGINS: z
    .string()
    .default("http://localhost:4400,http://localhost:4401")
    .transform((value) => value.split(",").map((s) => s.trim()).filter(Boolean)),

  /**
   * A personal access token for publishing without the GitHub App.
   * Server-side only, never in an agent's environment.
   */
  GITHUB_TOKEN: z.string().optional(),

  /**
   * Optional deployment extension loaded at startup. It registers
   * /api/billing routes and supplies the entitlement checks.
   */
  BENTO_CLOUD_MODULE: z.string().optional(),

  /**
   * An operator-created Docker network with no route out. Without it a
   * network lock is refused.
   */
  BENTO_SANDBOX_RESTRICTED_NETWORK: z.string().optional(),

  /** Unset follows whether SMTP is configured. */
  /** Brute force protection. On by default in multi mode. */
  BENTO_RATE_LIMIT: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === "true")),

  BENTO_REQUIRE_EMAIL_VERIFICATION: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === "true")),

  /** Social login (multi mode). Providers are enabled only when both halves are set. */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  /** The built web console, served from the API's origin. Unset in development. */
  BENTO_WEB_DIR: z.string().optional(),

  /** Encrypts secrets at rest. Required in multi mode. Local mode derives one. */
  BENTO_SECRET_KEY: z.string().optional(),

  /**
   * Address to bind. Defaults to loopback in local mode and every interface
   * in multi mode.
   */
  BENTO_HOST: z.string().optional(),

  /**
   * Local mode only: every API request must carry the access token in
   * BENTO_DATA_DIR/remote-access.json. Required to bind off loopback.
   */
  BENTO_REMOTE_ACCESS: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * Set by a container whose port is published to the host's loopback only,
   * so binding every interface inside it is not on the network.
   */
  BENTO_PUBLISHED_TO_LOOPBACK: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * Share the user's agent logins with sandboxes. Local mode only: an
   * operator's logins must never reach a tenant's sandbox.
   */
  BENTO_SHARE_AGENT_AUTH: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /** Beta features for a local server, read at startup. Multi mode ignores it. */
  BENTO_BETA_FEATURES: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * The model proxy for a local server. On unless "false". Read through
   * modelProxyEnabled, never directly: multi mode always proxies.
   */
  BENTO_MODEL_PROXY: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /** Without SMTP_HOST, mail is written to the log instead of sent. */
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  /** Implicit TLS. Defaults to true on port 465, STARTTLS elsewhere. */
  SMTP_SECURE: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  BENTO_MAIL_FROM: z.string().default("Bento <no-reply@bento.local>"),

  /** Where the contact form delivers its mail. */
  BENTO_CONTACT_EMAIL: z.string().optional(),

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
   * PostHog project token for analytics, error tracking and log export. Local
   * mode never sends, even with a key set.
   */
  POSTHOG_API_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().default("https://us.i.posthog.com"),
  /**
   * The `environment` property on every PostHog record. Defaults to
   * development: each Fly config claims production explicitly.
   */
  BENTO_ENVIRONMENT: z.enum(["development", "production"]).default("development"),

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

  /** Set by Fly. Stamped onto the run queue snapshot to tell machines apart. */
  FLY_APP_NAME: z.string().optional(),
  FLY_MACHINE_ID: z.string().optional(),

  /** GitHub App credentials. Without these, PR based gates stay pending. */
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9-]+$/).optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),

  /** Slack app credentials. Without these the Slack tab says so. */
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
  SLACK_SIGNING_SECRET: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const given = withoutEmpty(source);
  const env = envSchema.parse(given);
  if (env.BENTO_ROLE === "web" && given.BENTO_MAX_CONCURRENT_RUNS !== undefined) {
    throw new Error(
      "BENTO_ROLE=web drives no agent runs, so BENTO_MAX_CONCURRENT_RUNS must not be set on it. Set the slot count on the worker (BENTO_ROLE=worker) instead.",
    );
  }
  /*
   * Refused, not ignored: an operator must not believe a setting took effect
   * that did not.
   */
  if (env.BENTO_MODE === "multi" && env.BENTO_MODEL_PROXY === false) {
    throw new Error(
      "BENTO_MODEL_PROXY=false applies to local mode only. In multi mode provider keys always go through Bento's model proxy, so unset it.",
    );
  }
  if (env.BENTO_MODE === "multi" && env.BENTO_REMOTE_ACCESS !== undefined) {
    throw new Error(
      "BENTO_REMOTE_ACCESS applies to local mode only. Multi mode has its own sign in, so unset it.",
    );
  }
  if (
    env.BENTO_MODE === "local" &&
    env.BENTO_HOST !== undefined &&
    !isLoopbackBind(env.BENTO_HOST) &&
    !env.BENTO_REMOTE_ACCESS &&
    !env.BENTO_PUBLISHED_TO_LOOPBACK
  ) {
    throw new Error(
      `BENTO_HOST=${env.BENTO_HOST} would put a local mode server, which has no sign in, on the network. Turn on remote access so every request needs a token (bento serve --remote, or BENTO_REMOTE_ACCESS=true), or bind 127.0.0.1.`,
    );
  }
  return env;
}

/** Whether this server asks every API request for the remote access token. */
export function remoteAccessEnabled(env: Pick<Env, "BENTO_MODE" | "BENTO_REMOTE_ACCESS">): boolean {
  return env.BENTO_MODE === "local" && env.BENTO_REMOTE_ACCESS === true;
}

/**
 * Whether provider keys go through the model proxy. Always in multi mode,
 * whatever BENTO_MODEL_PROXY says.
 */
export function modelProxyEnabled(env: Pick<Env, "BENTO_MODE" | "BENTO_MODEL_PROXY">): boolean {
  if (env.BENTO_MODE === "multi") return true;
  return env.BENTO_MODEL_PROXY !== false;
}

/**
 * Whether this process drives agent runs. False only for the web role. The
 * role decides, never the slot count.
 */
export function drivesRuns(env: Pick<Env, "BENTO_ROLE">): boolean {
  return env.BENTO_ROLE !== "web";
}

/** 0 for a web role process. Everything sized by the slot count reads it here. */
export function runSlots(env: Pick<Env, "BENTO_ROLE" | "BENTO_MAX_CONCURRENT_RUNS">): number {
  return drivesRuns(env) ? env.BENTO_MAX_CONCURRENT_RUNS : 0;
}

/**
 * The PostHog project token, or null: always in local mode, and in multi mode
 * when the key is missing or blank.
 */
export function posthogApiKey(env: Env): string | null {
  if (env.BENTO_MODE !== "multi") return null;
  const key = env.POSTHOG_API_KEY?.trim();
  return key ? key : null;
}

export interface LogExportTarget {
  destination: "otlp" | "posthog";
  url: string;
  /** Sent with every export request. Credentials live here. */
  headers: Record<string, string>;
}

/**
 * Where logs are shipped, or null. A standard OTLP endpoint wins in any mode,
 * then PostHog when posthogApiKey allows.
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
  const apiKey = posthogApiKey(env);
  if (!apiKey) return null;
  // Strip the trailing slash, as posthog-node does for the same variable.
  const host = env.POSTHOG_HOST.replace(/\/+$/, "");
  return {
    destination: "posthog",
    url: `${host}/i/v1/logs`,
    headers: { Authorization: `Bearer ${apiKey}` },
  };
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
