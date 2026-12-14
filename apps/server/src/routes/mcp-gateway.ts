import { and, eq, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { mcpCredentials, mcpServers, member } from "@bento/db";
import type { AppContext } from "../context.js";
import { BENTO_SERVER_ID, handleBentoRpc } from "../mcp/bento-tools.js";
import { credentialHeader } from "../mcp/client.js";
import { resolveGrant, recordGrantUse, type ResolvedGrant } from "../mcp/grants.js";
import { BENTO_SWARM_SERVER_ID, handleSwarmMcp, resolveSwarmCaller } from "../mcp/swarm-server.js";
import { refreshCredential } from "../mcp/refresh.js";
import { safeFetch, SafeFetchRefused, safeFetchPolicy } from "../mcp/safe-fetch.js";
import { TokenBuckets } from "../mcp/rate-limit.js";

/**
 * The MCP gateway: a sandbox holds a run-scoped token, and this route
 * attaches the real credential and pipes upstream. Outside the actor and
 * tenant middleware: every query filters by hand, every refusal is the same
 * 404, and no database connection is held while piping.
 */

const BODY_LIMIT = 10 * 1024 * 1024;
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

/** Request headers that cross to the upstream. Everything else stops here. */
const FORWARD_HEADERS = ["content-type", "accept", "mcp-session-id", "last-event-id", "mcp-protocol-version"];
/** Response headers that cross back to the agent. */
const RETURN_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version"];

/** 30 requests per 10 seconds per grant; an agent's tool calls fit, a loop does not. */
const MAX_STREAMS_PER_GRANT = 3;

const buckets = new TokenBuckets({ capacity: 30, refillPerMs: 3 / 1000 });
const openStreams = new Map<string, number>();

function takeToken(grantId: string): boolean {
  return buckets.take(grantId);
}

interface GatewayTarget {
  grant: ResolvedGrant;
  server: typeof mcpServers.$inferSelect;
  /** The stored credential row, or null for auth_type none. */
  credentialRow: typeof mcpCredentials.$inferSelect | null;
  /** The decrypted secret actually attached, so a 401 refresh knows which token failed. */
  attachedSecret: string | null;
  /** Header attached upstream, or null for auth_type none. */
  credential: { name: string; value: string } | null;
}

export function mcpGatewayRoutes(ctx: AppContext) {
  const routes = new Hono();
  const notFound = (c: Context) => c.json({ error: "not found" }, 404);

  /** The run behind the bearer token, or null. Every refusal is a 404. */
  async function grantFor(c: Context): Promise<ResolvedGrant | null> {
    const auth = c.req.header("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return null;
    return resolveGrant(ctx, auth.slice("Bearer ".length).trim());
  }

  /**
   * Bento's own server, answered here. Reached only when the grant pins it,
   * with the same rate bucket, body cap and usage counter.
   */
  async function bentoRequest(c: Context): Promise<Response> {
    const grant = await grantFor(c);
    if (!grant || !grant.serverIds.includes(BENTO_SERVER_ID)) return notFound(c);
    if (!takeToken(grant.id)) return c.json({ error: "slow down" }, 429);
    recordGrantUse(ctx, grant.id);
    const body = await readBody(c);
    if (body === null) return c.json({ error: "body too large" }, 413);
    const answer = await handleBentoRpc(ctx, grant, body);
    // 202 with no body acknowledges a notification. A JSON body on it would
    // be a protocol error.
    if (answer.body === null) return new Response(null, { status: 202 });
    return c.json(answer.body as Record<string, unknown>, answer.status as 200);
  }

  /**
   * Token, server, credential. All refusals are 404. The per-user branch
   * never falls back to the org row, which would serve org authority on a
   * grant with no user.
   */
  async function resolveTarget(c: Context): Promise<GatewayTarget | null> {
    const grant = await grantFor(c);
    if (!grant) return null;
    const serverId = c.req.param("serverId");
    if (!serverId || !grant.serverIds.includes(serverId)) return null;
    /**
     * Bento's own tools are not rows here: POST answers them earlier, and
     * looking the id up would ask Postgres to read a non-uuid as a uuid.
     */
    if (serverId === BENTO_SERVER_ID || serverId === BENTO_SWARM_SERVER_ID) return null;

    const [server] = await ctx.db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, serverId))
      .limit(1);
    // Org equality includes local mode's null on both sides.
    if (!server || !server.enabled) return null;
    if ((server.organizationId ?? null) !== (grant.organizationId ?? null)) return null;

    // A personal server belongs to one member: only their runs may reach it,
    // with only their credential. The grant's acting user must be that owner.
    if (server.userId) {
      if (server.userId !== grant.actingUserId) return null;
    }

    if (server.authType === "none") {
      return { grant, server, credentialRow: null, attachedSecret: null, credential: null };
    }

    // Whose credential rides upstream: a personal server's owner, the acting
    // member, or the org's row. A per-user server never falls back to the org
    // row.
    const requiresUser =
      server.userId !== null || (server.authType === "oauth" && server.credentialScope === "user");
    const credentialUserId = server.userId ?? grant.actingUserId;
    if (requiresUser && !credentialUserId) return null;
    let row: typeof mcpCredentials.$inferSelect | undefined;
    if (requiresUser && credentialUserId) {
      // Removal from the organization stops the member's credentials serving
      // runs at once.
      if (grant.organizationId) {
        const [membership] = await ctx.db
          .select({ id: member.id })
          .from(member)
          .where(and(eq(member.organizationId, grant.organizationId), eq(member.userId, credentialUserId)))
          .limit(1);
        if (!membership) return null;
      }
      [row] = await ctx.db
        .select()
        .from(mcpCredentials)
        .where(and(eq(mcpCredentials.serverId, server.id), eq(mcpCredentials.userId, credentialUserId)))
        .limit(1);
    } else {
      [row] = await ctx.db
        .select()
        .from(mcpCredentials)
        .where(and(eq(mcpCredentials.serverId, server.id), isNull(mcpCredentials.userId)))
        .limit(1);
    }
    if (!row) return null;
    let secret: string;
    try {
      secret = ctx.secretBox.decrypt(row.encryptedSecret);
    } catch {
      // A rotated master key is a 404 like any other missing credential.
      return null;
    }
    // An expired OAuth token is refreshed first, because a stream or a GET
    // has no 401 retry. If that fails, the upstream's own 401 surfaces.
    if (row.kind === "oauth" && row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
      const fresh = await refreshCredential(ctx, server, row.id, secret, c.req.raw.signal);
      if (fresh) secret = fresh;
    }
    return { grant, server, credentialRow: row, attachedSecret: secret, credential: headerFor(server, secret) };
  }

  function headerFor(server: typeof mcpServers.$inferSelect, secret: string): { name: string; value: string } {
    const headerName = server.authType === "api_key" ? server.apiKeyHeader : "Authorization";
    return credentialHeader(headerName, secret);
  }

  /**
   * On an upstream 401 for an OAuth credential, refresh once and retry. An
   * advisory lock keeps concurrent 401s from each rotating the refresh token.
   */
  async function refreshedTarget(c: Context, target: GatewayTarget): Promise<GatewayTarget | null> {
    const row = target.credentialRow;
    if (!row || row.kind !== "oauth" || !row.encryptedRefreshToken || target.attachedSecret === null) return null;
    const fresh = await refreshCredential(ctx, target.server, row.id, target.attachedSecret, c.req.raw.signal);
    if (!fresh || fresh === target.attachedSecret) return null;
    return { ...target, attachedSecret: fresh, credential: headerFor(target.server, fresh) };
  }

  function upstreamHeaders(c: Context, target: GatewayTarget): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const name of FORWARD_HEADERS) {
      const value = c.req.header(name);
      if (value) headers[name] = value;
    }
    if (target.credential) headers[target.credential.name] = target.credential.value;
    return headers;
  }

  function passBack(c: Context, upstream: Awaited<ReturnType<typeof safeFetch>>) {
    for (const name of RETURN_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) c.header(name, value);
    }
    c.status(upstream.status as 200);
    return c.body((upstream.body as unknown as ReadableStream) ?? null);
  }

  async function fetchUpstream(c: Context, target: GatewayTarget, url: string, init: { method: string; body?: string }) {
    return safeFetch(
      url,
      {
        method: init.method,
        headers: upstreamHeaders(c, target),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: c.req.raw.signal,
        headersTimeoutMs: UPSTREAM_HEADER_TIMEOUT_MS,
      },
      safeFetchPolicy(ctx.env),
    );
  }

  async function forward(
    c: Context,
    target: GatewayTarget,
    url: string,
    init: { method: string; body?: string },
  ) {
    let upstream;
    try {
      upstream = await fetchUpstream(c, target, url, init);
      // One refresh and one retry on a 401. The caller buffered the body, so
      // replaying it is safe.
      if (upstream.status === 401 && init.body !== undefined) {
        const refreshed = await refreshedTarget(c, target);
        if (refreshed) {
          upstream.body?.cancel().catch(() => {});
          upstream = await fetchUpstream(c, refreshed, url, init);
        }
      }
    } catch (err) {
      if (err instanceof SafeFetchRefused) return notFound(c);
      return c.json({ error: "the MCP server did not answer" }, 502);
    }
    return passBack(c, upstream);
  }

  /**
   * Capped as the bytes arrive: content-length is attacker controlled or
   * absent, and an unbounded body could OOM the shared process.
   */
  async function readBody(c: Context): Promise<string | null> {
    const body = c.req.raw.body;
    if (!body) return "";
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > BODY_LIMIT) {
          reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /**
   * The grant alone, for Bento's own tools: no upstream, no credential, and
   * otherwise the same token, 404, rate limit and usage counter.
   */
  async function resolveOwnGrant(c: Context): Promise<ResolvedGrant | null> {
    const auth = c.req.header("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return null;
    const grant = await resolveGrant(ctx, auth.slice("Bearer ".length).trim());
    if (!grant) return null;
    if (!grant.serverIds.includes(BENTO_SWARM_SERVER_ID)) return null;
    return grant;
  }

  // Streamable HTTP: POST carries JSON-RPC, GET opens the
  // server-initiated stream, DELETE ends the session.
  routes.post("/:serverId", async (c) => {
    if (c.req.param("serverId") === BENTO_SERVER_ID) return bentoRequest(c);
    if (c.req.param("serverId") === BENTO_SWARM_SERVER_ID) {
      const grant = await resolveOwnGrant(c);
      if (!grant) return notFound(c);
      if (!takeToken(grant.id)) return c.json({ error: "slow down" }, 429);
      recordGrantUse(ctx, grant.id);
      const body = await readBody(c);
      if (body === null) return c.json({ error: "body too large" }, 413);
      // The caller is read from the run behind the grant, never the body: an
      // agent naming its own swarm, task or role would be choosing its own
      // authority.
      const caller = await resolveSwarmCaller(ctx, grant);
      if (!caller) return notFound(c);
      let message: unknown;
      try {
        message = JSON.parse(body || "{}");
      } catch {
        return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
      }
      const answer = await handleSwarmMcp(ctx, caller, message);
      for (const event of answer.events) ctx.bus.emitBoardEvent(event);
      if (answer.body === null) return c.body(null, 202);
      return c.json(answer.body);
    }
    const target = await resolveTarget(c);
    if (!target) return notFound(c);
    if (!takeToken(target.grant.id)) return c.json({ error: "slow down" }, 429);
    recordGrantUse(ctx, target.grant.id);
    const body = await readBody(c);
    if (body === null) return c.json({ error: "body too large" }, 413);
    return forward(c, target, target.server.url, { method: "POST", body });
  });

  routes.get("/:serverId", async (c) => {
    // Bento's own server initiates nothing, so there is no stream to open:
    // 405.
    if (c.req.param("serverId") === BENTO_SERVER_ID) {
      const grant = await grantFor(c);
      if (!grant || !grant.serverIds.includes(BENTO_SERVER_ID)) return notFound(c);
      return c.json({ error: "this server does not open a stream" }, 405);
    }
    const target = await resolveTarget(c);
    if (!target) return notFound(c);
    return withStreamSlot(c, target, () => forward(c, target, target.server.url, { method: "GET" }));
  });

  routes.delete("/:serverId", async (c) => {
    // Nothing to end: the virtual server's whole state is the grant, which
    // the run's finish revokes.
    if (c.req.param("serverId") === BENTO_SERVER_ID) {
      const grant = await grantFor(c);
      if (!grant || !grant.serverIds.includes(BENTO_SERVER_ID)) return notFound(c);
      return new Response(null, { status: 204 });
    }
    const target = await resolveTarget(c);
    if (!target) return notFound(c);
    recordGrantUse(ctx, target.grant.id);
    return forward(c, target, target.server.url, { method: "DELETE" });
  });

  /**
   * The older SSE transport. The `endpoint` event is rewritten to a relative
   * gateway path and pinned to the upstream's origin: an absolute URL
   * elsewhere would steer credentialed POSTs away, so the stream ends.
   */
  routes.get("/:serverId/sse", async (c) => {
    const target = await resolveTarget(c);
    if (!target) return notFound(c);
    return withStreamSlot(c, target, async () => {
      let upstream;
      try {
        upstream = await safeFetch(
          target.server.url,
          {
            headers: { ...upstreamHeaders(c, target), accept: "text/event-stream" },
            signal: c.req.raw.signal,
            headersTimeoutMs: UPSTREAM_HEADER_TIMEOUT_MS,
          },
          safeFetchPolicy(ctx.env),
        );
      } catch (err) {
        if (err instanceof SafeFetchRefused) return notFound(c);
        return c.json({ error: "the MCP server did not answer" }, 502);
      }
      if (!upstream.body) return passBack(c, upstream);
      const rewritten = (upstream.body as unknown as ReadableStream<Uint8Array>).pipeThrough(
        endpointRewriter(target.server.id, target.server.url),
      );
      c.header("content-type", upstream.headers.get("content-type") ?? "text/event-stream");
      c.status(upstream.status as 200);
      return c.body(rewritten);
    });
  });

  // The SSE transport's message endpoint: the path the upstream named,
  // rebuilt against its own origin only.
  routes.post("/:serverId/*", async (c) => {
    const target = await resolveTarget(c);
    if (!target) return notFound(c);
    if (!takeToken(target.grant.id)) return c.json({ error: "slow down" }, 429);
    recordGrantUse(ctx, target.grant.id);
    const body = await readBody(c);
    if (body === null) return c.json({ error: "body too large" }, 413);
    const prefix = `/${target.server.id}/`;
    const requestPath = new URL(c.req.url).pathname;
    const inner = requestPath.slice(requestPath.indexOf(prefix) + prefix.length);
    const upstreamOrigin = new URL(target.server.url).origin;
    const search = new URL(c.req.url).search;
    return forward(c, target, `${upstreamOrigin}/${inner}${search}`, { method: "POST", body });
  });

  async function withStreamSlot(
    c: Context,
    target: GatewayTarget,
    open: () => Promise<Response>,
  ): Promise<Response> {
    const open_ = openStreams.get(target.grant.id) ?? 0;
    if (open_ >= MAX_STREAMS_PER_GRANT) return c.json({ error: "too many open streams" }, 429);
    openStreams.set(target.grant.id, open_ + 1);
    recordGrantUse(ctx, target.grant.id);
    const release = () => {
      const now = openStreams.get(target.grant.id) ?? 1;
      if (now <= 1) openStreams.delete(target.grant.id);
      else openStreams.set(target.grant.id, now - 1);
    };
    c.req.raw.signal.addEventListener("abort", release, { once: true });
    try {
      const response = await open();
      // Non-stream answers release now; streams release on disconnect.
      if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) release();
      return response;
    } catch (err) {
      release();
      throw err;
    }
  }

  return routes;
}

