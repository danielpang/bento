import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDER_API_KEYS as SERVER_PROVIDER_API_KEYS } from "@bento/core";
import { PROVIDER_API_KEYS, PROVIDER_TABS, hasProviderKey } from "./provider-tabs.js";

test("Model provider keys puts Vercel AI Gateway last", () => {
  const ids = PROVIDER_TABS.map((tab) => tab.id);
  assert.equal(ids.at(-1), "vercel");
  const gateway = PROVIDER_TABS.find((tab) => tab.id === "vercel");
  assert.deepEqual(gateway, {
    id: "vercel",
    label: "Vercel AI Gateway",
    keys: ["AI_GATEWAY_API_KEY"],
  });
});

test("the onboarding provider step counts an API key, not a base URL alone", () => {
  assert.equal(hasProviderKey(["ANTHROPIC_API_KEY"]), true);
  assert.equal(hasProviderKey(["OPENROUTER_API_KEY", "GITHUB_TOKEN"]), true);
  assert.equal(hasProviderKey(["ANTHROPIC_BASE_URL", "GITHUB_TOKEN"]), false);
  assert.equal(hasProviderKey([]), false);
});

test("the server's provider keys are the console's, so onboarding agrees on both sides", () => {
  assert.deepEqual([...SERVER_PROVIDER_API_KEYS].sort(), [...PROVIDER_API_KEYS].sort());
});
