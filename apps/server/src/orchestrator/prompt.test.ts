import { test } from "node:test";
import assert from "node:assert/strict";
import type { features, stages } from "@bento/db";
import { buildConflictResolutionPrompt, buildSessionPrompt, buildStagePrompt, PUBLISHING_REMINDER } from "./prompt.js";
import { SESSION_TITLE_MAX, isSessionCard, sessionTitle } from "./session-card.js";

type Feature = typeof features.$inferSelect;
type Stage = typeof stages.$inferSelect;

const feature = { title: "Add search", description: "Users cannot find anything" } as Feature;
const stage = { name: "Build", slug: "build", description: "Write the code", position: 0 } as Stage;
const pullRequest = { template: "## What changes does this PR add?\n\n## How can we test the changes?", file: "/workspace/pull-request.md" };

test("the prompt tells the agent how to check its work", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [
    { name: "api", mountPath: "/workspace/api", testCommand: "pnpm test" },
  ]);
  assert.match(prompt, /Check your work by running: pnpm test/);
  assert.match(prompt, /must pass before you finish/);
});

test("each repository's own check is named with its path", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [
    { name: "api", mountPath: "/workspace/api", testCommand: "go test ./..." },
    { name: "web", mountPath: "/workspace/web", testCommand: "npm test" },
  ]);
  assert.match(prompt, /- in \/workspace\/api: go test \.\/\.\.\./);
  assert.match(prompt, /- in \/workspace\/web: npm test/);
});

test("a repository without a check adds nothing to the prompt", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [
    { name: "api", mountPath: "/workspace/api", testCommand: null },
  ]);
  assert.doesNotMatch(prompt, /Check your work/);
});

test("a repository whose check is only whitespace is treated as having none", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [
    { name: "api", mountPath: "/workspace/api", testCommand: "   " },
  ]);
  assert.doesNotMatch(prompt, /Check your work/);
});

/** "git fetch origin main and develop" fails on the word "and". */
test("the conflict prompt names every base branch as a refspec", () => {
  const prompt = buildConflictResolutionPrompt("feature/x", [
    { name: "acme/web", number: 7, defaultBranch: "main" },
    { name: "acme/api", number: 9, defaultBranch: "develop" },
  ]);
  assert.match(prompt, /git fetch origin main develop/);
  assert.doesNotMatch(prompt, /main and develop/);
  assert.match(prompt, /#7/);
  assert.match(prompt, /#9/);
});

test("the conflict prompt forbids pushing and repeats no base branch", () => {
  const prompt = buildConflictResolutionPrompt("feature/x", [
    { name: "acme/web", number: 7, defaultBranch: "main" },
    { name: "acme/api", number: 9, defaultBranch: "main" },
  ]);
  assert.match(prompt, /git fetch origin main\./);
  assert.match(prompt, /Do not push/);
  assert.match(prompt, /rebase/);
});

/** The paragraph must state both conditions. */
test("an agent with the card tools is told when not to split", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [], undefined, undefined, true);
  assert.match(prompt, /create_card/);
  assert.match(prompt, /Only split when both are true/);
  assert.match(prompt, /edit the same files/);
  assert.match(prompt, /Most cards are one change/);
});

test("an agent without the tool is never told about splitting", () => {
  // An agent told to create cards with no tool writes the parts into prose
  // and calls it done.
  const prompt = buildStagePrompt(feature, stage, [stage]);
  assert.doesNotMatch(prompt, /create_card/);
  assert.doesNotMatch(prompt, /split/i);
});

test("an agent with the card tools is asked to set the pull request text", () => {
  const publishing = buildStagePrompt(feature, { ...stage, createPr: true }, [stage], [], undefined, undefined, true, pullRequest);
  assert.match(publishing, /set_pull_request/);
  assert.match(publishing, /add_pull_request_comment/);
  assert.match(publishing, /Bento applies it when this run publishes/);
  assert.match(publishing, /write a concise summary of your work/);

  const notPublishing = buildStagePrompt(feature, { ...stage, createPr: false }, [stage], [], undefined, undefined, true, pullRequest);
  assert.match(notPublishing, /set_pull_request/);
  assert.match(notPublishing, /keeps it until the branch is published/);
});

test("an agent without the tools is never asked to set the pull request text", () => {
  // A tool that is not there must not be named.
  const prompt = buildStagePrompt(feature, { ...stage, createPr: true }, [stage]);
  assert.doesNotMatch(prompt, /set_pull_request/);
  assert.doesNotMatch(prompt, /add_pull_request_comment/);
});

