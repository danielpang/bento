import assert from "node:assert/strict";
import test from "node:test";
import { cloneDirName, cloneFailureWords, validateCloneUrl } from "./clone-repository.js";

test("a clone takes an https or ssh remote", () => {
  for (const url of [
    "https://github.com/acme/app.git",
    "https://github.com/acme/app",
    "https://gitlab.example.com:8443/group/sub/app.git",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@git.example.com:2222/acme/app.git",
    "git@github.com:acme/app.git",
    "github.com:acme/app",
    "  git@github.com:acme/design.system.git  ",
  ]) {
    assert.ok("url" in validateCloneUrl(url), url);
  }
  assert.deepEqual(validateCloneUrl("  git@github.com:acme/app.git "), { url: "git@github.com:acme/app.git" });
});

test("a clone refuses anything git could read as an option, a local path or a transport helper", () => {
  for (const url of [
    "",
    "-uhttps://github.com/acme/app",
    "--upload-pack=touch /tmp/pwned",
    "file:///etc",
    "file://localhost/tmp/repo",
    "/tmp/repo",
    "./repo",
    "../repo",
    "~/repo",
    "ext::sh -c touch% /tmp/pwned",
    "ext::ssh -oProxyCommand=x host",
    "fd::17",
    "https::https://github.com/acme/app",
    "git://github.com/acme/app.git",
    "http://github.com/acme/app.git",
    "ftp://example.com/app.git",
    "ssh://-oProxyCommand=touch%20x/app",
    "ssh://git@-oProxyCommand=x/app",
    "-oProxyCommand=x:acme/app",
    "git@-host:acme/app",
    "ssh://git@github.com/-acme/app",
    "git@github.com:-acme/app",
    "git@github.com:--upload-pack=x",
    "https://github.com/acme/../../etc",
    "https://github.com",
    "https://github.com/",
    "git@github.com:",
    "https://github.com/acme/app\n--upload-pack=x",
    "https://github.com/acme/a pp",
    "https://github.com/acme/app;rm -rf /",
    "https://github.com/acme/$(id)",
    "https://github.com/acme/`id`",
    "ssh://git:hunter2@github.com/acme/app",
    "ssh://git@github.com:99999/acme/app",
    "https://github.com:0/acme/app",
    `https://github.com/acme/${"a".repeat(1000)}`,
    "C:\\repos\\app",
    "c:/repos/app",
  ]) {
    assert.ok("error" in validateCloneUrl(url), JSON.stringify(url));
  }
});

test("an https address with credentials is refused in words that say why", () => {
  const refused = validateCloneUrl("https://x-access-token:ghp_secret@github.com/acme/app.git");
  assert.ok("error" in refused && refused.error.includes("own git credentials"), JSON.stringify(refused));
  assert.ok("error" in validateCloneUrl("https://me@github.com/acme/app.git"));
});

test("a clone's folder is named after the repository, never a path out of the folder", () => {
  assert.equal(cloneDirName("git@github.com:acme/app.git"), "app");
  assert.equal(cloneDirName("https://github.com/acme/design.system/"), "design.system");
  assert.equal(cloneDirName("https://example.com/a/b%20c"), "b-20c");
  assert.equal(cloneDirName("https://github.com/acme/app", "web"), "web");
  assert.equal(cloneDirName("https://github.com/acme/app", ".."), "app");
  assert.equal(cloneDirName("https://github.com/acme/app", "../x"), "app");
  assert.equal(cloneDirName("https://example.com/.."), "repo");
});

test("git's common refusals are put in words a person can act on", () => {
  assert.match(cloneFailureWords("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /has no git credentials/);
  assert.match(cloneFailureWords("git@github.com: Permission denied (publickey). fatal: Could not read from remote repository."), /has no git credentials/);
  assert.match(cloneFailureWords("remote: Repository not found. fatal: repository 'https://x/y.git/' not found"), /was not found/);
  assert.match(cloneFailureWords("fatal: unable to access 'https://x/': Could not resolve host: x"), /could not reach/);
  assert.equal(cloneFailureWords("fatal: something else"), "fatal: something else");
});
