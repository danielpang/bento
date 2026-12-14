import { safeFetch, type SafeFetchPolicy } from "./safe-fetch.js";

/**
 * Service icons for the catalog, fetched and served by the server so vendors
 * never see who is browsing. Only hosts the catalog offered are fetched.
 */

const CACHE_TTL_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
/** A favicon is small; anything larger is not one. */
const MAX_BYTES = 256 * 1024;

/**
 * The type comes from the bytes, never the upstream header: these are served
 * nosniff. Unrecognised bytes are refused.
 */
function sniffImageType(bytes: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  const head = Buffer.from(bytes.slice(0, 256)).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

export interface ServiceIcon {
  body: Uint8Array;
  contentType: string;
}

/** Hosts the catalog has offered, so this cannot fetch anywhere. */
const allowedHosts = new Set<string>();
const cache = new Map<string, { at: number; icon: ServiceIcon | null }>();

export function allowIconHosts(hosts: string[]): void {
  for (const host of hosts) if (host) allowedHosts.add(host.toLowerCase());
}

export function isIconHostAllowed(host: string): boolean {
  return allowedHosts.has(host.toLowerCase());
}

export function clearIconState(): void {
  allowedHosts.clear();
  cache.clear();
}

/** The service's icon, or null (the console shows a monogram). */
export async function fetchServiceIcon(host: string, policy: SafeFetchPolicy): Promise<ServiceIcon | null> {
  const key = host.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.icon;

  // The MCP endpoint is often on a subdomain with no icon, so the parent is
  // tried too: mcp.notion.com, then notion.com.
  const icon = (await tryHost(key, policy)) ?? (await tryHost(parentHost(key), policy));
  cache.set(key, { at: Date.now(), icon });
  return icon;
}

async function tryHost(host: string, policy: SafeFetchPolicy): Promise<ServiceIcon | null> {
  if (!host) return null;
  try {
    const response = await safeFetch(
      `https://${host}/favicon.ico`,
      { headers: { accept: "image/*" }, headersTimeoutMs: FETCH_TIMEOUT_MS },
      policy,
    );
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readCapped(response);
    if (!body || body.byteLength === 0) return null;
    const contentType = sniffImageType(body);
    return contentType ? { body, contentType } : null;
  } catch {
    return null;
  }
}

function parentHost(host: string): string {
  const parts = host.split(".");
  return parts.length > 2 ? parts.slice(1).join(".") : "";
}

async function readCapped(response: Awaited<ReturnType<typeof safeFetch>>): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks);
}
