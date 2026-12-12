import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { parseLocalAllowedHosts } from "./local-host.js";

const envSchema = z.object({
  BENTO_MODE: z.enum(["local", "multi"]).default("local"),
  /** 0 asks the OS for any free port, which embedded mode uses. */
  PORT: z.coerce.number().int().min(0).max(65535).default(4400),
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5439/app"),
  /**
   * A direct (non pooled) connection to the same database, for the two
   * things a transaction mode pooler cannot carry: the LISTEN connection
   * the event bus replicates on, and the session advisory lock the
   * migrations take. Set this when DATABASE_URL points at Neon's pooled
   * endpoint so the per machine connection count stops being the thing
   * that caps how many machines may run; leave it unset and both use
   * DATABASE_URL, which is right for a single machine or a local
   * install. The queue pool stays on DATABASE_URL: pg-boss locks at
   * transaction level, which pooling carries.
   */
  BENTO_DIRECT_DATABASE_URL: z.string().optional(),
  /** Where worktrees and other server state live. */
  BENTO_DATA_DIR: z.string().default(path.join(os.homedir(), ".bento")),
  /**
   * docker = isolated containers (default); local-process = no
   * isolation, dev/test only. This is the deployment default: what a
   * project with no provider of its own uses. A new project starts on
   * "auto", which on a sprite deployment is the sprite with Modal
   * behind it when this process has Modal credentials, and on a
   * docker or local-process deployment is that default.
   */
  BENTO_SANDBOX_DRIVER: z.enum(["docker", "local-process", "sprite"]).default("docker"),
  /**
   * Local mode warns when the disk sandboxes write to has less free
   * space than this, in GB. A full disk stops Docker and every agent
   * running in it. 0 turns the warning off.
   */
  BENTO_LOW_DISK_WARNING_GB: z.coerce.number().min(0).default(10),
  /** Required when BENTO_SANDBOX_DRIVER=sprite. */
  SPRITES_TOKEN: z.string().optional(),
  SPRITES_REGION: z.string().optional(),
  /**
   * Modal sandboxes. Both token vars are required before a Modal driver
   * is built. The token is infrastructure for this process. It is never
   * copied into a sandbox.
   */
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
   * Which half of a split deployment this process is. "all" (the
   * default, and every single machine install) serves HTTP and drives
   * runs. Hosted Fly runs two apps from one image and says so
   * explicitly: "web" serves the console, the API, the MCP gateway and
   * every queue but the run workers, and drives no runs (no run
   * workers, no adoption of orphans), so Fly may suspend it without
   * stranding an agent; "worker" drives the runs. The role, not a
   * slot count of zero, is what says a process drives no runs, so a
   * web process that sets BENTO_MAX_CONCURRENT_RUNS is refused at boot
   * rather than guessed at. Read it through runSlots and drivesRuns.
   */
  BENTO_ROLE: z.enum(["all", "web", "worker"]).default("all"),
  /**
   * How many agent runs this process drives at once. Not a plan limit:
   * sprites (or containers) do the work, and this is how many exec
   * sockets and keep-awake pings one Node process will hold. Local
   * installs default to 4 so a laptop is not asked to run a fleet;
   * the hosted worker app raises it. A web role process has no slots
   * whatever this says, so it must not set this at all.
   */
  BENTO_MAX_CONCURRENT_RUNS: z.coerce.number().int().positive().default(4),
  /** A runner-claimed run with no report for this long is requeued. */
  BENTO_RUNNER_CLAIM_TIMEOUT_MIN: z.coerce.number().int().positive().default(45),
  /**
   * How long one agent run may execute before it is stopped, in
   * minutes. A backstop against runaway processes, not a pace
   * expectation: real agent sessions legitimately run for hours, the
   * way they do on the hosted agent products.
   */
  BENTO_RUN_TIMEOUT_MIN: z.coerce.number().int().positive().default(120),
  /**
   * After a live agent finishes a turn on a manual stage or in a
   * session, how long to keep the process open for another message, in
   * seconds. 0 closes stdin as soon as the queue is empty, which is
   * the old one-shot behaviour. Automatic stages and judge runs ignore
   * this: their gate has to run when the turn ends.
   *
   * Unset, the wait follows the sandbox: half an hour where the agent
   * runs on this machine (the local process driver, Docker), ninety
   * seconds in a hosted sandbox that bills while it is awake. Read it
   * through liveIdleSeconds in @bento/core, never directly.
   */
  BENTO_LIVE_IDLE_SEC: z.coerce.number().int().min(0).optional(),
  /**
   * After a swarm planner finishes a turn while its workers are still
   * going, how long to keep its process open for the next report or
   * message, in seconds. The hold keeps the swarm's machine awake, so
   * it is re-armed after every turn only while a leaf is assigned or
   * being worked, and ends before the run limit. 0 closes the planner
   * after every turn, which is the one-run-per-wake behaviour. Unset,
   * it follows the sandbox (plannerHoldSeconds): half an hour on this
   * machine or its Docker, three minutes on a hosted one.
   */
  BENTO_SWARM_PLANNER_HOLD_SEC: z.coerce.number().int().min(0).optional(),

  /** Required in multi mode. Generate with: openssl rand -hex 32 */
  BETTER_AUTH_SECRET: z.string().optional(),
  BETTER_AUTH_URL: z.string().default("http://localhost:4400"),

  /**
   * Base URL a sandbox uses to reach the MCP gateway, and in multi mode
   * the model proxy its provider keys are swapped in at. Defaults to
   * BETTER_AUTH_URL, which is right when the server is publicly
   * routable. Set it when sandboxes cannot reach that address: a Docker
   * driver on a localhost base rewrites the host to host.docker.internal
   * automatically, but a sprite fleet or a segregated gateway host
   * needs this pointed at a URL the sandbox can actually open.
   */
  BENTO_MCP_GATEWAY_URL: z.string().optional(),

  /**
   * Where the browsable MCP catalog is read from. Defaults to the
   * official public registry. Point it at a private registry to offer
   * an internal list instead, or set it to a URL that does not resolve
   * to hide the catalog and leave only the custom URL form.
   */
  BENTO_MCP_REGISTRY_URL: z.string().optional(),
  /** Origins allowed to call the API with credentials, comma separated. */
  BENTO_TRUSTED_ORIGINS: z
    .string()
    .default("http://localhost:4400,http://localhost:4401")
    .transform((value) => value.split(",").map((s) => s.trim()).filter(Boolean)),

  /**
   * A personal access token for pushing branches and opening pull
   * requests from stages with Create a pull request enabled, for
   * deployments without the GitHub App. Server-side only: it is never
   * part of an agent's environment.
   */
  GITHUB_TOKEN: z.string().optional(),

  /**
   * Path or module name of an optional deployment extension, loaded at
   * startup. This is how a hosted deployment adds plans and billing
   * without any of that living in this codebase: the module registers
   * routes under /api/billing and supplies the entitlement checks.
   */
  BENTO_CLOUD_MODULE: z.string().optional(),

  /**
   * A Docker network with no route out, for organizations that lock
   * their agents down. The egress rules belong to the network, so the
   * operator creates it; without this, an organization that asked to be
   * locked down is refused rather than quietly given open egress.
   */
  BENTO_SANDBOX_RESTRICTED_NETWORK: z.string().optional(),

  /**
   * Whether an address must be confirmed before an account can sign in.
   * Unset follows whether SMTP is configured, which keeps a laptop
   * install from locking itself out behind mail it cannot send.
   */
  /**
   * Brute force protection. On by default in multi mode; a test or a
   * closed internal deployment can turn it off deliberately.
   */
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

  /**
   * Directory holding the built web console. When set, the server
   * serves it from the same origin as the API. Unset in development,
   * where Vite serves it and proxies /api here.
   */
  BENTO_WEB_DIR: z.string().optional(),

  /**
   * Encrypts organization secrets at rest. Required in multi mode;
   * local mode derives one from the data directory, since there is a
   * single trusted user and no tenant boundary to protect.
   */
  BENTO_SECRET_KEY: z.string().optional(),

  /**
   * Address to bind. Defaults to loopback in local mode and every
   * interface in multi mode; set it when the loopback the server can
   * see is not the one a client can reach, which is what running in a
   * container means.
   */
  BENTO_HOST: z.string().optional(),

  /**
   * Host names a local-mode server answers to besides loopback (comma
   * separated, no ports). Local mode has no sign in, so it refuses any
   * request addressed to another name: that is what keeps a web page
   * from pointing its own domain at 127.0.0.1 (DNS rebinding) and using
   * the API as the local user. List a name only when you reach this
   * server by it on purpose, and only on a network you trust, because
   * everyone who can reach it by that name is you. Multi mode signs
   * every request in and refuses this setting at boot.
   */
  BENTO_LOCAL_ALLOWED_HOSTS: z
    .string()
    .optional()
    .transform((value, issue) => {
      try {
        return parseLocalAllowedHosts(value);
      } catch (err) {
        issue.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
        return z.NEVER;
      }
    }),

  /**
   * Share the user's own agent logins with sandboxes, so a Claude,
   * Codex, or Cursor subscription works without a separate API key.
   * Local mode only, and ignored in multi mode: an operator's logins
   * must never reach a tenant's sandbox.
   */
  BENTO_SHARE_AGENT_AUTH: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * Beta features (Bento Swarm and the rest) for a local server. Local
   * mode only: the desktop launcher's checkbox sets it, and it is read
   * at startup, so changing it means restarting. Multi mode ignores it;
   * there a team allows beta and each person turns it on.
   */
  BENTO_BETA_FEATURES: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * Bento's model proxy for a local server: whether a Docker sandbox's
   * provider keys are swapped for a run token, with Bento adding the
   * real key on the way to the provider. On unless set to "false" (the
   * desktop launcher's "Model proxy"
   * box). Read it through modelProxyEnabled, never directly: multi mode
   * always proxies, and loadEnv refuses "false" there.
   */
  BENTO_MODEL_PROXY: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),

  /**
   * SMTP. Without SMTP_HOST, invitation mail is written to the log
   * instead of sent, and the link can be passed along by hand.
   */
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

  /**
   * Where the in-app contact form delivers its mail. Without it the
   * form reports that contact is not configured rather than sending
   * feedback nowhere.
   */
  BENTO_CONTACT_EMAIL: z.string().optional(),

  /**
   * The S3-compatible bucket binary run artifacts (screenshots, HTML
   * previews) are stored in. All four must be set for the bucket to be
   * used. The BENTO_ARTIFACTS_* names win when both are present; the
   * plain AWS_* and BUCKET_NAME names below are what Fly's
   * `fly storage create` (Tigris) injects, so that path needs no
   * configuration at all. Without a bucket, local mode stores files
   * under BENTO_DATA_DIR and multi mode captures text artifacts only:
   * the machine's disk does not survive a deploy.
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
   * PostHog: product analytics, error tracking, and log export. All
   * three read the same project token.
   * The console also reads it from /api/health to capture browser
   * exceptions. Local mode never sends, even if a leftover key is in
   * the environment: a laptop is not a telemetry source. Multi mode
   * without a key also sends nothing, and the server says so once at
   * boot, because events silently missed are worse than a line of
   * noise.
   */
  POSTHOG_API_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().default("https://us.i.posthog.com"),
  /**
   * Stamped as the `environment` property on every PostHog event,
   * exception, and log record, so one project can hold both
   * environments without dev noise polluting production dashboards.
   * Defaults to development: production is a claim a deployment makes
   * explicitly (each Fly config does), never one it drifts into. The
   * shared image sets nothing, because when it claimed production the
   * development app inherited that claim.
   */
  BENTO_ENVIRONMENT: z.enum(["development", "production"]).default("development"),

  /**
   * Where the server's logs go, as OTLP over HTTP. These are the
   * standard OpenTelemetry names, so a self-hosted install can point
   * the export at its own collector, Loki, Datadog, or anything else
   * that speaks OTLP, without a PostHog account. Setting either
   * endpoint takes precedence over PostHog for logs (events, errors,
   * and flags still go to PostHog when its key is set), and works in
   * local mode too: unlike a leftover PostHog key, naming a collector
   * is a deliberate act. The signal specific LOGS names win over the
   * general ones; the general endpoint gets /v1/logs appended, the
   * logs endpoint is used as written. Headers are `key=value` pairs
   * separated by commas, the way the OpenTelemetry specification
   * defines them. The exporter also reads OTEL_EXPORTER_OTLP_TIMEOUT,
   * _COMPRESSION, and the certificate variables from the process
   * environment on its own.
   */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: z.string().optional(),
  /** The service.name resource attribute on every record. */
  OTEL_SERVICE_NAME: z.string().default("bento-server"),

  /**
   * Fly sets both on every machine; absent anywhere else. Stamped onto
   * the run queue snapshot so two snapshots a minute read as two
   * machines rather than a doubled queue.
   */
  FLY_APP_NAME: z.string().optional(),
  FLY_MACHINE_ID: z.string().optional(),

  /** GitHub App credentials. Without these, PR based gates stay pending. */
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9-]+$/).optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),

  /**
   * Slack app credentials. Without these, the Slack tab says the
   * integration is not configured rather than offering an install that
   * cannot finish.
   */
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
   * Refused rather than ignored. Ignoring would keep tenants' keys out
   * of their sandboxes just the same, but it would leave an operator
   * believing a setting took effect that did not, which is how a
   * deployment ends up misconfigured without anyone noticing. A boot
   * that fails says so at once, on the deploy that set it, before any
   * traffic moves, and no value of this variable can put a tenant's key
   * in a sandbox.
   */
  if (env.BENTO_MODE === "multi" && env.BENTO_MODEL_PROXY === false) {
    throw new Error(
      "BENTO_MODEL_PROXY=false applies to local mode only. In multi mode provider keys always go through Bento's model proxy, so unset it.",
    );
  }
  // Refused for the same reason: multi mode signs every request in, so
  // the list would do nothing while looking like it did something.
  if (env.BENTO_MODE === "multi" && env.BENTO_LOCAL_ALLOWED_HOSTS.length > 0) {
    throw new Error(
      "BENTO_LOCAL_ALLOWED_HOSTS applies to local mode only. Multi mode signs every request in, so unset it.",
    );
  }
  return env;
}

