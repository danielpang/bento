import assert from "node:assert/strict";
import test from "node:test";
import {
  agentRunPrompt,
  compactTranscript,
  forgetsBetweenRuns,
  hasNoLiveTranscript,
  quietRunMessage,
  continuedRunIds,
  liveIdleSeconds,
  plannerHoldSeconds,
  withoutBootSteps,
  shouldHoldLiveSession,
  shouldHoldPlannerSession,
} from "./conversation.js";

test("a fresh stage run is the stage prompt", () => {
  assert.equal(
    agentRunPrompt({ cli: "codex", followUp: null, stagePrompt: "Implement the feature.", resume: false }),
    "Implement the feature.",
  );
  assert.equal(
    agentRunPrompt({ cli: "codex", followUp: "", stagePrompt: "Implement the feature.", resume: true }),
    "Implement the feature.",
  );
});

test("a resumed session is the follow-up alone", () => {
  assert.equal(
    agentRunPrompt({
      cli: "codex",
      followUp: "Please add a test.",
      stagePrompt: "Stage context",
      resume: true,
    }),
    "Please add a test.",
  );
});

test("a judge keeps its own prompt even without a session", () => {
  assert.equal(
    agentRunPrompt({
      cli: "claude-code",
      followUp: "You are the completion judge. VERDICT.",
      stagePrompt: "Stage context",
      resume: false,
      compacted: "you: please ship it",
      role: "judge",
    }),
    "You are the completion judge. VERDICT.",
  );
});

/**
 * A rebase prompt is a complete instruction. Prepended stage context
 * told a cold-session agent to do the stage's work again, and the
 * force push after the run carried that extra work onto the pull
 * request nobody asked to grow.
 */
test("a rebase run keeps its own prompt even without a session", () => {
  assert.equal(
    agentRunPrompt({
      cli: "pool",
      followUp: "GitHub reports merge conflicts. Rebase and resolve.",
      stagePrompt: "Implement the feature from the card.",
      resume: false,
      compacted: "you: please ship it",
      role: "rebase",
    }),
    "GitHub reports merge conflicts. Rebase and resolve.",
  );
});

test("a cold follow-up carries the stage prompt, compacted history, and the new message", () => {
  const prompt = agentRunPrompt({
    cli: "codex",
    followUp: "Also handle the empty case.",
    stagePrompt: "Implement the feature from the card.",
    resume: false,
    compacted: "you: ship it\nagent: committed",
  });
  assert.match(prompt, /^Implement the feature from the card\./);
  assert.match(prompt, /Previous conversation on this card, compacted:/);
  assert.match(prompt, /you: ship it/);
  assert.match(prompt, /agent: committed/);
  assert.match(prompt, /User follow-up:\nAlso handle the empty case\.$/);
});

test("pool and dsh follow-ups stay cold even when a session id exists", () => {
  assert.equal(forgetsBetweenRuns("pool"), true);
  assert.equal(forgetsBetweenRuns("dsh"), true);
  assert.equal(forgetsBetweenRuns("codex"), false);
  assert.equal(forgetsBetweenRuns("muse"), false);
  assert.equal(hasNoLiveTranscript("dsh"), true);
  assert.equal(hasNoLiveTranscript("fx"), true);
  assert.equal(
    quietRunMessage("fx"),
    "fx does not output messages while it is processing the prompt. fx prints one final message when the run ends.",
  );
  assert.equal(hasNoLiveTranscript("pool"), false);
  assert.equal(hasNoLiveTranscript("codex"), false);
  assert.equal(hasNoLiveTranscript("muse"), false);
  const prompt = agentRunPrompt({
    cli: "pool",
    followUp: "Please also add a test.",
    stagePrompt: "Implement the feature from the card.",
    resume: true,
  });
  assert.match(prompt, /^Implement the feature from the card\./);
  assert.match(prompt, /User follow-up:\nPlease also add a test\.$/);
  assert.doesNotMatch(prompt, /compacted/);
});

