import assert from "node:assert/strict";
import test from "node:test";
import { keyLabel, visibleShortcutGroups } from "./keyboard-shortcuts.js";
import { settingsSections } from "./settings-tabs.js";

test("N for a new card is listed for everyone", () => {
  const board = visibleShortcutGroups(false).find((g) => g.title === "Board");
  assert.ok(board?.shortcuts.some((s) => s.action === "New card" && s.keys[0]?.[0] === "N"));
});

test("keys that only work for beta testers are listed only for them", () => {
  const listed = (beta: boolean) => visibleShortcutGroups(beta).flatMap((g) => g.shortcuts.map((s) => s.action));
  assert.ok(!listed(false).includes("Find a card or action"));
  assert.ok(listed(true).includes("Find a card or action"));
  assert.ok(!visibleShortcutGroups(false).some((g) => g.shortcuts.length === 0), "no empty group");
});

test("Mod reads as the platform's command key", () => {
  assert.equal(keyLabel("Mod", true), "⌘");
  assert.equal(keyLabel("Mod", false), "Ctrl");
  assert.equal(keyLabel("N", true), "N");
});

test("every mode has the Keyboard shortcuts tab", () => {
  for (const mode of ["local", "multi"] as const) {
    assert.ok(settingsSections(mode, { hasBilling: false, requested: "appearance" }).some((t) => t.id === "shortcuts"));
  }
});
