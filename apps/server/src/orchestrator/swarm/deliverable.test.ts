import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleDocument, documentPathFor, shiftHeadings } from "./deliverable.js";

/**
 * The assembled outline must be the plan's, and a section's own headings
 * (each opens with an h1) must nest under the heading the plan gave it.
 */

test("the document's outline is the plan's outline", () => {
  const document = assembleDocument({
    title: "Migrating off the legacy queue",
    goal: "Write the case for moving, and what moving involves.",
    preamble: "# Overview\n\nThree parts: why, how, and what it costs.",
    sections: [
      { title: "Why", depth: 0, body: null, note: "" },
      { title: "What it costs us today", depth: 1, body: "The queue drops messages under load." },
      { title: "How", depth: 0, body: null, note: "" },
      { title: "The migration itself", depth: 1, body: "# Steps\n\nOne consumer at a time." },
    ],
  });

  const headings = document
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => line.replace(/ .*/, "").length + " " + line.replace(/^#+ /, ""));

  assert.deepEqual(headings, [
    "1 Migrating off the legacy queue",
    "2 Overview",
    "2 Why",
    "3 What it costs us today",
    "2 How",
    "3 The migration itself",
    "4 Steps",
  ]);
  assert.match(document, /Write the case for moving/, "the goal is in it");
  assert.match(document, /One consumer at a time\./, "and every section's prose");
});

test("a section that was never written says so rather than vanishing", () => {
  /** A section the plan promised and nobody wrote shows as a gap. */
  const document = assembleDocument({
    title: "A document",
    goal: "",
    preamble: null,
    sections: [
      { title: "Written", depth: 0, body: "Here it is." },
      { title: "Not written", depth: 0, body: null, note: "This section is failed, so nothing has been written for it yet." },
    ],
  });
  assert.match(document, /## Not written/);
  assert.match(document, /This section is failed/);
});

test("a section's own headings are moved under the one the plan gave it", () => {
  assert.equal(shiftHeadings("# Top\n\ntext\n\n## Under", 2), "### Top\n\ntext\n\n#### Under");
  assert.equal(shiftHeadings("### Already deep", 2), "### Already deep", "nothing moves when it does not have to");
  assert.equal(shiftHeadings("no headings here", 2), "no headings here");
  // Six is as deep as markdown goes, so nothing is pushed past it.
  assert.equal(shiftHeadings("###### Deepest", 5), "###### Deepest");
});

test("a hash inside a fenced block is a comment, not a heading", () => {
  /** Hash lines inside a code fence are shell comments, not headings. */
  const shifted = shiftHeadings("# Title\n\n```sh\n# install it first\npnpm install\n```", 1);
  assert.match(shifted, /^## Title/);
  assert.match(shifted, /\n# install it first\n/, "the comment is untouched");
});

test("the document's path comes from the swarm's slug", () => {
  assert.equal(documentPathFor({ slug: "queue-migration" }), "docs/queue-migration.md");
});
