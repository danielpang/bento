/**
 * Browser error tracking and identity, in the server's PostHog project.
 * Captures exceptions and aliases the marketing site's anonymous id onto the
 * signed-in user; autocapture stays off. Loaded only with a token from
 * `/api/health` and never in local mode.
 */

/**
 * Shared by usebento.ai and app.usebento.ai so a visit and a signup stay one
 * person. The `.usebento.ai` cookie wins over a stale localStorage id.
 */
export const BROWSER_PERSISTENCE = {
  persistence: "localStorage+cookie",
  cross_subdomain_cookie: true,
  cookieWinsOnConflict: true,
} as const;

type PostHogClient = {
  capture: (event: string, properties?: Record<string, unknown>) => void;
  captureException: (error: unknown, properties?: Record<string, unknown>) => void;
  identify: (id: string, properties?: Record<string, unknown>) => void;
  reset: () => void;
  register: (properties: Record<string, unknown>) => void;
};

type SessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type IdentityRequest =
  | { type: "identify"; userId: string; properties: Record<string, string> }
  | { type: "reset" };

let client: PostHogClient | null = null;
let pending: IdentityRequest | null = null;

/**
 * Reset only after a signed-in user leaves: resetting an anonymous hop from
 * the marketing site would mint a new distinct_id over the shared cookie.
 */
export function sessionIdentityChange(
  previousUserId: string | null,
  user: SessionUser | null,
): { type: "identify"; user: SessionUser } | { type: "reset" } | { type: "none" } {
  if (user) return { type: "identify", user };
  if (previousUserId) return { type: "reset" };
  return { type: "none" };
}

/** Whether to load posthog-js: never in local mode, never without a token. */
export function shouldStartErrorTracking(health: {
  mode?: string;
  posthog?: { apiKey?: string | null };
}): boolean {
  if (health.mode !== "multi") return false;
  return Boolean(health.posthog?.apiKey?.trim());
}

export function captureException(error: unknown, properties?: Record<string, unknown>): void {
  client?.captureException(error instanceof Error ? error : new Error(String(error)), properties);
}

export function captureArtifactsTabOpened(projectId: string): void {
  client?.capture("artifacts_tab_opened", { project_id: projectId });
}

export function captureArtifactOpened(properties: {
  source: "tab" | "card_panel";
  project_id: string;
  feature_id: string;
  artifact_id: string;
  kind: string;
}): void {
  client?.capture("artifact_opened", properties);
}

function identityProperties(traits?: { email?: string | null; name?: string | null }): Record<string, string> {
  return {
    ...(traits?.email ? { email: traits.email } : {}),
    ...(traits?.name ? { name: traits.name } : {}),
  };
}

function applyIdentity(target: PostHogClient, request: IdentityRequest): void {
  if (request.type === "reset") {
    target.reset();
    return;
  }
  target.identify(request.userId, request.properties);
}

export function identifyUser(
  userId: string,
  traits?: { email?: string | null; name?: string | null },
): void {
  const request: IdentityRequest = { type: "identify", userId, properties: identityProperties(traits) };
  if (!client) {
    pending = request;
    return;
  }
  applyIdentity(client, request);
}

export function resetUser(): void {
  if (!client) {
    pending = { type: "reset" };
    return;
  }
  pending = null;
  client.reset();
}

function attachClient(next: PostHogClient): void {
  client = next;
  if (!pending) return;
  applyIdentity(client, pending);
  pending = null;
}

/** Turns on exception autocapture; idempotent, and off without a server or key. */
export async function startErrorTracking(): Promise<void> {
  if (client || typeof window === "undefined") return;
  try {
    const res = await fetch("/api/health");
    if (!res.ok) return;
    const body = (await res.json()) as {
      mode?: string;
      posthog?: { apiKey: string; host: string; environment: string };
    };
    const cfg = body.posthog;
    if (!shouldStartErrorTracking(body) || !cfg?.apiKey) return;
    const { default: posthog } = await import("posthog-js");
    posthog.init(cfg.apiKey, {
      api_host: cfg.host || "https://us.i.posthog.com",
      capture_exceptions: true,
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      ...BROWSER_PERSISTENCE,
    });
    posthog.register({
      environment: cfg.environment,
      bento_mode: body.mode,
    });
    attachClient(posthog);
  } catch {
    // Error tracking is optional. A console that cannot reach the
    // server already has its own unreachable screen.
  }
}
