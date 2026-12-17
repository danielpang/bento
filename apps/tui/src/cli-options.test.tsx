import assert from "node:assert/strict";
import test from "node:test";
import { HELP, parseCliOptions, REMOTE_DEFAULT_PORT } from "./cli-options.js";

test("uninstall is a standalone command without a confirmation bypass", () => {
  assert.equal(parseCliOptions(["uninstall"]).command, "uninstall");
  assert.match(HELP, /^ {2}uninstall\s/m);
  assert.throws(() => parseCliOptions(["uninstall", "--yes"]));
  assert.throws(() => parseCliOptions(["uninstall", "Y"]));
});

test("update is a standalone command with no version argument", () => {
  assert.equal(parseCliOptions(["update"]).command, "update");
  assert.match(HELP, /^ {2}update\s/m);
  assert.throws(() => parseCliOptions(["update", "v1.2.3"]));
});

test("omitting the login-sharing flag leaves saved settings and the environment in control", () => {
  assert.equal(parseCliOptions([]).shareAgentAuth, undefined);
  assert.equal(parseCliOptions(["serve"]).shareAgentAuth, undefined);
  assert.equal(parseCliOptions(["--share-agent-auth"]).shareAgentAuth, true);
});

test("bento --help lists all preview and production tool values", () => {
  assert.match(HELP, /--tool[\s\S]*pool/);
  assert.match(HELP, /--tool[\s\S]*dsh/);
  assert.match(HELP, /--tool[\s\S]*antigravity/);
  assert.match(HELP, /--tool[\s\S]*muse/);
  assert.match(HELP, /--tool[\s\S]*fx/);
});

test("bento --help lists spend, sessions, and mcp", () => {
  assert.match(HELP, /^ {2}spend/m);
  assert.match(HELP, /^ {2}sessions/m);
  assert.match(HELP, /^ {2}mcp \[list\]/m);
  assert.match(HELP, /mcp add <name> --url/);
});

test("--base-branch is kept for repos add and repos set, and blank means detect again", () => {
  const add = parseCliOptions(["repos", "add", "../api", "--base-branch", " master "]);
  assert.deepEqual(add.positionals, ["add", "../api"]);
  assert.equal(add.baseBranch, "master");
  assert.equal(parseCliOptions(["repos", "set", "api", "--base-branch", ""]).baseBranch, "");
  assert.equal(parseCliOptions(["repos", "add", "../api"]).baseBranch, undefined);
  assert.match(HELP, /--base-branch <branch>/);
});

test("swarm is not offered, and whatever follows it is not parsed", () => {
  const options = parseCliOptions(["swarm", "new", "Checkout", "--goal", "Make it work"]);
  assert.equal(options.command, "swarm");
  assert.deepEqual(options.positionals, []);
  assert.doesNotMatch(HELP, /swarm/);
});

test("serve --remote defaults to a fixed port and stays on loopback unless --host says otherwise", () => {
  const serve = parseCliOptions(["serve", "--remote"]);
  assert.equal(serve.remote, true);
  assert.equal(serve.port, REMOTE_DEFAULT_PORT);
  assert.equal(serve.host, undefined);
  assert.equal(parseCliOptions(["serve", "--remote", "--port", "4410", "--host", "0.0.0.0"]).host, "0.0.0.0");
  assert.equal(parseCliOptions(["serve"]).remote, false);
  assert.equal(parseCliOptions(["serve"]).port, 0, "a plain serve still takes any free port");
  assert.throws(() => parseCliOptions(["serve", "--host", "0.0.0.0"]), /--remote/, "no token, no network");
  assert.throws(() => parseCliOptions(["--remote"]), /bento serve/);
});

test("remote takes setup, token and status, and --rotate only with token", () => {
  assert.equal(parseCliOptions(["remote", "setup"]).command, "remote");
  assert.deepEqual(parseCliOptions(["remote", "status", "--port", "4500"]).positionals, ["status"]);
  assert.equal(parseCliOptions(["remote", "status"]).port, REMOTE_DEFAULT_PORT);
  assert.equal(parseCliOptions(["remote", "token", "--rotate"]).rotate, true);
  assert.throws(() => parseCliOptions(["remote"]), /remote needs an action/);
  assert.throws(() => parseCliOptions(["remote", "open"]), /remote needs an action/);
  assert.throws(() => parseCliOptions(["remote", "setup", "--rotate"]), /bento remote token/);
  assert.match(HELP, /^ {2}remote setup/m);
  assert.match(HELP, /^ {2}serve --remote/m);
});

test("login takes a token, or a bento:// string that carries one", () => {
  const plain = parseCliOptions(["login", "--server", "http://127.0.0.1:4400", "--token", "bnt_abc"]);
  assert.equal(plain.server, "http://127.0.0.1:4400");
  assert.equal(plain.token, "bnt_abc");
  const string = parseCliOptions(["login", "--server", "bento://10.0.0.5:4400#bnt_xyz"]);
  assert.equal(string.server, "http://10.0.0.5:4400");
  assert.equal(string.token, "bnt_xyz");
  assert.equal(parseCliOptions(["--server", "bento://devbox.local:4400#bnt_xyz"]).server, "http://devbox.local:4400");
  assert.throws(() => parseCliOptions(["login", "--server", "bento://203.0.113.4:4400#bnt_xyz"]), /SSH/);
  assert.throws(() => parseCliOptions(["repos", "--token", "bnt_abc"]), /bento login/);
});