/**
 * Whether provider keys go through Bento's model proxy on this server.
 * Always in multi mode, whatever BENTO_MODEL_PROXY says: an operator's
 * switch must never be what puts a tenant's key in its sandbox. In
 * local mode, unless BENTO_MODEL_PROXY is "false".
 */
export function modelProxyEnabled(env: Pick<Env, "BENTO_MODE" | "BENTO_MODEL_PROXY">): boolean {
  if (env.BENTO_MODE === "multi") return true;
  return env.BENTO_MODEL_PROXY !== false;
}

/**
 * Whether this process drives agent runs: registers run workers, claims
 * queued runs, adopts orphans. False only for the web half of a split
 * deployment. The role decides, never the slot count.
 */
export function drivesRuns(env: Pick<Env, "BENTO_ROLE">): boolean {
  return env.BENTO_ROLE !== "web";
}

/**
 * How many runs this process drives at once: BENTO_MAX_CONCURRENT_RUNS
 * for a process that drives runs, 0 for a web role process. Everything
 * sized by the slot count (run workers, pools, the queue snapshot)
 * reads it here so a web process never carries worker sized pools.
 */
export function runSlots(env: Pick<Env, "BENTO_ROLE" | "BENTO_MAX_CONCURRENT_RUNS">): number {
  return drivesRuns(env) ? env.BENTO_MAX_CONCURRENT_RUNS : 0;
}

