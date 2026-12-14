import assert from "node:assert/strict";
import { test } from "node:test";
import { pullRequestStateOf } from "./feature-prs.js";

/**
 * GitHub reports a merged pull request as closed, so state alone cannot tell
 * merged from closed.
 */
test("a merged pull request is not just a closed one", () => {
  assert.equal(pullRequestStateOf({ state: "closed", merged: true }), "merged");
  assert.equal(pullRequestStateOf({ state: "open", merged: false }), "open");
  assert.equal(pullRequestStateOf({ state: "closed", merged: false }), "closed");
});
