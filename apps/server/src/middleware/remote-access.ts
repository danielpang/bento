import type { MiddlewareHandler } from "hono";
import type { RemoteAccessVerifier } from "../remote-access.js";

/**
 * Paths that answer without the remote access token. Each one authenticates
 * some other way, or says nothing about this machine.
 */
const OWN_AUTH = [
  // Reveals the mode and driver, as it always has, and is the liveness probe.
  "/api/health",
  // Signed by the sender.
  "/api/webhooks",
  // A sandboxed agent's run grant: it cannot hold the person's token.
  "/api/mcp-gateway",
  "/api/project-tools",
  "/api/model-proxy",
  // Bento as an MCP server: its own bearer, minted through OAuth consent.
  "/api/mcp-server",
  "/mcp",
  "/mcp-oauth",
  "/.well-known",
];

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Remote access on a local mode server: every API request carries
 * `Authorization: Bearer <token>`. Mounted ahead of every route, so a route
 * added later is covered without anyone remembering to.
 */
export function remoteAccessGuard(verifier: RemoteAccessVerifier): MiddlewareHandler {
  return async (c, next) => {
    // Doubled slashes reach the same handlers in some routers, so they are
    // folded before matching.
    const path = c.req.path.replace(/\/{2,}/g, "/");
    if (OWN_AUTH.some((prefix) => under(path, prefix))) return next();
    // The console's static files carry no data, and a browser cannot attach
    // the header to them. Everything they call is under /api.
    const isStatic = !under(path.toLowerCase(), "/api") && (c.req.method === "GET" || c.req.method === "HEAD");
    if (isStatic) return next();

    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!match || !verifier.verify(match[1]!)) {
      return c.json(
        { error: match ? "access token not accepted" : "access token required", code: "REMOTE_TOKEN" },
        401,
      );
    }
    return next();
  };
}