/**
 * The project token when this process should talk to PostHog.
 *
 * Null in local mode, even if POSTHOG_API_KEY is set: people running
 * Bento on a laptop often have a leftover key from hosted work, and
 * that must not ship console errors or product events into the real
 * project. Null in multi mode when the key is missing or whitespace,
 * so a hosted deploy without PostHog configured also sends nothing.
 */
export function posthogApiKey(env: Env): string | null {
  if (env.BENTO_MODE !== "multi") return null;
  const key = env.POSTHOG_API_KEY?.trim();
  return key ? key : null;
}

export interface LogExportTarget {
  /** Which configuration chose the destination. */
  destination: "otlp" | "posthog";
  /** The full OTLP logs URL, ready for the exporter. */
  url: string;
  /** Sent with every export request. Credentials live here. */
  headers: Record<string, string>;
}

/**
 * Where this process ships its logs, or null when it must not.
 *
 * An OTLP endpoint named through the standard OpenTelemetry variables
 * wins outright and in any mode: an operator who wrote it down meant
 * it. Without one, PostHog is the destination whenever posthogApiKey
 * allows, which keeps the hosted deployment working with nothing but
 * its project token, and keeps a laptop quiet.
 */
export function logExportTarget(env: Env): LogExportTarget | null {
  const logsEndpoint = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim();
  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (logsEndpoint || baseEndpoint) {
    // The specification appends the signal path to the general
    // endpoint and takes the signal specific one as written.
    const url = logsEndpoint ?? `${baseEndpoint!.replace(/\/+$/, "")}/v1/logs`;
    return {
      destination: "otlp",
      url,
      // General headers first, so a logs specific header of the same
      // name overrides rather than duplicates.
      headers: {
        ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
        ...parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS),
      },
    };
  }
  const apiKey = posthogApiKey(env);
  if (!apiKey) return null;
  // posthog-node strips a trailing slash from the same variable; a
  // host that works for analytics must not silently 404 every log.
  const host = env.POSTHOG_HOST.replace(/\/+$/, "");
  return {
    destination: "posthog",
    url: `${host}/i/v1/logs`,
    headers: { Authorization: `Bearer ${apiKey}` },
  };
}

/**
 * Parses the OTEL_EXPORTER_OTLP_HEADERS format: comma separated
 * `key=value` pairs, values optionally percent encoded so a comma or
 * an equals sign can appear in one. A pair with no `=` is dropped
 * rather than failing the boot over a stray comma.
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
    // Not percent encoded after all (a bare `%` in a token). Send it
    // as written rather than dropping the credential.
    return value;
  }
}

/**
 * Drops variables set to an empty string, so they read as absent.
 *
 * `.env.example` ships optional keys with nothing after the `=`, and
 * anything that forwards an environment (docker compose, a CI runner)
 * passes those along as empty strings rather than omitting them. An
 * optional setting then arrives present-but-empty, and code that falls
 * back with `??` does not fall back: local mode refused to start
 * because it read `BENTO_SECRET_KEY=` as a key too short rather than
 * as no key at all.
 *
 * A variable someone deliberately set to empty means the same thing as
 * one they never set, so this loses nothing.
 */
function withoutEmpty(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== "") out[key] = value;
  }
  return out;
}
