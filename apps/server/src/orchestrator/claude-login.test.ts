import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ClaudeLoginKeeper, renewWithCli, cannotRenewClaudeLogin, claudeKeychainService, parseClaudeLogin, type ClaudeLogin } from "./claude-login.js";

const MINUTE = 60_000;
const login = (token: string, minutes: number): ClaudeLogin => ({ token, expiresAt: Date.now() + minutes * MINUTE });
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done());
};

test("a login is renewed only when it is about to expire, and once for everyone who asks", async () => {
  let stored = login("old", 6);
  let renewals = 0;
  const keeper = new ClaudeLoginKeeper(
    async () => stored,
    async () => {
      renewals += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      stored = login("new", 480);
    },
  );
  assert.equal((await keeper.fresh("/data"))?.token, "old");
  assert.equal(renewals, 0);

  stored = login("old", 4);
  const asked = await Promise.all([keeper.fresh("/data"), keeper.fresh("/data"), keeper.fresh("/data")]);
  assert.deepEqual(asked.map((entry) => entry?.token), ["new", "new", "new"]);
  assert.equal(renewals, 1);

  stored = login("old", -5);
  assert.equal((await keeper.fresh("/data"))?.token, "new");
  assert.equal(renewals, 2);
});

test("a slow renewal is not started a second time by the next to ask", async () => {
  let renewals = 0;
  let finish = () => {};
  const keeper = new ClaudeLoginKeeper(
    async () => login("old", 1),
    () => {
      renewals += 1;
      return new Promise((resolve) => (finish = resolve));
    },
    5,
  );
  assert.equal((await keeper.fresh("/data"))?.token, "old");
  await keeper.fresh("/data");
  assert.equal(renewals, 1);
  finish();
});

test("no login, and one with no expiry, are left alone", async () => {
  const renew = async () => assert.fail("renewed");
  assert.equal(await new ClaudeLoginKeeper(async () => null, renew).fresh("/data"), null);
  assert.equal((await new ClaudeLoginKeeper(async () => ({ token: "t", expiresAt: null }), renew).fresh("/data"))?.token, "t");
});

test("a running agent is handed each new token once, never an expired one, and nothing after it ends", async () => {
  let stored = login("first", 480);
  let reads = 0;
  const keeper = new ClaudeLoginKeeper(async () => (reads++, stored), async () => {});
  const pushed: string[] = [];
  const stop = keeper.follow("/data", "first", (token) => pushed.push(token), 2);
  await until(() => reads > 3);
  assert.deepEqual(pushed, []);
  stored = login("second", 480);
  await until(() => pushed.length > 0);
  stored = login("dead", -1);
  const seen = reads;
  await until(() => reads > seen + 4);
  assert.deepEqual(pushed, ["second"]);
  stop();
  stored = login("third", 480);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pushed, ["second"]);
});

test("only the macOS sandbox keeps an agent from renewing its own login", () => {
  assert.equal(cannotRenewClaudeLogin({ isolation: "sandbox-runtime" }, "darwin"), true);
  assert.equal(cannotRenewClaudeLogin({ isolation: "sandbox-runtime" }, "linux"), false);
  assert.equal(cannotRenewClaudeLogin({}, "darwin"), false);
});

test("the Keychain item follows the config folder, and a login without a token is none", () => {
  assert.equal(claudeKeychainService(""), "Claude Code-credentials");
  assert.match(claudeKeychainService("/somewhere/else"), /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.equal(parseClaudeLogin("{}"), null);
  assert.deepEqual(parseClaudeLogin('{"claudeAiOauth":{"accessToken":"a","expiresAt":5}}'), { token: "a", expiresAt: 5 });
});

test("the renewal runs in Bento's own folder, where git looks no further up", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "bento-login-")));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n%s' "$PWD" "$GIT_CEILING_DIRECTORIES" > '${root}/seen'\n`);
  await chmod(path.join(bin, "claude"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  t.after(() => Object.assign(process.env, saved));
  process.env.HOME = root; // The login shell would put the person's own claude first.
  await writeFile(path.join(root, ".profile"), `PATH='${bin}':$PATH\n`);
  await renewWithCli(path.join(root, "data"));
  assert.equal(await readFile(path.join(root, "seen"), "utf8"), `${root}/data/claude-login\n${root}/data`);
});
