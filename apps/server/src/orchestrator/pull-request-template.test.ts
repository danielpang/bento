import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PULL_REQUEST_TEMPLATE, storedPullRequestTemplate } from "@bento/core";
import { defaultFeaturePullRequestBody } from "./publish.js";
import { threadTools } from "./project-chat-prompt.js";

test("Bento's default template asks what changed, how, and how to test it", () => {
  assert.match(DEFAULT_PULL_REQUEST_TEMPLATE, /What changes does this PR add\?/);
  assert.match(DEFAULT_PULL_REQUEST_TEMPLATE, /How did we implement the changes\?/);
  assert.match(DEFAULT_PULL_REQUEST_TEMPLATE, /How can we test the changes\?/);
});

test("an empty template, or the default itself, is stored as the default so a later default reaches it", () => {
  assert.equal(storedPullRequestTemplate(null), null);
  assert.equal(storedPullRequestTemplate("   \n"), null);
  assert.equal(storedPullRequestTemplate(`\n${DEFAULT_PULL_REQUEST_TEMPLATE}\n`), null);
  assert.equal(storedPullRequestTemplate("  ## Summary\n"), "## Summary");
});

test("a pull request opens with the template for a person to fill, and says Bento opened it", () => {
  const body = defaultFeaturePullRequestBody("Add search", "## Summary\n", false);
  assert.equal(body, '## Summary\n\n---\n\nOpened by Bento for "Add search".');
  const draft = defaultFeaturePullRequestBody("Add search", "## Summary", true);
  assert.match(draft, /^## Summary\n\n---\n\nOpened by Bento for "Add search"\.\n\nThis pull request is a draft/);
  assert.equal(defaultFeaturePullRequestBody("Add search", null, false), 'Opened by Bento for "Add search".');
});

test("a thread sends its description file with open_pull_request, and only a chat's thread can tell a coordinator", () => {
  const own = threadTools("/workspace/pull-request.md", false);
  assert.match(own, /--data-urlencode "description@\/workspace\/pull-request\.md"/);
  assert.doesNotMatch(own, /tell_coordinator/);
  assert.match(threadTools("/workspace/pull-request.md", true), /tell_coordinator.*text=YOUR UPDATE/);
});
