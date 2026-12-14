/**
 * An address the console may put in an `href`, or null (drawn as text).
 * Agents can write these rows, and a `javascript:`, `data:` or `blob:` href
 * runs on the console's origin. An allowlist over the parsed URL, never a
 * pattern or denylist.
 */
const LINKABLE_PROTOCOLS = new Set(["http:", "https:"]);

export function externalHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    // Absolute only: no base is passed, so a relative string throws instead
    // of resolving against the open page.
    const url = new URL(raw);
    if (!LINKABLE_PROTOCOLS.has(url.protocol)) return null;
    // Rebuilt from the parsed parts, so what is returned is what was checked.
    return url.toString();
  } catch {
    return null;
  }
}
