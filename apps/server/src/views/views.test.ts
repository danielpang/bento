import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkView } from "./check.js";
import { VIEWS_REFERENCE } from "./reference-text.js";
import { REPLY_DIAGRAM_LINE, replyShapeLine } from "./teach.js";

const REGENERATE = "Run apps/desktop/scripts/views-for-server.sh and commit what it writes.";

test("the reference the server hands out is docs/views.md", () => {
  const written = readFileSync(new URL("../../../../docs/views.md", import.meta.url), "utf8");
  assert.equal(VIEWS_REFERENCE, written, REGENERATE);
});

test("every example in the reference draws as written", () => {
  const examples = VIEWS_REFERENCE.split("```view\n").slice(1).map((rest) => rest.split("\n```")[0]!);
  assert.ok(examples.length >= 5);
  for (const example of examples) assert.equal(checkView(example), "This view draws as written.", example);
});

test("a view with a mistake is told where it is", () => {
  const said = checkView("```view\n<Card>\nWords.\n<Sparkle>hi</Sparkle>\n</Card>\n```");
  assert.match(said, /^This view draws, but not as written:/);
  assert.match(said, /- Line 3: <Sparkle> is not a tag\./);
});

test("the reader is called again and again without losing its memory", () => {
  for (let i = 0; i < 200; i++) assert.equal(checkView(`<Card title="${"é".repeat(i)}">ok</Card>`), "This view draws as written.");
  assert.match(checkView(""), /^Nothing was checked/);
  assert.match(checkView("x".repeat(600 * 1024)), /^This view will not draw/);
});

test("a run with no views is only told about diagrams", () => {
  assert.equal(replyShapeLine(null), REPLY_DIAGRAM_LINE);
  const taught = replyShapeLine({ reference: "/work/.bento-views/views.md", check: null });
  assert.match(taught, /\/work\/\.bento-views\/views\.md/);
  assert.doesNotMatch(taught, /To check a view/);
  assert.match(replyShapeLine({ reference: "/w/views.md", check: "curl X" }), /To check a view[^\n]*\ncurl X$/);
});

test("an answer's views are found and counted by how they turn out", async () => {
  const { asWrittenShare, emptyTally, tallyAnswer, viewBlocks } = await import("./measure.js");
  const answer = ["Here.", "```view", "<Card>ok</Card>", "```", "And.", "~~~view", "<Sparkle>no</Sparkle>", "~~~", "```ts", "<Card>", "```", "```view", "<Card>never closed"].join("\n");
  assert.deepEqual(viewBlocks(answer), ["<Card>ok</Card>", "<Sparkle>no</Sparkle>"]);
  const tally = emptyTally();
  tallyAnswer(tally, answer);
  tallyAnswer(tally, "Yes.");
  tallyAnswer(tally, "word ".repeat(200));
  assert.deepEqual(tally, { answers: 2, withViews: 1, views: 2, asWritten: 1, putRight: 1, refused: 0 });
  assert.equal(asWrittenShare(tally), 0.5);
  assert.equal(asWrittenShare(emptyTally()), null);
});
