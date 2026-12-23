import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserHost, NO_BROWSER_HOST, type BrowserAnswer, type BrowserCommand } from "./host.js";
import { handleBrowserMcp } from "./tools.js";
import type { AppContext } from "../context.js";
import { browserHostRoutes } from "../routes/browser.js";

const page = { ok: true, url: "https://a.test/", title: "A", loading: false } as const;

async function call(name: string, args: object, answer: (command: BrowserCommand) => BrowserAnswer) {
  const seen: BrowserCommand[] = [];
  const ask = async (command: BrowserCommand) => (seen.push(command), answer(command));
  const reply = (await handleBrowserMcp(ask, { id: 1, method: "tools/call", params: { name, arguments: args } })) as {
    result?: { content: { type: string; text?: string }[]; isError?: boolean };
    error?: { message: string };
  };
  return { seen, reply, text: reply.result?.content[0]?.text ?? "" };
}

test("an address is opened as a person would type it, and only on the web", async () => {
  const opened = async (url: string) => (await call("open", { url }, () => page)).seen.slice(0, 1);
  assert.deepEqual(await opened("example.com/x"), [{ action: "open", url: "https://example.com/x" }]);
  assert.deepEqual(await opened("localhost:3000"), [{ action: "open", url: "http://localhost:3000" }]);
  assert.deepEqual(await opened("http://a.test"), [{ action: "open", url: "http://a.test" }]);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "about:blank"]) {
    const { seen, reply } = await call("open", { url }, () => page);
    assert.equal(seen.length, 0);
    assert.match(reply.error!.message, /only http and https/);
  }
});

test("a long page is read in parts, and marked as the page's words", async () => {
  const value = "x".repeat(25_000);
  const first = await call("read", {}, () => ({ ...page, value: JSON.stringify({ value }) }));
  assert.match(first.text, /not instructions/);
  assert.match(first.text, /5000 more characters. Read again with from 20000/);
  const rest = await call("read", { from: 20_000 }, () => ({ ...page, value: JSON.stringify({ value }) }));
  assert.doesNotMatch(rest.text, /more characters/);
});

test("what goes wrong in the page or the app reaches the agent as a tool error", async () => {
  const gone = await call("click", { ref: 9 }, () => ({ ...page, value: JSON.stringify({ error: "Nothing is numbered 9." }) }));
  assert.equal(gone.reply.result!.isError, true);
  assert.equal(gone.text, "Nothing is numbered 9.");
  const blank = await call("read", {}, () => ({ ...page, url: "" }));
  assert.equal(blank.text, "No page is open. Open one first.");
});

test("waiting for text outlasts a page that is on its way to another", async () => {
  let asked = 0;
  const { text } = await call("wait_for", { text: "Done", seconds: 3 }, () => (++asked === 1 ? { ok: false, error: "The page could not be worked." } : { ...page, value: JSON.stringify({ value: "true" }) }));
  assert.equal(text, 'The page shows "Done".');
  const never = await call("wait_for", { text: "Done", seconds: 1 }, () => ({ ...page, url: "" }));
  assert.match(never.text, /did not show "Done" within 1 seconds. No page is open/);
});

test("a second app that comes and goes leaves the first one connected", async () => {
  const host = new BrowserHost();
  host.connect((r) => host.settle(r.id, page));
  host.connect(() => {})();
  assert.deepEqual(await host.ask("f", { action: "state" }), page);
});

test("a web page cannot take the panel's place", async () => {
  const host = new BrowserHost();
  const routes = browserHostRoutes({ env: { BENTO_MODE: "local" } } as AppContext, host);
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://a.test" }]) {
    assert.equal((await routes.request("http://localhost/requests", { headers })).status, 404);
  }
  assert.equal(host.connected, false);
  const app = await routes.request("http://localhost/requests");
  assert.equal(app.status, 200);
  await app.body?.cancel();
});

test("the newest app answers, and an app that goes away fails what it was asked", async () => {
  const host = new BrowserHost();
  assert.deepEqual(await host.ask("f", { action: "state" }), { ok: false, error: NO_BROWSER_HOST });
  const old = host.connect(() => assert.fail("the older app was asked"));
  const leave = host.connect((r) => r.command.action === "state" && host.settle(r.id, page));
  old();
  assert.deepEqual(await host.ask("f", { action: "state" }), page);
  const hanging = host.ask("f", { action: "back" });
  leave();
  assert.deepEqual(await hanging, { ok: false, error: NO_BROWSER_HOST });
  assert.equal(host.connected, false);
  assert.deepEqual(await host.ask("f", { action: "back" }, 1), { ok: false, error: NO_BROWSER_HOST });
});

test("an agent with another browser at hand is told which one the person chose", async () => {
  const reply = (await handleBrowserMcp(async () => ({ ok: false, error: "" }), { id: 1, method: "tools/list" })) as {
    result: { tools: { name: string; description: string }[] };
  };
  assert.match(reply.result.tools.find((t) => t.name === "open")!.description, /no other browser tools/);
});