test("compactTranscript keeps the newest turns inside the budget", () => {
  const compacted = compactTranscript(
    [
      { role: "user", text: "first" },
      { role: "assistant", text: "ok" },
      { role: "user", text: "second" },
      { role: "assistant", text: "done" },
    ],
    40,
  );
  assert.match(compacted, /you: second/);
  assert.match(compacted, /agent: done/);
  assert.doesNotMatch(compacted, /first/);
});

test("compactTranscript trims an oversize oldest line rather than dropping the newest", () => {
  const compacted = compactTranscript([{ role: "assistant", text: "A".repeat(80) }], 30);
  assert.match(compacted, /^agent: A+/);
  assert.ok(compacted.endsWith("..."));
  assert.ok(compacted.length <= 30);
});

test("compactTranscript skips empty turns", () => {
  assert.equal(compactTranscript([{ role: "user", text: "  " }]), "");
  assert.equal(
    compactTranscript([
      { role: "user", text: "  hi  \n there " },
      { role: "assistant", text: "ok" },
    ]),
    "you: hi there\nagent: ok",
  );
});

test("a live session holds only a successful turn on a manual stage", () => {
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "manual", idleSec: 90 }), true);
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "auto", idleSec: 90 }), false);
  assert.equal(shouldHoldLiveSession({ ok: false, role: "stage", gateType: "manual", idleSec: 90 }), false);
  assert.equal(shouldHoldLiveSession({ ok: true, role: "judge", gateType: "manual", idleSec: 90 }), false);
  // A rebase run's finish is what triggers the force push; holding the
  // session open would delay the publish it exists for.
  assert.equal(shouldHoldLiveSession({ ok: true, role: "rebase", gateType: "manual", idleSec: 90 }), false);
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "manual", idleSec: 0 }), false);
});

/**
 * A session's runs name the pipeline's first stage as bookkeeping. On
 * a pipeline that opens with an automatic stage, reading the hold off
 * that stage closed the agent after every answer, so each reply to a
 * session started a new run.
 */
test("a session holds its agent whatever gate its bookkeeping stage has", () => {
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "auto", idleSec: 90, session: true }), true);
  assert.equal(shouldHoldLiveSession({ ok: false, role: "stage", gateType: "auto", idleSec: 90, session: true }), false);
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "auto", idleSec: 0, session: true }), false);
  assert.equal(shouldHoldLiveSession({ ok: true, role: "stage", gateType: "auto", idleSec: 90, session: false }), false);
});

test("a held session waits half an hour on this machine and ninety seconds in a hosted sandbox", () => {
  assert.equal(liveIdleSeconds({ provider: "local-process" }), 30 * 60);
  assert.equal(liveIdleSeconds({ provider: "docker" }), 30 * 60);
  assert.equal(liveIdleSeconds({ provider: "sprite" }), 90);
  assert.equal(liveIdleSeconds({ provider: "modal" }), 90);
  // A configured value is the operator's answer for every driver, zero included.
  assert.equal(liveIdleSeconds({ configured: 0, provider: "local-process" }), 0);
  assert.equal(liveIdleSeconds({ configured: 600, provider: "sprite" }), 600);
});

/**
 * A session carried in from another stage holds the conversation, and
 * has never been told what this stage is for.
 */
test("a follow-up on a session carried from another stage brings the stage's prompt and no compacted history", () => {
  const prompt = agentRunPrompt({
    cli: "claude-code",
    followUp: "Use the smaller fix.",
    stagePrompt: "Review the change.",
    resume: true,
    carried: true,
    compacted: "you: earlier\nagent: earlier answer",
  });
  assert.equal(prompt, "Review the change.\n\nUser follow-up:\nUse the smaller fix.");
  // With no follow-up the stage prompt is the whole message, as on any fresh stage run.
  assert.equal(
    agentRunPrompt({ cli: "claude-code", followUp: null, stagePrompt: "Review the change.", resume: true, carried: true }),
    "Review the change.",
  );
  // The same stage's session already has the instructions.
  assert.equal(
    agentRunPrompt({ cli: "claude-code", followUp: "Use the smaller fix.", stagePrompt: "Review the change.", resume: true }),
    "Use the smaller fix.",
  );
});

