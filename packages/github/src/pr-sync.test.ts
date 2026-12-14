import assert from "node:assert/strict";
import { test } from "node:test";
import type { Octokit } from "@octokit/rest";
import { fitPullRequestBody, GITHUB_BODY_MAX_CHARS, mergePullRequestVia, pullRequestMarker } from "./pr-sync.js";

test("fitPullRequestBody keeps a short body and cuts a long one to GitHub's limit", () => {
  assert.equal(fitPullRequestBody("short", "\n\nmarker"), "short\n\nmarker");

  const marker = pullRequestMarker("abc");
  const fitted = fitPullRequestBody("x".repeat(100_000), marker);
  assert.equal(fitted.length, GITHUB_BODY_MAX_CHARS);
  assert.ok(fitted.endsWith(`allows.)${marker}`));

  const emoji = fitPullRequestBody("😀".repeat(40_000));
  assert.ok(emoji.length <= GITHUB_BODY_MAX_CHARS);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji));
});

test("pullRequestMarker is stable for idempotency checks", () => {
  assert.equal(pullRequestMarker("row-1"), "<!-- bento-pr-update:row-1 -->");
});

test("a merge uses the first method the repository allows, and gives GitHub's reason when none does", async () => {
  const ref = { owner: "o", repo: "r", prNumber: 7 };
  const stub = (pr: Record<string, unknown>, refuse: (method: string) => { status: number; message: string } | null) => {
    const tried: string[] = [];
    const octokit = {
      pulls: {
        get: async () => ({ data: { state: "open", merged: false, draft: false, node_id: "PR_1", ...pr } }),
        merge: async ({ merge_method }: { merge_method: string }) => {
          tried.push(merge_method);
          const refusal = refuse(merge_method);
          if (refusal) throw Object.assign(new Error(refusal.message), refusal);
        },
      },
      graphql: async (query: string) => {
        tried.push(query.includes("convertPullRequestToDraft") ? "to-draft" : "ready");
      },
    } as unknown as Octokit;
    return { octokit, tried };
  };

  const squashOff = stub({}, (m) => (m === "squash" ? { status: 405, message: "Squash merges are not allowed on this repository." } : null));
  assert.deepEqual(await mergePullRequestVia(squashOff.octokit, ref), { merged: true });
  assert.deepEqual(squashOff.tried, ["squash", "merge"]);

  const blocked = stub({}, () => ({ status: 405, message: "Required status check \"checks\" is expected." }));
  assert.deepEqual(await mergePullRequestVia(blocked.octokit, ref), { merged: false, reason: "Required status check \"checks\" is expected." });
  assert.deepEqual(blocked.tried, ["squash"], "a refusal that is not about the method is not retried");

  const already = stub({ state: "closed", merged: true }, () => null);
  assert.deepEqual(await mergePullRequestVia(already.octokit, ref), { merged: true });
  const closed = stub({ state: "closed" }, () => null);
  assert.deepEqual(await mergePullRequestVia(closed.octokit, ref), { merged: false, closed: true, reason: "The pull request is closed." });
  assert.deepEqual([...already.tried, ...closed.tried], []);

  const draftBlocked = stub({ draft: true }, () => ({ status: 405, message: "Required status check \"checks\" is expected." }));
  assert.equal((await mergePullRequestVia(draftBlocked.octokit, ref)).merged, false);
  assert.deepEqual(draftBlocked.tried, ["ready", "squash", "to-draft"], "a draft GitHub would not merge goes back to draft");
});
