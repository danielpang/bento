import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { AppContext } from "./context.js";
import { skillRoutes } from "./routes/skills.js";
import { skillStore } from "./skills.js";

async function setup(t: TestContext) {
  const home = await mkdtemp(path.join(tmpdir(), "bento-skills-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = path.join(home, ".bento");
  return { home, dataDir, store: skillStore({ home, dataDir }), at: (...p: string[]) => path.join(home, ...p) };
}

const NOTES = { name: "release-notes", description: "Use when writing notes: for a release", instructions: "# Steps\n\nList the merged pull requests." };

test("a new skill is one folder that Claude Code reaches by link", async (t) => {
  const { store, at } = await setup(t);
  const made = await store.create(NOTES);
  assert.ok("data" in made);
  assert.equal(made.data.path, "~/.agents/skills/release-notes/SKILL.md");
  assert.equal(await readlink(at(".claude/skills/release-notes")), at(".agents/skills/release-notes"));
  assert.equal(
    await readFile(at(".claude/skills/release-notes/SKILL.md"), "utf8"),
    '---\nname: release-notes\ndescription: "Use when writing notes: for a release"\n---\n\n# Steps\n\nList the merged pull requests.\n',
  );
  assert.deepEqual(await store.list(), [{ name: "release-notes", description: NOTES.description, shared: true, claude: true, manualOnly: false }]);
});

test("a name in use in either folder is refused and left as it was", async (t) => {
  const { store, at } = await setup(t);
  await mkdir(at(".claude/skills/release-notes"), { recursive: true });
  await writeFile(at(".claude/skills/release-notes/SKILL.md"), "mine");
  const again = await store.create(NOTES);
  assert.ok("error" in again && again.status === 409);
  assert.equal(await readFile(at(".claude/skills/release-notes/SKILL.md"), "utf8"), "mine");
  assert.deepEqual(await readdir(at(".")), [".claude"]);
});

test("an edit keeps the header fields and files Bento does not know", async (t) => {
  const { store, at } = await setup(t);
  const dir = at(".claude/skills/deploy");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), "---\nname: deploy\n# why\nallowed-tools: Bash(git *)\ndescription: Old\ndisable-model-invocation: true\n---\nOld body\n");
  await writeFile(path.join(dir, "run.sh"), "echo");
  const skill = (await store.read({ name: "deploy", folder: "claude" }))!;
  assert.deepEqual([skill.instructions, skill.shared, skill.claude, skill.manualOnly], ["Old body", false, true, true]);
  const saved = await store.update({ name: "deploy", folder: "claude" }, { description: "New", instructions: "New body", version: skill.version });
  assert.ok("data" in saved);
  assert.equal(
    await readFile(path.join(dir, "SKILL.md"), "utf8"),
    "---\nname: deploy\n# why\nallowed-tools: Bash(git *)\ndescription: New\ndisable-model-invocation: true\n---\n\nNew body\n",
  );
  assert.deepEqual((await readdir(dir)).sort(), ["SKILL.md", "run.sh"]);
  const stale = await store.update({ name: "deploy", folder: "claude" }, { description: "Late", instructions: "Late", version: skill.version });
  assert.ok("error" in stale && stale.status === 409);
});

test("a header that is not strict YAML is listed, and refused rather than rewritten", async (t) => {
  const { store, at } = await setup(t);
  await mkdir(at(".agents/skills/loose"), { recursive: true });
  const text = "---\nname: loose\ndescription: Use when: asked\n---\nBody\n";
  await writeFile(at(".agents/skills/loose/SKILL.md"), text);
  const skill = (await store.read({ name: "loose", folder: "agents" }))!;
  assert.equal(skill.description, "Use when: asked");
  const saved = await store.update({ name: "loose", folder: "agents" }, { description: "x", instructions: "y", version: skill.version });
  assert.ok("error" in saved && saved.status === 422);
  assert.equal(await readFile(at(".agents/skills/loose/SKILL.md"), "utf8"), text);
});

test("removing takes the link away and keeps the folder", async (t) => {
  const { store, at, dataDir } = await setup(t);
  await store.create(NOTES);
  assert.equal(await store.remove({ name: "release-notes", folder: "agents" }), true);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(lstat(at(".claude/skills/release-notes")));
  const [kept] = await readdir(path.join(dataDir, "removed-skills"));
  assert.match(await readFile(path.join(dataDir, "removed-skills", kept!, "SKILL.md"), "utf8"), /merged pull requests/);
  assert.equal(await store.remove({ name: "release-notes", folder: "agents" }), false);
  assert.ok("data" in (await store.create(NOTES)));
});

