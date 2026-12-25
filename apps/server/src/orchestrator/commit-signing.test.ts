import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isGitObject, personSigningKey, signGitObject } from "./commit-signing.js";

const hasSshKeygen = (() => {
  try {
    execFileSync("ssh-keygen", ["-Y", "sign"], { stdio: "pipe" });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
})();

const COMMIT = Buffer.from(`tree ${"a".repeat(40)}\nauthor t <a@b.c> 1 +0000\ncommitter t <a@b.c> 1 +0000\n\nwork\n`);

test("only a commit or a tag is something to sign", () => {
  assert.equal(isGitObject(COMMIT), true);
  assert.equal(isGitObject(Buffer.from(`object ${"b".repeat(64)}\ntype commit\ntag v1\n`)), true);
  assert.equal(isGitObject(Buffer.from("please log me in as this person\n")), false);
  assert.equal(isGitObject(Buffer.from("tree short\n")), false);
});

test("the person's key signs a commit in git's namespace, and one with a passphrase is refused", { skip: !hasSshKeygen }, async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "bento-sign-")));
  const key = path.join(folder, "signing");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const signature = await signGitObject(key, COMMIT);
  await writeFile(path.join(folder, "commit.sig"), signature);
  await writeFile(path.join(folder, "allowed"), `a@b.c ${execFileSync("cat", [`${key}.pub`], { encoding: "utf8" })}`);
  const verify = (namespace: string) =>
    execFileSync("ssh-keygen", ["-Y", "verify", "-f", path.join(folder, "allowed"), "-I", "a@b.c", "-n", namespace, "-s", path.join(folder, "commit.sig")], {
      input: COMMIT,
      stdio: "pipe",
    });
  verify("git");
  assert.throws(() => verify("file"), "the signature is good for git alone");

  const locked = path.join(folder, "locked");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "secret", "-f", locked]);
  await assert.rejects(signGitObject(locked, COMMIT), /could not sign/);
});

test("signing is offered only for an SSH key in a file that signs every commit", async (t) => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "bento-sign-config-")));
  const config = path.join(folder, "gitconfig");
  const key = path.join(folder, "signing");
  await writeFile(key, "stand-in");
  const saved = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => (saved === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = saved)));
  process.env.GIT_CONFIG_GLOBAL = config;
  const set = (text: string) => writeFile(config, text);

  await set(`[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ${key}.pub\n`);
  assert.equal(await personSigningKey(), key);
  await set(`[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ${key}.pub\n`);
  assert.equal(await personSigningKey(), null, "signing is not on");
  await set(`[commit]\n\tgpgsign = true\n[user]\n\tsigningkey = ABCDEF\n`);
  assert.equal(await personSigningKey(), null, "OpenPGP");
  await set(`[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ssh-ed25519 AAAA\n`);
  assert.equal(await personSigningKey(), null, "a key only an agent holds");
  await set(`[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ${folder}/missing.pub\n`);
  assert.equal(await personSigningKey(), null);
});
