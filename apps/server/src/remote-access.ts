import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";

/**
 * Remote access to a local mode server: one access token, kept on disk only
 * as its hash. The server, `bento serve --remote` and `bento remote` all use
 * this module, so the file has one format and one reader.
 */

export const REMOTE_TOKEN_PREFIX = "bnt_";
export const REMOTE_ACCESS_FILE = "remote-access.json";
/** A key for commands on the server's own machine, made anew at every boot. */
export const LOCAL_KEY_FILE = "remote-local.key";
const LOCAL_KEY_PREFIX = "bnl_";

interface TokenFile {
  version: 1;
  sha256: string;
  createdAt: string;
}

export function remoteAccessFile(dataDir: string): string {
  return path.join(dataDir, REMOTE_ACCESS_FILE);
}

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function readTokenFile(file: string): TokenFile | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<TokenFile>;
  if (parsed.version !== 1 || typeof parsed.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(parsed.sha256)) {
    throw new Error(`${file} is not a Bento remote access file. Rotate the token to replace it: bento remote token --rotate`);
  }
  return parsed as TokenFile;
}

/** Whether a token exists, without revealing anything about it. */
export function hasRemoteToken(dataDir: string): boolean {
  return readTokenFile(remoteAccessFile(dataDir)) !== null;
}

/**
 * Makes a new token, replacing any existing one, and returns it. This is the
 * only time the token exists in the clear on this side.
 */
export function rotateRemoteToken(dataDir: string, now = new Date()): string {
  const token = `${REMOTE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const body: TokenFile = { version: 1, sha256: hashToken(token).toString("hex"), createdAt: now.toISOString() };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = remoteAccessFile(dataDir);
  // Written aside and renamed, so a running server never reads half a file.
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
  return token;
}

/** A new token when none exists, else null: an existing token is never shown again. */
export function ensureRemoteToken(dataDir: string): string | null {
  return hasRemoteToken(dataDir) ? null : rotateRemoteToken(dataDir);
}

export function verifyRemoteToken(dataDir: string, presented: string): boolean {
  const stored = readTokenFile(remoteAccessFile(dataDir));
  return stored ? matches(stored.sha256, presented) : false;
}

function matches(storedHex: string, presented: string): boolean {
  if (!presented.startsWith(REMOTE_TOKEN_PREFIX)) return false;
  return timingSafeEqual(Buffer.from(storedHex, "hex"), hashToken(presented));
}

/**
 * Writes this boot's local key. Reading it takes the same file access as
 * reading the server's data, so `bento remote status` needs no token.
 */
export function writeLocalKey(dataDir: string): string {
  const key = `${LOCAL_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, LOCAL_KEY_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${key}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
  return key;
}

export function readLocalKey(dataDir: string): string | null {
  try {
    return readFileSync(path.join(dataDir, LOCAL_KEY_FILE), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export interface RemoteAccessVerifier {
  verify(presented: string): boolean;
}

/**
 * Reads the file again when it changed on disk, so `bento remote token
 * --rotate` takes effect on a running server without a restart.
 */
export function remoteAccessVerifier(dataDir: string, localKey?: string): RemoteAccessVerifier {
  const file = remoteAccessFile(dataDir);
  const localHash = localKey ? hashToken(localKey) : null;
  let cached: { mtimeMs: number; size: number; sha256: string | null } | null = null;
  const current = (): string | null => {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      cached = null;
      return null;
    }
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, sha256: readTokenFile(file)?.sha256 ?? null };
    }
    return cached.sha256;
  };
  return {
    verify(presented) {
      if (localHash && presented.startsWith(LOCAL_KEY_PREFIX)) return timingSafeEqual(localHash, hashToken(presented));
      const stored = current();
      return stored ? matches(stored, presented) : false;
    },
  };
}

/** `bento://host:port#token`, which the Mac app and `bento login` both read. */
export function remoteConnectionString(host: string, port: number, token: string): string {
  const shown = isIP(host) === 6 ? `[${host}]` : host;
  return `bento://${shown}:${port}#${token}`;
}

export interface ParsedConnection {
  /** The http URL to talk to. */
  url: string;
  host: string;
  port: number;
  token: string | null;
}

/**
 * Reads a connection string or a plain http URL. Refuses anything but http to
 * a loopback or private address: there is no TLS on this path, so a public
 * address belongs behind an SSH tunnel.
 */
export function parseRemoteConnection(input: string): ParsedConnection {
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith("bento://") ? `http://${trimmed.slice("bento://".length)}` : trimmed);
  } catch {
    throw new Error(`"${trimmed}" is not a connection string. It looks like bento://host:port#token.`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error("Only bento:// connection strings and http:// addresses are supported here.");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!isPrivateAddress(host)) {
    throw new Error(
      `${host} is a public address, and this connection is not encrypted. Reach the machine over SSH instead: run bento remote setup on it, then connect with user@host.`,
    );
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  const token = parsed.hash ? decodeURIComponent(parsed.hash.slice(1)) : null;
  const shown = isIP(host) === 6 ? `[${host}]` : host;
  return { url: `http://${shown}:${port}`, host, port, token: token || null };
}

/**
 * Loopback, RFC 1918, carrier grade NAT (Tailscale), link local, unique local
 * IPv6, and `.local` names. Any other name is treated as public.
 */
export function isPrivateAddress(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local")) return true;
  const family = isIP(name);
  if (family === 4) {
    const [a, b] = name.split(".").map(Number) as [number, number];
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254)
    );
  }
  if (family === 6) {
    if (name === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(name);
    if (mapped) return isPrivateAddress(mapped[1]!);
    const first = parseInt(name.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** Whether a bind address keeps the server off the network. */
export function isLoopbackBind(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}