test("a planner session holds only a successful turn of a running swarm with leaves in progress", () => {
  assert.equal(shouldHoldPlannerSession({ ok: true, swarmStatus: "running", leavesInProgress: 2, idleSec: 900 }), true);
  // Nobody to wait for: the next wake starts a run the ordinary way.
  assert.equal(shouldHoldPlannerSession({ ok: true, swarmStatus: "running", leavesInProgress: 0, idleSec: 900 }), false);
  // A swarm paused on a question would bill a machine for a planner
  // waiting on a person.
  assert.equal(shouldHoldPlannerSession({ ok: true, swarmStatus: "paused", leavesInProgress: 2, idleSec: 900 }), false);
  assert.equal(shouldHoldPlannerSession({ ok: true, swarmStatus: "planning", leavesInProgress: 2, idleSec: 900 }), false);
  assert.equal(shouldHoldPlannerSession({ ok: false, swarmStatus: "running", leavesInProgress: 2, idleSec: 900 }), false);
  assert.equal(shouldHoldPlannerSession({ ok: true, swarmStatus: "running", leavesInProgress: 2, idleSec: 0 }), false);
});

test("a follow-up answered in the session the last run left continues the conversation", () => {
  const runs = [
    { id: "start", role: "stage", prompt: "", agentProfileId: "eng", cliSessionId: "s1" },
    { id: "reply", role: "stage", prompt: "also the empty case", agentProfileId: "eng", cliSessionId: "s1" },
    { id: "judge", role: "judge", prompt: "Judge it.", agentProfileId: "judge", cliSessionId: "j1" },
    { id: "again", role: "stage", prompt: "one more thing", agentProfileId: "eng", cliSessionId: "s1" },
    // The next stage's own start is new work, with or without the session.
    { id: "review", role: "stage", prompt: "", agentProfileId: "eng", cliSessionId: "s1" },
    // A different agent answering is somebody new, whatever was said.
    { id: "other", role: "stage", prompt: "take over", agentProfileId: "qa", cliSessionId: null },
    // Nothing to continue: the run before recorded no session.
    { id: "cold", role: "stage", prompt: "hello again", agentProfileId: "qa", cliSessionId: null },
    { id: "rebase", role: "rebase", prompt: "Rebase.", agentProfileId: "qa", cliSessionId: "q1" },
  ];
  assert.deepEqual([...continuedRunIds(runs)], ["reply", "again"]);
  assert.equal(continuedRunIds([]).size, 0);
});

test("a continued run's boot steps are dropped, except while it is still coming up", () => {
  const step = (text: string) => ({ type: "message", role: "system", text, progress: true });
  const said = (role: string, text: string) => ({ type: "message", role, text });
  const booting = [said("user", "and the empty case"), step("Starting sandbox."), step("Starting agent.")];
  assert.deepEqual(withoutBootSteps(booting, false), booting, "the only sign of life while the agent comes up");
  assert.deepEqual(withoutBootSteps(booting, true), [said("user", "and the empty case")]);
  const answered = [...booting, step("Agent started."), said("assistant", "Done.")];
  assert.deepEqual(withoutBootSteps(answered, false), [said("user", "and the empty case"), said("assistant", "Done.")]);
  // A line somebody should keep reading is not a step and stays.
  const warned = [step("Starting sandbox."), said("system", "Failed to provision sandbox, retrying."), step("Starting sandbox.")];
  assert.deepEqual(withoutBootSteps(warned, true), [said("system", "Failed to provision sandbox, retrying.")]);
});

test("a planner is held half an hour on the person's own machine and three minutes on a hosted one", () => {
  assert.equal(plannerHoldSeconds({ provider: "docker" }), 1800);
  assert.equal(plannerHoldSeconds({ provider: "local-process" }), 1800);
  assert.equal(plannerHoldSeconds({ provider: "sprite" }), 180);
  assert.equal(plannerHoldSeconds({ provider: "modal" }), 180);
  // A configured value is the answer everywhere, zero included.
  assert.equal(plannerHoldSeconds({ configured: 0, provider: "docker" }), 0);
  assert.equal(plannerHoldSeconds({ configured: 600, provider: "sprite" }), 600);
});
