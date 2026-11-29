import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const page = fs.readFileSync(path.resolve(import.meta.dirname, "../web/index.html"), "utf8");
const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

test("the finish page's policy allows exactly its own inline style and script", () => {
  const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(page)?.[1];
  assert.ok(policy, "the page states its own policy");
  assert.match(policy, /default-src 'none'/);
  const style = /<style>([\s\S]*?)<\/style>/.exec(page)?.[1] ?? "";
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
  assert.ok(policy.includes(`style-src ${hash(style)}`), "the style hash matches the style; recompute it after an edit");
  assert.ok(policy.includes(`script-src ${hash(script)}`), "the script hash matches the script; recompute it after an edit");
});

test("the finish page names every result the MCP callback redirects with", () => {
  const routes = fs.readFileSync(path.resolve(import.meta.dirname, "../../../server/src/routes/mcp.ts"), "utf8");
  const results = new Set([...routes.matchAll(/outcome\(c, "([a-z_]+)"\)/g)].map((m) => m[1]));
  assert.ok(results.has("connected"));
  for (const result of results) {
    assert.ok(page.includes(`id="r-${result}"`), `a section for ${result}`);
    assert.ok(page.includes(`"${result}"`), `${result} is in the script's list`);
  }
});

test("the finish page asks for nothing outside itself and writes no query text into the page", () => {
  assert.doesNotMatch(page, /\b(src|href)="(?!data:,)/);
  assert.doesNotMatch(page, /innerHTML|outerHTML|textContent|document\.write|insertAdjacent/);
});