test("a skill linked in from elsewhere loses only its link", async (t) => {
  const { store, at } = await setup(t);
  await mkdir(at("dotfiles/tidy"), { recursive: true });
  await writeFile(at("dotfiles/tidy/SKILL.md"), "---\ndescription: Tidy\n---\nTidy up.\n");
  await mkdir(at(".agents/skills"), { recursive: true });
  await symlink(at("dotfiles/tidy"), at(".agents/skills/tidy"));
  assert.equal(await store.remove({ name: "tidy", folder: "agents" }), true);
  assert.deepEqual(await readdir(at("dotfiles/tidy")), ["SKILL.md"]);
});

test("one folder linked to the other holds a skill once", async (t) => {
  const { store, at } = await setup(t);
  await mkdir(at(".agents/skills"), { recursive: true });
  await mkdir(at(".claude"));
  await symlink(at(".agents/skills"), at(".claude/skills"));
  assert.ok("data" in (await store.create(NOTES)));
  assert.equal((await lstat(at(".agents/skills/release-notes"))).isDirectory(), true);
  assert.equal(await store.remove({ name: "release-notes", folder: "agents" }), true);
  assert.deepEqual(await readdir(at(".agents/skills")), []);
});

test("the route refuses bad names, other hosts and form posts", async (t) => {
  const { store } = await setup(t);
  const app = skillRoutes({ drivers: { default: { provider: "local-process" } } } as unknown as AppContext, store);
  const post = (body: unknown, url = "http://127.0.0.1/", type = "application/json") =>
    app.request(url, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
  for (const name of ["../x", "Bad Name", "a--b", "", "-a"]) assert.equal((await post({ ...NOTES, name })).status, 400, name);
  assert.equal((await post(NOTES, "http://evil.test/")).status, 404);
  assert.equal((await post(NOTES, undefined, "text/plain")).status, 415);
  assert.equal((await post(NOTES)).status, 201);
  assert.equal((await app.request("http://127.0.0.1/..%2F..%2Fetc?folder=agents")).status, 404);
  assert.equal((await app.request("http://127.0.0.1/release-notes", { method: "DELETE" })).status, 400, "a name alone could be either of two skills");
  const list = (await (await app.request("http://127.0.0.1/")).json()) as { skills: unknown[]; reachAgents: boolean };
  assert.deepEqual([list.skills.length, list.reachAgents], [1, true]);
});

test("different skills with one name are listed, read and removed apart", async (t) => {
  const { store, at, dataDir } = await setup(t);
  const [codex, claude] = [{ name: "deploy", folder: "agents" }, { name: "deploy", folder: "claude" }] as const;
  for (const { name, folder } of [codex, claude]) {
    await mkdir(at(`.${folder}/skills/${name}`), { recursive: true });
    await writeFile(at(`.${folder}/skills/${name}/SKILL.md`), `---\nname: deploy\ndescription: From ${folder}\n---\nBody\n`);
  }
  assert.deepEqual(
    (await store.list()).map(({ description, shared, claude }) => [description, shared, claude]),
    [["From agents", true, false], ["From claude", false, true]],
  );
  const opened = (await store.read(claude))!;
  assert.equal(opened.path, "~/.claude/skills/deploy/SKILL.md");
  assert.ok("data" in (await store.update(claude, { description: "Changed", instructions: "Body", version: opened.version })));
  assert.equal((await store.read(codex))!.description, "From agents");

  assert.equal(await store.remove(claude), true);
  assert.equal(await store.remove(claude), false);
  assert.equal((await readdir(path.join(dataDir, "removed-skills"))).length, 1);
  assert.deepEqual((await store.list()).map((skill) => skill.description), ["From agents"]);
});

test("removing leaves a folder of the same name that holds no skill", async (t) => {
  const { store, at } = await setup(t);
  await mkdir(at(".agents/skills/draft"), { recursive: true });
  await writeFile(at(".agents/skills/draft/notes.md"), "mine");
  await mkdir(at(".claude/skills/draft"), { recursive: true });
  await writeFile(at(".claude/skills/draft/SKILL.md"), "---\ndescription: Draft\n---\nBody\n");
  assert.equal(await store.remove({ name: "draft", folder: "claude" }), true);
  assert.deepEqual(await readdir(at(".agents/skills/draft")), ["notes.md"]);
});
