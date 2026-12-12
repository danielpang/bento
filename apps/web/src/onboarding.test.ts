import assert from "node:assert/strict";
import test from "node:test";
import { MISSING_CREDENTIALS, MISSING_REPOSITORY, onboardingMissing, onboardingWarning } from "./onboarding.js";

const ready = { hasProjects: true, repoCount: 1, hasKey: true, subscriptions: 0 };

test("nothing is missing once there is a repository and a way to run", () => {
  assert.deepEqual(onboardingMissing(ready), []);
  assert.equal(onboardingWarning([]), null);
});

test("a subscription is enough to run on, without a key", () => {
  assert.deepEqual(onboardingMissing({ ...ready, hasKey: false, subscriptions: 1 }), []);
  assert.deepEqual(onboardingMissing({ ...ready, hasKey: false, subscriptions: 0 }), [MISSING_CREDENTIALS]);
});

test("no project, or a project with no repository, is a missing repository", () => {
  assert.deepEqual(onboardingMissing({ ...ready, hasProjects: false, repoCount: null }), [MISSING_REPOSITORY]);
  assert.deepEqual(onboardingMissing({ ...ready, repoCount: 0 }), [MISSING_REPOSITORY]);
});

test("a fact still being read is never counted as missing", () => {
  assert.deepEqual(onboardingMissing({ ...ready, repoCount: null, hasKey: null, subscriptions: 0 }), []);
  assert.deepEqual(onboardingMissing({ ...ready, hasKey: false, subscriptions: null }), []);
});

test("the warning names everything missing", () => {
  const text = onboardingWarning([MISSING_REPOSITORY, MISSING_CREDENTIALS]) ?? "";
  assert.match(text, /^Agents need a repository to work in and a model provider key or a connected subscription to run on\./);
});
