import { test } from "node:test";
import assert from "node:assert/strict";
import { agentEvent, foldProgress, type AgentEvent } from "./events.js";

const step = (text: string): AgentEvent => ({ type: "message", role: "system", text, progress: true });
const note = (text: string): AgentEvent => ({ type: "message", role: "system", text });
const texts = (events: AgentEvent[]) => events.map((event) => (event.type === "message" ? event.text : event.type));

test("a run that is coming up shows one status line in plain words", () => {
  const boot = [step("Starting sandbox."), step("Installing tools."), step("Preparing repositories."), step("Starting agent.")];
  assert.deepEqual(texts(foldProgress(boot.slice(0, 1), true)), ["Starting…"]);
  assert.deepEqual(texts(foldProgress(boot.slice(0, 3), true)), ["Starting…"], "the one row stays put");
  assert.deepEqual(texts(foldProgress(boot, true)), ["Working…"]);
  assert.deepEqual(texts(foldProgress([...boot, step("Agent started.")], true)), ["Thinking…"]);
});

test("the steps are gone once anything else follows them, or the run ended", () => {
  const events = [
    step("Starting sandbox."),
    note("Failed to provision sandbox, retrying."),
    step("Starting sandbox."),
    note("pi does not support remote MCP servers yet."),
    step("Starting agent."),
    step("Agent started."),
    { type: "message", role: "assistant", text: "On it." } as AgentEvent,
    { type: "result", ok: true } as AgentEvent,
  ];
  const shown = ["Failed to provision sandbox, retrying.", "pi does not support remote MCP servers yet.", "On it.", "result"];
  assert.deepEqual(texts(foldProgress(events, true)), shown);
  assert.deepEqual(texts(foldProgress(events, false)), shown);
  assert.deepEqual(texts(foldProgress([step("Starting sandbox.")], false)), [], "a run that ended says nothing about its boot");
});

test("folding changes nothing in a transcript with no steps, and never the input", () => {
  const events = [note("Could not write a file."), note("Dependency setup needs attention.")];
  const before = structuredClone(events);
  assert.deepEqual(foldProgress(events, true), events);
  assert.deepEqual(events, before);
  const booting = [step("Starting agent.")];
  foldProgress(booting, true);
  assert.deepEqual(booting, [step("Starting agent.")]);
  assert.deepEqual(foldProgress([], true), []);
});

test("the progress mark survives the event schema, and a line without it has none", () => {
  assert.equal(agentEvent.parse(step("Installing tools.")).type, "message");
  assert.deepEqual(agentEvent.parse(step("Installing tools.")), step("Installing tools."));
  assert.equal("progress" in agentEvent.parse(note("A warning.")), false);
});