test("a publishing stage without the card tools writes the description, in the team's template, to the workspace file", () => {
  const prompt = buildStagePrompt(feature, { ...stage, createPr: true }, [stage], [], undefined, undefined, false, pullRequest);
  assert.match(prompt, /Before you finish, write a description to \/workspace\/pull-request\.md/);
  assert.match(prompt, /never committed/);
  assert.match(prompt, /## What changes does this PR add\?\n\n## How can we test the changes\?/);
  assert.doesNotMatch(prompt, /set_pull_request/);
});

test("a stage with the card tools fills the same template through set_pull_request", () => {
  const prompt = buildStagePrompt(feature, { ...stage, createPr: true }, [stage], [], undefined, undefined, true, pullRequest);
  assert.match(prompt, /Before you finish, call the set_pull_request tool/);
  assert.match(prompt, /## How can we test the changes\?/);
  assert.doesNotMatch(prompt, /pull-request\.md/);
});

test("a stage that does not publish, and a session, describe the pull request only when they committed code", () => {
  const stagePrompt = buildStagePrompt(feature, { ...stage, createPr: false }, [stage], [], undefined, undefined, false, pullRequest);
  assert.match(stagePrompt, /If you committed code changes, write a description to \/workspace\/pull-request\.md/);
  const session = buildSessionPrompt([], undefined, undefined, false, null, pullRequest);
  assert.match(session, /If you committed code changes, write a description/);
  assert.match(session, /## What changes does this PR add\?/);
});

test("the merge prohibition still comes last, after the split paragraph", () => {
  const prompt = buildStagePrompt(feature, stage, [stage], [], undefined, undefined, true);
  assert.ok(prompt.indexOf("create_card") < prompt.indexOf("Stay on your branch"));
  assert.ok(prompt.trimEnd().endsWith("once this run finishes."));
});


test("stage prompts describe server-owned publication and the actual automatic PR setting", () => {
  for (const createPr of [true, false]) {
    const prompt = buildStagePrompt(feature, { ...stage, createPr }, [stage]);
    assert.match(prompt, /If the person asks you to push, push this branch/);
    assert.doesNotMatch(prompt, /do not run git push/, "a person who asks for a push gets one");
    assert.match(prompt, /Do not run gh pr create/);
    assert.match(prompt, /do not ask the user for GitHub tokens/);
    assert.match(prompt, createPr ? /Automatic PR creation is enabled/ : /Automatic PR creation is off/);
  }
});

test("a resumed session is told the current publishing rule, in place of the one it started with", () => {
  assert.match(PUBLISHING_REMINDER, /in place of anything said about it earlier/);
  assert.match(PUBLISHING_REMINDER, /If the person asks you to push, push this branch/);
  assert.match(PUBLISHING_REMINDER, /Bento pushes your new commits to it each time you finish a turn/);
  assert.doesNotMatch(PUBLISHING_REMINDER, /do not run git push/);
});

test("a session's prompt names no stage and promises no automatic pull request", () => {
  const prompt = buildSessionPrompt(
    [{ name: "api", mountPath: "/workspace/api", testCommand: "pnpm test" }],
    { name: "Claude Code (claude-sonnet-5)", skill: null },
    "/workspace/artifacts",
  );
  assert.doesNotMatch(prompt, /stage/i);
  assert.doesNotMatch(prompt, /docs\/bento/);
  assert.match(prompt, /Nothing from this conversation is published until the person opens a pull request/);
  assert.match(prompt, /The repository is checked out at \/workspace\/api/);
  assert.match(prompt, /Check your work by running: pnpm test/);
  assert.match(prompt, /Never merge into main or master/);
  // The fake agent reads these words as instructions.
  assert.doesNotMatch(prompt, /FAIL|SLOW|ARTIFACT|LIVE|VERDICT/);
});

test("a session is titled by the first line of its message, cut at a word", () => {
  assert.equal(sessionTitle("  \n Why does login loop?\nMore detail here"), "Why does login loop?");
  const long = sessionTitle("word ".repeat(40));
  assert.ok(long.length <= SESSION_TITLE_MAX, long);
  assert.ok(long.endsWith("…"));
  assert.doesNotMatch(long, /wor…$/);
});

test("only a session still in the backlog is treated as one", () => {
  assert.equal(isSessionCard({ standalone: true, currentStageId: null }), true);
  assert.equal(isSessionCard({ standalone: true, currentStageId: "stage" }), false);
  assert.equal(isSessionCard({ standalone: false, currentStageId: null }), false);
});
