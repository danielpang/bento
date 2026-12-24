import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutPictures } from "./transcript.js";

test("a transcript row leaves out the pictures its event carried and nothing else", () => {
  const picture = "/9j/4AAQ".repeat(1_000);
  const said = "a long answer in words. ".repeat(500);
  const kept = withoutPictures({
    type: "message",
    role: "assistant",
    text: said,
    raw: { content: [{ type: "image", data: picture, mimeType: "image/jpeg" }, { url: `data:image/png;base64,${picture}` }, { id: "toolu_01" }] },
  });
  assert.deepEqual(kept, {
    type: "message",
    role: "assistant",
    text: said,
    raw: { content: [{ type: "image", data: "(picture)", mimeType: "image/jpeg" }, { url: "(picture)" }, { id: "toolu_01" }] },
  });
});
