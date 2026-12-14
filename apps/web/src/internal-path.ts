/**
 * A redirect target that can only land inside this app, else the board. It
 * comes from a query parameter the link's sender chose. Resolved with the URL
 * parser, never pattern matched: `/\evil.com`, tabs and newlines pass a
 * prefix check yet leave the origin.
 */
export function internalPath(raw: string | null | undefined, origin: string): string {
  if (!raw) return "/";
  try {
    const here = new URL(origin).origin;
    const target = new URL(raw, here);
    if (target.origin !== here) return "/";
    // Rebuilt from the parsed parts, so what is returned is what was checked.
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "/";
  }
}
