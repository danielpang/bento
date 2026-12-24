import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { appcast, compare, offered, publicKey, shouldPublish, signature as signFile, signatureValid } from "./native-appcast.mjs";

const script = new URL("./native-appcast.mjs", import.meta.url).pathname;

/** A key pair in Sparkle's shapes: the 32 byte seed `generate_keys -x` writes, the raw public key. */
function keys() {
  const { privateKey, publicKey: pub } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
  const raw = pub.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  return { privateKey, seed, raw };
}

test("the public key comes from the private key the way generate_keys prints it", () => {
  const k = keys();
  assert.equal(publicKey(k.seed), k.raw);
  assert.equal(publicKey(`${k.seed}\n`), k.raw);
  assert.throws(() => publicKey("c2hvcnQ="), /32 bytes/);
});

test("a signature is checked against the packaged public key", () => {
  const k = keys();
  const data = Buffer.from("a zip");
  const signature = sign(null, data, k.privateKey).toString("base64");
  assert.equal(signatureValid(data, signature, k.raw), true);
  assert.equal(signatureValid(Buffer.from("another zip"), signature, k.raw), false);
  assert.equal(signatureValid(data, signature, keys().raw), false);
  assert.equal(signatureValid(data, signFile(data, k.seed), k.raw), true);
});

test("stable versions compare numerically", () => {
  assert.ok(compare("1.10.0", "1.9.9") > 0);
  assert.equal(compare("1.2.3", "1.2.3"), 0);
  assert.throws(() => compare("1.2.3-rc.1", "1.2.3"), /stable/);
});

const signature = Buffer.alloc(64, 7).toString("base64");
const feed = (version, arch = "arm64") => appcast({ version, arch, length: 10, signature, date: new Date(0) });

test("the feed offers one release from its own GitHub release", () => {
  const xml = feed("1.3.0");
  assert.match(xml, /<enclosure url="https:\/\/github.com\/danielpang\/bento\/releases\/download\/v1.3.0\/Bento-1.3.0-arm64.zip" length="10"/);
  assert.match(xml, /<sparkle:version>1.3.0<\/sparkle:version>/);
  assert.match(xml, /sparkle:edSignature="BwcH/);
  assert.deepEqual(offered(xml), { version: "1.3.0", arch: "arm64", platform: "mac" });
  const moved = xml.replace(`url="https://github.com/danielpang/`, `url="https://github.com/collective-sw/`);
  assert.notEqual(moved, xml);
  assert.deepEqual(offered(moved), { version: "1.3.0", arch: "arm64", platform: "mac" });
  assert.throws(() => offered(moved.replace("download/v1.3.0", "download/v1.2.0")), /own release/);
  assert.throws(() => offered(xml.replace("download/v1.3.0", "download/v1.2.0")), /own release/);
  assert.throws(() => offered(xml.replace(`url="https://github.com/danielpang`, `url="https://example.com/x`)), /own release/);
  assert.throws(() => offered(xml + xml.slice(xml.indexOf("<item>"))), /exactly one/);
  assert.throws(() => appcast({ version: "1.3.0-beta.1", arch: "arm64", length: 10, signature }), /stable/);
});

test("the Linux feed offers the release's AppImage", () => {
  const xml = appcast({ version: "1.3.0", arch: "x64", platform: "linux", length: 10, signature, date: new Date(0) });
  assert.match(xml, /url="https:\/\/github.com\/danielpang\/bento\/releases\/download\/v1.3.0\/Bento-1.3.0-x64.AppImage"/);
  assert.match(xml, /Bento \(linux-x64\)/);
  assert.doesNotMatch(xml, /minimumSystemVersion/);
  assert.deepEqual(offered(xml), { version: "1.3.0", arch: "x64", platform: "linux" });
  assert.throws(() => shouldPublish(xml, feed("1.2.0", "x64")), /cannot replace/);
  assert.throws(() => offered(xml.replace(".AppImage", ".deb")), /exactly one/);
});

test("a feed is replaced only by a newer release for the same architecture", () => {
  assert.equal(shouldPublish(feed("1.3.0"), undefined), true);
  assert.throws(() => shouldPublish(feed("1.3.0"), "<html>Server Error</html>"), /cannot be read/);
  assert.throws(() => shouldPublish(feed("1.3.0"), ""), /cannot be read/);
  assert.equal(shouldPublish(feed("1.3.0"), feed("1.2.9")), true);
  assert.equal(shouldPublish(feed("1.3.0"), feed("1.3.0")), false);
  assert.equal(shouldPublish(feed("1.2.0"), feed("1.3.0")), false);
  assert.throws(() => shouldPublish(feed("1.4.0", "x64"), feed("1.3.0")), /cannot replace/);
});

test("the command line writes a feed only for a signature the app will accept", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "appcast-"));
  const zip = path.join(dir, "Bento-1.3.0-arm64.zip");
  writeFileSync(zip, "zip bytes");
  const k = keys();
  const good = sign(null, readFileSync(zip), k.privateKey).toString("base64");
  const out = path.join(dir, "appcast-arm64.xml");
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  assert.equal(execFileSync(process.execPath, [script, "public-key"], { input: k.seed, encoding: "utf8" }).trim(), k.raw);
  run("write", "1.3.0", "arm64", zip, good, k.raw, out);
  assert.deepEqual(offered(readFileSync(out, "utf8")), { version: "1.3.0", arch: "arm64", platform: "mac" });
  assert.match(readFileSync(out, "utf8"), /length="9"/);
  assert.throws(() => run("write", "1.3.0", "arm64", zip, good, keys().raw, path.join(dir, "bad.xml")), /public key/);
  const image = path.join(dir, "Bento-1.3.0-x64.AppImage");
  writeFileSync(image, "AppImage bytes");
  const signed = execFileSync(process.execPath, [script, "sign", image], { input: k.seed, encoding: "utf8" }).trim();
  const linux = path.join(dir, "appcast-linux-x64.xml");
  run("write", "1.3.0", "x64", image, signed, k.raw, linux);
  assert.deepEqual(offered(readFileSync(linux, "utf8")), { version: "1.3.0", arch: "x64", platform: "linux" });
  assert.equal(run("should-publish", out).trim(), "yes");
  assert.throws(() => run("should-publish", out, path.join(dir, "missing.xml")), /ENOENT/);
  assert.equal(run("should-publish", out, out).trim(), "no");
});

test("a release replaces a feed whose download still has the Bento-Native name", () => {
  const signature = Buffer.alloc(64).toString("base64");
  const old = appcast({ version: "1.2.9", arch: "arm64", length: 1, signature }).replace("/Bento-1.2.9-", "/Bento-Native-1.2.9-");
  assert.match(old, /Bento-Native-1\.2\.9-arm64\.zip/);
  assert.equal(shouldPublish(appcast({ version: "1.3.0", arch: "arm64", length: 1, signature }), old), true);
  assert.equal(shouldPublish(appcast({ version: "1.2.8", arch: "arm64", length: 1, signature }), old), false);
});
