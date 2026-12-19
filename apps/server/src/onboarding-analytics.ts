import { PROVIDER_API_KEYS } from "@bento/core";
import type { Analytics } from "./analytics.js";
import { captureQuietly } from "./analytics.js";

/** Durable onboarding milestones, keyed by the signed-in user. */

export type OnboardingOutcome = "completed" | "skipped";

export function isProviderApiKey(name: string): boolean {
  return (PROVIDER_API_KEYS as readonly string[]).includes(name);
}

export function captureOrganizationCreated(
  analytics: Analytics | null | undefined,
  userId: string,
  organizationId: string,
): void {
  captureQuietly(analytics, {
    event: "organization created",
    userId,
    organizationId,
    properties: {
      $set: { has_organization: true },
      $set_once: { first_organization_at: new Date().toISOString() },
    },
  });
}

export function captureOrganizationJoined(
  analytics: Analytics | null | undefined,
  userId: string,
  organizationId: string,
  role?: string,
): void {
  captureQuietly(analytics, {
    event: "organization joined",
    userId,
    organizationId,
    properties: {
      ...(role ? { role } : {}),
      $set: { has_organization: true },
      $set_once: { first_organization_at: new Date().toISOString() },
    },
  });
}

export function captureProjectCreated(
  analytics: Analytics | null | undefined,
  input: { userId: string; organizationId?: string | null; projectId: string; repositoryCount: number },
): void {
  captureQuietly(analytics, {
    event: "project created",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      project_id: input.projectId,
      repository_count: input.repositoryCount,
      $set: { has_project: true },
      $set_once: { first_project_at: new Date().toISOString() },
    },
  });
  if (input.repositoryCount > 0) {
    captureRepositoryAdded(analytics, {
      userId: input.userId,
      organizationId: input.organizationId ?? null,
      projectId: input.projectId,
      repositoryCount: input.repositoryCount,
      source: "project",
    });
  }
}

export function captureRepositoryAdded(
  analytics: Analytics | null | undefined,
  input: {
    userId: string;
    organizationId?: string | null;
    projectId: string;
    repositoryCount: number;
    source: "project" | "project_settings";
  },
): void {
  captureQuietly(analytics, {
    event: "repository added",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      project_id: input.projectId,
      repository_count: input.repositoryCount,
      source: input.source,
      $set: { has_repository: true },
      $set_once: { first_repository_at: new Date().toISOString() },
    },
  });
}

export function captureGithubConnected(
  analytics: Analytics | null | undefined,
  input: { userId: string; organizationId?: string | null; method: "app" | "token" },
): void {
  captureQuietly(analytics, {
    event: "github connected",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      method: input.method,
      $set: { github_connected: true },
      $set_once: { first_github_connected_at: new Date().toISOString() },
    },
  });
}

export function captureProviderConnected(
  analytics: Analytics | null | undefined,
  input: {
    userId: string;
    organizationId?: string | null;
    method: "api_key" | "subscription";
    provider: string;
    scope?: "user" | "org";
  },
): void {
  captureQuietly(analytics, {
    event: "provider connected",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      method: input.method,
      provider: input.provider,
      ...(input.scope ? { scope: input.scope } : {}),
      $set: { provider_connected: true },
      $set_once: { first_provider_connected_at: new Date().toISOString() },
    },
  });
}

export function captureOnboardingCompleted(
  analytics: Analytics | null | undefined,
  input: { userId: string; organizationId?: string | null; source: "walkthrough" | "already_set_up" },
): void {
  const at = new Date().toISOString();
  captureQuietly(analytics, {
    event: "onboarding completed",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      source: input.source,
      $set: { onboarding_status: "completed", onboarding_completed_at: at },
      $set_once: { first_onboarding_completed_at: at },
    },
  });
}

export function captureOnboardingSkipped(
  analytics: Analytics | null | undefined,
  input: { userId: string; organizationId?: string | null; source: "intro" | "walkthrough" | "settings" | "unknown" },
): void {
  const at = new Date().toISOString();
  captureQuietly(analytics, {
    event: "onboarding skipped",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      source: input.source,
      $set: { onboarding_status: "skipped", onboarding_skipped_at: at },
      $set_once: { first_onboarding_skipped_at: at },
    },
  });
}

export function captureOnboardingReenabled(
  analytics: Analytics | null | undefined,
  input: { userId: string; organizationId?: string | null },
): void {
  captureQuietly(analytics, {
    event: "onboarding reenabled",
    userId: input.userId,
    organizationId: input.organizationId ?? null,
    properties: {
      $set: { onboarding_status: "in_progress" },
    },
  });
}

/** Completing is only the walkthrough Finish. Anything else that turns it off is a skip. */
export function onboardingDecision(
  walkthrough: boolean,
  outcome: OnboardingOutcome | undefined,
): "reenabled" | OnboardingOutcome {
  if (walkthrough) return "reenabled";
  return outcome === "completed" ? "completed" : "skipped";
}
