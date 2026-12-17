import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ensureRemoteToken,
  hasRemoteToken,
  isLoopbackBind,
  isPrivateAddress,
  parseRemoteConnection,
  remoteAccessFile,
  remoteAccessVerifier,
  remoteConnectionString,
  readLocalKey,
  rotateRemoteToken,
  verifyRemoteToken,
  writeLocalKey,
} from "./remote-access.js";

function dataDir(): string {
  return mkdtempSync(path.join(tmpdir(), "bento-remote-"));
}

test("a token is created once, kept only as a hash, and readable by the owner alone", () => {
  const dir = dataDir();
  assert.equal(hasRemoteToken(dir), false);
  const token = ensureRemoteToken(dir);
  assert.ok(token?.startsWith("bnt_"));
  assert.ok(token!.length >= 40, "32 random bytes");
  assert.equal(ensureRemoteToken(dir), null, "an existing token is never shown again");

  const file = remoteAccessFile(dir);
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes(token!.slice(4)), "the token itself is not on disk");
  assert.match(JSON.parse(raw).sha256, /^[0-9a-f]{64}$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("only the current token verifies", () => {
  const dir = dataDir();
  const first = rotateRemoteToken(dir);
  assert.equal(verifyRemoteToken(dir, first), true);
  assert.equal(verifyRemoteToken(dir, `${first}x`), false);
  assert.equal(verifyRemoteToken(dir, first.slice(4)), false, "the prefix is part of the token");
  assert.equal(verifyRemoteToken(dir, ""), false);

  const second = rotateRemoteToken(dir);
  assert.notEqual(first, second);
  assert.equal(verifyRemoteToken(dir, first), false, "rotation retires the old token");
  assert.equal(verifyRemoteToken(dir, second), true);
  assert.equal(verifyRemoteToken(dataDir(), second), false, "no file accepts nothing");
});

test("a running server's verifier follows a rotation on disk", () => {
  const dir = dataDir();
  const first = rotateRemoteToken(dir);
  const verifier = remoteAccessVerifier(dir);
  assert.equal(verifier.verify(first), true);
  const second = rotateRemoteToken(dir);
  assert.equal(verifier.verify(first), false);
  assert.equal(verifier.verify(second), true);
});

test("a damaged token file is refused rather than read as no token", () => {
  const dir = dataDir();
  writeFileSync(remoteAccessFile(dir), "{\"version\":1,\"sha256\":\"nope\"}");
  assert.throws(() => hasRemoteToken(dir), /--rotate/);
});

test("connection strings round trip and refuse public addresses", () => {
  const token = "bnt_abc";
  assert.equal(remoteConnectionString("10.0.0.5", 4400, token), "bento://10.0.0.5:4400#bnt_abc");
  assert.deepEqual(parseRemoteConnection("bento://10.0.0.5:4400#bnt_abc"), {
    url: "http://10.0.0.5:4400",
    host: "10.0.0.5",
    port: 4400,
    token,
  });
  assert.equal(parseRemoteConnection(" http://devbox.local:4410 ").token, null);
  assert.equal(parseRemoteConnection(remoteConnectionString("fd00::1", 1, token)).url, "http://[fd00::1]:1");
  assert.throws(() => parseRemoteConnection("bento://203.0.113.9:4400#bnt_abc"), /public address.*SSH/);
  assert.throws(() => parseRemoteConnection("bento://example.com:4400#bnt_abc"), /public address/);
  assert.throws(() => parseRemoteConnection("https://10.0.0.5:4400"), /Only bento/);
  assert.throws(() => parseRemoteConnection("not a url"), /connection string/);
});

test("private addresses are the ones a direct connection may use", () => {
  for (const host of [
    "127.0.0.1",
    "localhost",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.10",
    "100.64.0.1",
    "100.127.1.1",
    "169.254.1.1",
    "devbox.local",
    "::1",
    "fd12::1",
    "fe80::1",
    "::ffff:10.0.0.1",
  ]) {
    assert.equal(isPrivateAddress(host), true, host);
  }
  for (const host of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "example.com", "2001:db8::1", "::ffff:8.8.8.8"]) {
    assert.equal(isPrivateAddress(host), false, host);
  }
});

test("only loopback binds count as off the network", () => {
  assert.equal(isLoopbackBind("127.0.0.1"), true);
  assert.equal(isLoopbackBind("localhost"), true);
  assert.equal(isLoopbackBind("::1"), true);
  assert.equal(isLoopbackBind("[::1]"), true);
  assert.equal(isLoopbackBind("0.0.0.0"), false);
  assert.equal(isLoopbackBind("::"), false);
  assert.equal(isLoopbackBind("192.168.1.2"), false);
});

test("the boot's local key is accepted beside the token, and only that boot's", () => {
  const dir = dataDir();
  const token = rotateRemoteToken(dir);
  const key = writeLocalKey(dir);
  assert.equal(readLocalKey(dir), key);
  assert.equal(statSync(path.join(dir, "remote-local.key")).mode & 0o777, 0o600);
  const verifier = remoteAccessVerifier(dir, key);
  assert.equal(verifier.verify(key), true);
  assert.equal(verifier.verify(token), true);
  assert.equal(verifier.verify(writeLocalKey(dir)), false, "a later boot's key is not this one's");
  assert.equal(remoteAccessVerifier(dir).verify(key), false, "no key given, none accepted");
  assert.equal(verifyRemoteToken(dir, key), false, "the key is not a remote token");
});
