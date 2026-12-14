import { test } from "node:test";
import assert from "node:assert/strict";
import { hashGrantToken } from "./grants.js";

// Only the pure token helpers are tested here; the mint, revoke and extend
// lifecycle is in gateway.e2e.test.ts.

test("the token hash is a stable sha256 hex digest", () => {
  const hash = hashGrantToken("bmg_example-token");
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, hashGrantToken("bmg_example-token"), "hashing is deterministic");
  assert.notEqual(hash, hashGrantToken("bmg_other-token"), "different tokens hash differently");
});