/**
 * Rewrites only `endpoint` event data, to a relative path the client resolves
 * against the host it used. Exported for tests.
 */
export function endpointRewriter(serverId: string, upstreamUrl: string): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  let inEndpointEvent = false;
  const upstreamOrigin = new URL(upstreamUrl).origin;

  const rewriteLine = (line: string): string | null => {
    // A blank line ends an SSE event and resets its type. Without the reset
    // the next message frame would be rewritten as an endpoint.
    if (line === "") {
      inEndpointEvent = false;
      return line;
    }
    if (line.startsWith("event:")) {
      inEndpointEvent = line.slice("event:".length).trim() === "endpoint";
      return line;
    }
    if (!line.startsWith("data:") || !inEndpointEvent) return line;
    const value = line.slice("data:".length).trim();
    let resolved: URL;
    try {
      resolved = new URL(value, upstreamUrl);
    } catch {
      return null; // Unparseable endpoint: drop the event, not the stream.
    }
    if (resolved.origin !== upstreamOrigin) return null;
    const path = resolved.pathname.replace(/^\//, "");
    return `data: /api/mcp-gateway/${serverId}/${path}${resolved.search}`;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const out = rewriteLine(line.replace(/\r$/, ""));
        if (out !== null) controller.enqueue(encoder.encode(`${out}\n`));
      }
    },
    flush(controller) {
      if (buffered) {
        const out = rewriteLine(buffered);
        if (out !== null) controller.enqueue(encoder.encode(out));
      }
    },
  });
}
