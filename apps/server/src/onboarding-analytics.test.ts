import { test } from "node:test";
import assert from "node:assert/strict";
import { captureQuietly, type Analytics } from "./analytics.js";
import {
  captureGithubConnected,
  captureOnboardingCompleted,
  captureOnboardingSkipped,
  captureOrganizationCreated,
  captureProjectCreated,
  captureProviderConnected,
  isProviderApiKey,
  onboardingDecision,
} from "./onboarding-analytics.js";
import { recordingAnalytics } from "./test-analytics.js";

test("provider API keys are the onboarding set, never a token value", () => {
  assert.equal(isProviderApiKey("ANTHROPIC_API_KEY"), true);
  assert.equal(isProviderApiKey("GITHUB_TOKEN"), false);
  assert.equal(isProviderApiKey("sk-ant-secret"), false);
});

test("turning the walkthrough off without an outcome is a skip, so older clients still count", () => {
  assert.equal(onboardingDecision(true, undefined), "reenabled");
  assert.equal(onboardingDecision(false, "completed"), "completed");
  assert.equal(onboardingDecision(false, "skipped"), "skipped");
  assert.equal(onboardingDecision(false, undefined), "skipped");
});

test("setup milestones use the user as distinct id and never carry secrets", () => {
  const { analytics, events } = recordingAnalytics();
  captureOrganizationCreated(analytics, "user-1", "org-1");
  captureProjectCreated(analytics, {
    userId: "user-1",
    organizationId: "org-1",
    projectId: "proj-1",
    repositoryCount: 2,
  });
  captureGithubConnected(analytics, { userId: "user-1", organizationId: "org-1", method: "app" });
  captureProviderConnected(analytics, {
    userId: "user-1",
    organizationId: "org-1",
    method: "api_key",
    provider: "ANTHROPIC_API_KEY",
    scope: "user",
  });
  captureOnboardingCompleted(analytics, { userId: "user-1", organizationId: "org-1", source: "walkthrough" });
  captureOnboardingSkipped(analytics, { userId: "user-1", organizationId: "org-1", source: "intro" });

  assert.deepEqual(
    events.map((event) => event.event),
    [
      "organization created",
      "project created",
      "repository added",
      "github connected",
      "provider connected",
      "onboarding completed",
      "onboarding skipped",
    ],
  );
  for (const event of events) {
    assert.equal(event.userId, "user-1");
    const dumped = JSON.stringify(event);
    assert.equal(dumped.includes("sk-"), false);
    assert.equal(dumped.includes("ghp_"), false);
  }
  assert.equal(events[0]?.organizationId, "org-1");
  assert.equal((events[5]?.properties as { $set?: { onboarding_status?: string } }).$set?.onboarding_status, "completed");
  assert.equal((events[6]?.properties as { $set?: { onboarding_status?: string } }).$set?.onboarding_status, "skipped");
});

test("a project with no repository does not count as a repository added", () => {
  const { analytics, events } = recordingAnalytics();
  captureProjectCreated(analytics, {
    userId: "user-1",
    projectId: "proj-1",
    repositoryCount: 0,
  });
  assert.deepEqual(
    events.map((event) => event.event),
    ["project created"],
  );
});

test("captureQuietly swallows a throwing client so the request still succeeds", () => {
  const analytics: Analytics = {
    capture: () => {
      throw new Error("posthog down");
    },
    captureException: () => {},
    shutdown: async () => {},
  };
  captureQuietly(analytics, { event: "project created", userId: "user-1" });
  captureOrganizationCreated(analytics, "user-1", "org-1");
});

test("missing analytics is a no-op", () => {
  captureOrganizationCreated(null, "user-1", "org-1");
  captureQuietly(undefined, { event: "project created" });
});
