// The Mac native app's Sparkle feed (apps/mac/crates/bento-app/src/updates.rs reads it).
//
//   node scripts/native-appcast.mjs public-key < private-key
//     Prints the SUPublicEDKey for a private key from Sparkle's `generate_keys -x`.
//   node scripts/native-appcast.mjs write <version> <arch> <zip> <signature> <public-key> <out.xml>
//     Checks the signature `sign_update` made over the zip against the public key the app was
//     packaged with, then writes a feed with that one release.
//   node scripts/native-appcast.mjs should-publish <new.xml> [current.xml]
//     Prints "yes" when the new feed may replace the current one: it offers a stable release
//     from Bento's own GitHub release, newer than what the current feed offers. Leave out
//     <current.xml> only when there is no feed yet; one that cannot be read is an error.
import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const RELEASES = "https://github.com/danielpang/bento/releases";
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ARCHES = ["arm64", "x64"];
// Sparkle's Ed25519 keys are the raw 32 bytes; these DER prefixes wrap them for node:crypto.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function stable(version) {
  const m = STABLE.exec(version ?? "");
  if (!m) throw new Error(`${version} is not a stable version such as 1.2.3.`);
  return m.slice(1).map(Number);
}

export function compare(a, b) {
  const [x, y] = [stable(a), stable(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function downloadUrl(version, arch) {
  return `${RELEASES}/download/v${version}/Bento-Native-${version}-${arch}.zip`;
}

function raw(base64, length, what) {
  const bytes = Buffer.from((base64 ?? "").trim(), "base64");
  if (bytes.length !== length) throw new Error(`${what} must be ${length} bytes in base64, found ${bytes.length}.`);
  return bytes;
}

/** The public key (SUPublicEDKey) for a private key exported with `generate_keys -x`. */
export function publicKey(privateKey) {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw(privateKey, 32, "The private key")]), format: "der", type: "pkcs8" });
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64");
}

/** Whether `signature` is the public key's Ed25519 signature over `data`, as Sparkle checks it. */
export function signatureValid(data, signature, publicKeyBase64) {
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw(publicKeyBase64, 32, "The public key")]), format: "der", type: "spki" });
  return verify(null, data, key, raw(signature, 64, "The signature"));
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function appcast({ version, arch, length, signature, date = new Date() }) {
  stable(version);
  if (!ARCHES.includes(arch)) throw new Error(`Unknown architecture ${arch}.`);
  if (!Number.isSafeInteger(length) || length <= 0) throw new Error("The zip is empty.");
  raw(signature, 64, "The signature");
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Bento Native (${arch})</title>
    <link>${RELEASES}</link>
    <item>
      <title>Bento Native ${version}</title>
      <link>${RELEASES}/tag/v${version}</link>
      <sparkle:version>${version}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>
      <pubDate>${date.toUTCString()}</pubDate>
      <enclosure url="${xml(downloadUrl(version, arch))}" length="${length}" type="application/octet-stream" sparkle:edSignature="${xml(signature.trim())}" />
    </item>
  </channel>
</rss>
`;
}

/** The one release a feed offers, and where from. */
export function offered(feed) {
  const version = /<sparkle:version>([^<]*)<\/sparkle:version>/.exec(feed)?.[1];
  const url = /<enclosure\s[^>]*url="([^"]*)"/.exec(feed)?.[1];
  const arch = /Bento-Native-[^/]*-(arm64|x64)\.zip$/.exec(url ?? "")?.[1];
  if ((feed.match(/<item>/g) ?? []).length !== 1 || !version || !url || !arch) throw new Error("The feed must offer exactly one release.");
  if (url !== downloadUrl(version, arch)) throw new Error(`The feed's download ${url} is not ${version}'s own release.`);
  stable(version);
  return { version, arch };
}

/**
 * Whether `next` may replace `current` (absent only when the feed does not exist yet): never a
 * downgrade, never another architecture. A current feed that cannot be read is an error, not a
 * missing one, so a bad download never lets an older release replace a newer one.
 */
export function shouldPublish(next, current) {
  const n = offered(next);
  if (current === undefined) return true;
  let c;
  try { c = offered(current); } catch (error) { throw new Error(`The current feed cannot be read (${error.message}); it was left as it is.`); }
  if (c.arch !== n.arch) throw new Error(`The ${n.arch} feed cannot replace the ${c.arch} feed.`);
  return compare(n.version, c.version) > 0;
}

function main([command, ...args]) {
  switch (command) {
    case "public-key":
      return console.log(publicKey(readFileSync(0, "utf8")));
    case "write": {
      const [version, arch, zip, signature, key, out] = args;
      const data = readFileSync(zip);
      if (!signatureValid(data, signature, key)) {
        throw new Error("The zip's EdDSA signature does not match the app's SUPublicEDKey: installed apps would refuse this update.");
      }
      writeFileSync(out, appcast({ version, arch, length: statSync(zip).size, signature }));
      return console.log(out);
    }
    case "should-publish": {
      // Without <current.xml>, the feed does not exist yet.
      const [next, current] = args;
      return console.log(shouldPublish(readFileSync(next, "utf8"), current ? readFileSync(current, "utf8") : undefined) ? "yes" : "no");
    }
    default:
      throw new Error("Use public-key, write, or should-publish.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
