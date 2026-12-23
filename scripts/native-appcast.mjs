// The native app's update feeds: Sparkle's on macOS, and the same format for the
// Linux AppImage (apps/desktop/crates/bento-app/src/updates.rs and linux_updates.rs
// read them).
// node scripts/native-appcast.mjs public-key < private-key
// node scripts/native-appcast.mjs sign <file> < private-key
// node scripts/native-appcast.mjs write <version> <arch> <zip or AppImage>
// <signature> <public-key> <out.xml>
// node scripts/native-appcast.mjs should-publish <new.xml> [current.xml]
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const RELEASES = "https://github.com/collective-sw/bento/releases";
// Where the repository was before it moved. Installed apps up to 0.3.22 refuse a
// download from anywhere else, so the feeds name it until those have updated.
const FORMER_RELEASES = "https://github.com/danielpang/bento/releases";
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ARCHES = ["arm64", "x64"];
const PLATFORMS = { mac: "zip", linux: "AppImage" };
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

/** The download a feed names. GitHub redirects the former address to the release. */
export function downloadUrl(version, arch, platform = "mac", releases = FORMER_RELEASES) {
  return `${releases}/download/v${version}/Bento-${version}-${arch}.${PLATFORMS[platform]}`;
}

function raw(base64, length, what) {
  const bytes = Buffer.from((base64 ?? "").trim(), "base64");
  if (bytes.length !== length) throw new Error(`${what} must be ${length} bytes in base64, found ${bytes.length}.`);
  return bytes;
}

/** The public key (SUPublicEDKey) for a private key exported with `generate_keys -x`. */
function privateKeyObject(privateKey) {
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw(privateKey, 32, "The private key")]), format: "der", type: "pkcs8" });
}

export function publicKey(privateKey) {
  const key = privateKeyObject(privateKey);
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX.length).toString("base64");
}

/** Sparkle's `sign_update`: the private key's Ed25519 signature over `data`, in base64. */
export function signature(data, privateKey) {
  return sign(null, data, privateKeyObject(privateKey)).toString("base64");
}

/** Whether `signature` is the public key's Ed25519 signature over `data`, as Sparkle checks it. */
export function signatureValid(data, signature, publicKeyBase64) {
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw(publicKeyBase64, 32, "The public key")]), format: "der", type: "spki" });
  return verify(null, data, key, raw(signature, 64, "The signature"));
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function appcast({ version, arch, platform = "mac", length, signature, date = new Date() }) {
  stable(version);
  if (!ARCHES.includes(arch)) throw new Error(`Unknown architecture ${arch}.`);
  if (!PLATFORMS[platform]) throw new Error(`Unknown platform ${platform}.`);
  if (!Number.isSafeInteger(length) || length <= 0) throw new Error("The download is empty.");
  raw(signature, 64, "The signature");
  const name = platform === "mac" ? arch : `${platform}-${arch}`;
  const minimum = platform === "mac" ? "\n      <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>" : "";
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Bento (${name})</title>
    <link>${RELEASES}</link>
    <item>
      <title>Bento ${version}</title>
      <link>${RELEASES}/tag/v${version}</link>
      <sparkle:version>${version}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>${minimum}
      <pubDate>${date.toUTCString()}</pubDate>
      <enclosure url="${xml(downloadUrl(version, arch, platform))}" length="${length}" type="application/octet-stream" sparkle:edSignature="${xml(signature.trim())}" />
    </item>
  </channel>
</rss>
`;
}

export function offered(feed) {
  const version = /<sparkle:version>([^<]*)<\/sparkle:version>/.exec(feed)?.[1];
  const url = /<enclosure\s[^>]*url="([^"]*)"/.exec(feed)?.[1];
  const [, arch, extension] = /Bento-[^/]*-(arm64|x64)\.(zip|AppImage)$/.exec(url ?? "") ?? [];
  const platform = Object.keys(PLATFORMS).find((p) => PLATFORMS[p] === extension);
  if ((feed.match(/<item>/g) ?? []).length !== 1 || !version || !url || !arch) throw new Error("The feed must offer exactly one release.");
  // The live feeds name the download Bento-Native until the first release under the new name.
  const own = [RELEASES, FORMER_RELEASES].map((releases) => downloadUrl(version, arch, platform, releases));
  if (!own.some((o) => url === o || url === o.replace(`/Bento-${version}`, `/Bento-Native-${version}`))) throw new Error(`The feed's download ${url} is not ${version}'s own release.`);
  stable(version);
  return { version, arch, platform };
}

/**
 * Whether `next` may replace `current`: never a downgrade, never another
 * architecture. `current` is absent only when no feed exists yet. An
 * unreadable one is an error, so a bad download never lets an older release
 * replace a newer one.
 */
export function shouldPublish(next, current) {
  const n = offered(next);
  if (current === undefined) return true;
  let c;
  try { c = offered(current); } catch (error) { throw new Error(`The current feed cannot be read (${error.message}); it was left as it is.`); }
  if (c.arch !== n.arch || c.platform !== n.platform) {
    throw new Error(`The ${n.platform} ${n.arch} feed cannot replace the ${c.platform} ${c.arch} feed.`);
  }
  return compare(n.version, c.version) > 0;
}

function main([command, ...args]) {
  switch (command) {
    case "public-key":
      return console.log(publicKey(readFileSync(0, "utf8")));
    case "sign":
      return console.log(signature(readFileSync(args[0]), readFileSync(0, "utf8")));
    case "write": {
      const [version, arch, file, signature, key, out] = args;
      const data = readFileSync(file);
      if (!signatureValid(data, signature, key)) {
        throw new Error("The download's EdDSA signature does not match the app's public key: installed apps would refuse this update.");
      }
      const platform = file.endsWith(".AppImage") ? "linux" : "mac";
      writeFileSync(out, appcast({ version, arch, platform, length: statSync(file).size, signature }));
      return console.log(out);
    }
    case "should-publish": {
      const [next, current] = args;
      return console.log(shouldPublish(readFileSync(next, "utf8"), current ? readFileSync(current, "utf8") : undefined) ? "yes" : "no");
    }
    default:
      throw new Error("Use public-key, sign, write, or should-publish.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
