import { MCP_PROTOCOL_VERSION } from "./client.js";
import { parseResourceMetadata } from "./discovery.js";
import { safeFetch, type SafeFetchPolicy } from "./safe-fetch.js";

/**
 * What a server wants, from its answer to an unauthenticated request: a 401
 * with RFC 9728 resource metadata means OAuth, a plain refusal a key, an
 * answer nothing. The auth type stays editable.
 */

const PROBE_TIMEOUT_MS = 8_000;

export type DetectedAuth = "none" | "api_key" | "oauth";

export async function detectAuthType(
  url: string,
  transport: "http" | "sse",
  policy: SafeFetchPolicy,
): Promise<DetectedAuth> {
  try {
    const response =
      transport === "sse"
        ? await safeFetch(
            url,
            { headers: { accept: "text/event-stream" }, headersTimeoutMs: PROBE_TIMEOUT_MS },
            policy,
          )
        : await safeFetch(
            url,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": MCP_PROTOCOL_VERSION,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: MCP_PROTOCOL_VERSION,
                  capabilities: {},
                  clientInfo: { name: "Bento", version: "1.0" },
                },
              }),
              headersTimeoutMs: PROBE_TIMEOUT_MS,
            },
            policy,
          );

    const challenge = response.headers.get("www-authenticate") ?? "";
    response.body?.cancel().catch(() => {});

    if (response.status === 401 || response.status === 403) {
      // A challenge pointing at resource metadata means OAuth.
      if (parseResourceMetadata(challenge)) return "oauth";
      if (/bearer/i.test(challenge)) return "oauth";
      return "api_key";
    }
    if (response.ok) return "none";
    // Some servers answer an unauthenticated initialize with a plain error,
    // not a 401. A key is the safer assumption.
    return "api_key";
  } catch {
    // Unreachable says nothing about how it authenticates. A key is the
    // recoverable default.
    return "api_key";
  }
}
