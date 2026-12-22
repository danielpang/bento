import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_PERSISTENCE,
  captureException,
  captureOnboardingFinishClicked,
  captureOnboardingIntroShown,
  captureOnboardingIntroSkipped,
  captureOnboardingIntroStarted,
  captureOnboardingSkipClicked,
  captureOnboardingStepOpened,
  captureOnboardingStepViewed,
  captureOnboardingWalkthroughShown,
  identifyUser,
  resetUser,
  sessionIdentityChange,
  setAnalyticsClientForTests,
  shouldStartErrorTracking,
} from "./posthog.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

test("capture and identify are safe before the client starts", () => {
  captureException(new Error("boom"), { source: "test" });
  captureException("a string, not an Error");
  identifyUser("user-1", { email: "a@b.test", name: "A" });
  resetUser();
});

test("onboarding walkthrough captures are safe before the client starts", () => {
  captureOnboardingIntroShown();
  captureOnboardingIntroStarted();
  captureOnboardingIntroSkipped();
  captureOnboardingWalkthroughShown("repository");
  captureOnboardingStepViewed("github");
  captureOnboardingStepOpened("providers");
  captureOnboardingFinishClicked("pipeline");
  captureOnboardingSkipClicked({ source: "intro" });
  captureOnboardingSkipClicked({ source: "walkthrough", step: "agents" });
});

test("onboarding walkthrough captures send lowercase event names and step context", () => {
  const seen: { event: string; properties?: Record<string, unknown> }[] = [];
  setAnalyticsClientForTests({
    capture: (event, properties) => {
      seen.push({ event, properties });
    },
    captureException: () => {},
    identify: () => {},
    reset: () => {},
    register: () => {},
  });
  try {
    captureOnboardingIntroShown();
    captureOnboardingIntroStarted();
    captureOnboardingStepViewed("github");
    captureOnboardingStepOpened("github");
    captureOnboardingFinishClicked("pipeline");
    captureOnboardingSkipClicked({ source: "walkthrough", step: "repository" });
    assert.deepEqual(
      seen.map((row) => row.event),
      [
        "onboarding intro shown",
        "onboarding intro started",
        "onboarding step viewed",
        "onboarding step opened",
        "onboarding finish clicked",
        "onboarding skip clicked",
      ],
    );
    assert.deepEqual(seen[2]?.properties, { step: "github" });
    assert.deepEqual(seen[5]?.properties, { source: "walkthrough", step: "repository" });
  } finally {
    setAnalyticsClientForTests(null);
  }
});

test("a throwing browser analytics client never reaches the caller", () => {
  setAnalyticsClientForTests({
    capture: () => {
      throw new Error("blocked");
    },
    captureException: () => {},
    identify: () => {},
    reset: () => {},
    register: () => {},
  });
  try {
    captureOnboardingIntroShown();
  } finally {
    setAnalyticsClientForTests(null);
  }
});

test("artifact analytics calls are safe before the client starts", async () => {
  const { captureArtifactOpened, captureArtifactsTabOpened } = await import("./posthog.js");
  captureArtifactsTabOpened("project-1");
  captureArtifactOpened({
    source: "tab",
    project_id: "project-1",
    feature_id: "feature-1",
    artifact_id: "artifact-1",
    kind: "markdown",
  });
});

test("browser persistence shares the marketing cookie across subdomains", () => {
  assert.equal(BROWSER_PERSISTENCE.persistence, "localStorage+cookie");
  assert.equal(BROWSER_PERSISTENCE.cross_subdomain_cookie, true);
  assert.equal(BROWSER_PERSISTENCE.cookieWinsOnConflict, true);
});

test("an anonymous marketing hop does not reset identity", () => {
  assert.deepEqual(sessionIdentityChange(null, null), { type: "none" });
});

test("a signed-in session identifies the better-auth user", () => {
  const user = { id: "user-1", email: "a@b.test", name: "A" };
  assert.deepEqual(sessionIdentityChange(null, user), { type: "identify", user });
});

test("sign out after identify resets so the next person is not aliased", () => {
  assert.deepEqual(sessionIdentityChange("user-1", null), { type: "reset" });
});

test("shouldStartErrorTracking is off in local mode and without a key", () => {
  assert.equal(shouldStartErrorTracking({ mode: "local" }), false);
  assert.equal(
    shouldStartErrorTracking({ mode: "local", posthog: { apiKey: "phc_leftover_from_hosted" } }),
    false,
  );
  assert.equal(shouldStartErrorTracking({ mode: "multi" }), false);
  assert.equal(shouldStartErrorTracking({ mode: "multi", posthog: { apiKey: "   " } }), false);
  assert.equal(shouldStartErrorTracking({ mode: "multi", posthog: { apiKey: "phc_real" } }), true);
});

test("ErrorBoundary keeps the thrown error for the fallback", () => {
  const state = ErrorBoundary.getDerivedStateFromError(new Error("render failed"));
  assert.equal(state.error.message, "render failed");
});
