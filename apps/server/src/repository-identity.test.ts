import assert from "node:assert/strict";
import test from "node:test";
import { duplicateRepositoryLocation, sameRepositoryLocation } from "./repository-identity.js";

test("repository identity catches repeated mount paths and GitHub selections", () => {
  const first = { localPath: "/Users/me/projects/bento", githubRepoId: null };
  assert.equal(sameRepositoryLocation(first, { ...first, localPath: "/Users/me/projects/bento/" }), true);
  assert.equal(sameRepositoryLocation(first, { ...first, localPath: "/Users/me/projects/other" }), false);
  assert.equal(
    sameRepositoryLocation(
      { localPath: "team/bento", githubRepoId: "123" },
      { localPath: "team/renamed-bento", githubRepoId: "123" },
    ),
    true,
  );
  assert.deepEqual(
    duplicateRepositoryLocation([
      { ...first, name: "bento" },
      { ...first, localPath: "/Users/me/projects/bento/", name: "bento-2" },
    ])?.map((row) => row.name),
    ["bento", "bento-2"],
  );
});

test("a repository key matches one repository's ssh and https forms and nothing else", async () => {
  const { repositoryKey, withoutCredentials } = await import("./repository-identity.js");
  const key = "github.com/acme/app";
  for (const remote of [
    "git@github.com:acme/app.git",
    "git@github.com:Acme/App",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@github.com:22/acme/app",
    "https://github.com/acme/app",
    "https://github.com/acme/app.git/",
    "https://x-access-token:t@github.com/acme/app.git",
  ]) {
    assert.equal(repositoryKey(remote), key, remote);
  }
  assert.equal(repositoryKey("git@github.com:fork-owner/app.git"), "github.com/fork-owner/app", "a fork is another repository");
  assert.equal(repositoryKey("git@gitlab.example.com:group/sub/app.git"), "gitlab.example.com/group/sub/app");
  assert.equal(repositoryKey("https://gitlab.example.com:8443/group/sub/app"), "gitlab.example.com/group/sub/app");
  assert.equal(repositoryKey("https://evil.example/github.com/acme/app"), "evil.example/github.com/acme/app", "only github.com is GitHub");
  assert.equal(repositoryKey("/Users/me/app"), null);
  assert.equal(repositoryKey("https://github.com"), null);
  assert.equal(withoutCredentials("https://x-access-token:secret@github.com/acme/app.git"), "https://github.com/acme/app.git");
  assert.equal(withoutCredentials("ssh://git:secret@host/acme/app"), "ssh://git@host/acme/app");
  assert.equal(withoutCredentials("git@github.com:acme/app.git"), "git@github.com:acme/app.git");
});
