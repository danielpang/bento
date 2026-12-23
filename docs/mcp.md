<h1 align="center">MCP servers</h1>

You add remote MCP servers once. Every supported harness receives them on each run. Agents never hold upstream credentials. Each run uses a gateway token scoped to that run.

## What an agent sees

At run start, Bento writes MCP config for the harness, into the harness's own config file under the sandbox user's home. Each enabled server points at the gateway (`/api/mcp-gateway/<serverId>`) with the run's proxy token as its bearer token (the same token the model proxy takes; see [security.md](./security.md)). The gateway validates the token, attaches the server's credential, and proxies upstream. The token is revoked when the run ends.

Credentials are not exposed in the sandbox config.

## Adding a server

**Settings → MCP** lists servers from the public MCP registry (`BENTO_MCP_REGISTRY_URL` overrides the source). Search and add in one click. The registry supplies name, URL, transport, and tool name. Bento probes auth requirements (RFC 9728 metadata, initialize handshake).

You supply the server's credential or connect it with OAuth.

Stdio (local command) servers are not supported. Bento requires network-reachable servers.

**Custom URL** (below the registry list): for servers not in the registry.

Icons are fetched and cached by the server. Services without an icon get a monogram.

The registry catalog is cached server-side for a few minutes. If the registry is unreachable, the UI reports the error; custom URL entry still works.

## Authentication

Remote servers only (streamable HTTP or SSE). The slug is the tool name agents see (`[a-z0-9-]+`).

| Method | What is stored |
| --- | --- |
| None | Nothing |
| API key | The key, validated with an MCP initialize call |
| OAuth | The tokens from the sign in |

A server that still needs an OAuth connection is listed with a connect prompt, and runs proceed without it.

## OAuth

Bento discovers authorization metadata from the MCP URL (RFC 9728, RFC 8414), registers a client when dynamic registration is available (RFC 7591), and runs authorization code + PKCE with the RFC 8707 resource indicator. Manual client id/secret entry is available when dynamic registration is not offered.

Callback path: `/api/mcp/callback/<serverId>`. The gateway refreshes expired access tokens during long runs, so a connected server stays connected until someone disconnects it or removes it. You do not sign in again on a schedule.

Changing URL origin, auth type, or credential scope clears stored credentials for that server. Disconnecting drops the stored sign in and leaves the server in the list. Removing a server deletes it and its credentials.

## Harness support

Claude Code, Cursor, opencode, Codex, Antigravity, Muse Code, fx, and Poolside (pool) consume remote MCP servers. Unsupported harnesses or unreachable gateways log a notice in the transcript and run without MCP.

MCP is not attached when:

- the run uses the `local-process` driver,
- a server has no credential yet, or
- no gateway URL reachable from the sandbox is configured.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `BENTO_MCP_GATEWAY_URL` | `BETTER_AUTH_URL` | Gateway base URL seen by sandboxes, also where a sandbox reaches the model proxy |
| `BENTO_MCP_REGISTRY_URL` | public registry | Catalog source |

Set `BENTO_MCP_GATEWAY_URL` explicitly when sandboxes cannot reach `BETTER_AUTH_URL`:

The Docker driver rewrites `localhost` to `host.docker.internal`.

OAuth state is signed with `BENTO_SECRET_KEY` (or `BETTER_AUTH_SECRET`). Callback and authorize URLs use `BETTER_AUTH_URL`.

## Limitations

Not yet supported: per-project server enablement, stdio servers, MCP on `--run-agents local` runner execution.
