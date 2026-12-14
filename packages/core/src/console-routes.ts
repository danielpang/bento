/**
 * Every console page. The Mac app opens only these in its window, so a page
 * missing here opens in the browser.
 */
export const CONSOLE_PAGES = [
  "/",
  "/index.html",
  "/settings",
  "/sessions",
  "/spend",
  "/analytics",
  "/artifacts",
  "/changelog",
  "/device",
  "/connect-mcp",
  "/accept-invitation",
  "/reset-password",
] as const;

const UUID = "[0-9a-f-]{36}";

/** Pages keyed by an id: a card's conversation, one artifact, and a card's artifacts. */
export const CONSOLE_PAGE_PATTERNS: readonly RegExp[] = [
  new RegExp(`^/session/${UUID}$`),
  new RegExp(`^/artifact/${UUID}$`),
  new RegExp(`^/artifacts/${UUID}$`),
];

export function isConsolePath(pathname: string): boolean {
  return (CONSOLE_PAGES as readonly string[]).includes(pathname) ||
    CONSOLE_PAGE_PATTERNS.some((pattern) => pattern.test(pathname));
}
