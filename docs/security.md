# Security

Agents read untrusted input (issues, READMEs, web pages, tool output), so Bento assumes any agent can be prompt injected. The sandbox is the boundary: an agent can run any command and read anything in its sandbox. What Bento controls is what the sandbox contains and what it can reach.

## Model keys stay encrypted in Bento

For supported providers, the model proxy keeps your API keys out of a Docker sandbox, with the exceptions described below. The sandbox contains a **proxy token** instead: a token minted for one agent session, under the same variable name as the key it replaces (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and so on). The tool's base URL variable points at Bento's model proxy, so the agent sends its model calls to Bento with the proxy token, and Bento sends them on to the provider with the real key.

![The sandbox contains a proxy token; only Bento stores the key](./images/model-proxy.svg)

1. Bento mints a proxy token when the agent session starts, and keeps only its hash, with the list of keys it may use.
2. The agent calls `/api/model-proxy/<provider>` with the proxy token, in whichever header its tool sends a key in.
3. The proxy checks the token, decrypts the key, swaps it in, and streams the request and the provider's answer through unchanged.
4. The proxy token stops working as soon as its agent session ends, however it ends.

A proxy token can do much less than a key:

| | Model API key | Proxy token |
| --- | --- | --- |
| Lifetime | Until someone rotates it | The agent session |
| Endpoints | The provider's whole API | Completions, token counting and model listings |
| Where it works | Anywhere | Only through Bento's proxy |
| If an agent prints it | The key is gone | Useless once the agent session ends |

A request for anything else in the provider's API (files, fine tuning, batches, account and admin endpoints) is refused.

Model providers' addresses come from Bento's list, not from the sandbox, so an agent cannot point the proxy, or your key, anywhere else.

A few setups still put a credential in the sandbox:

- harnesses with no base URL to point at Bento (Cursor, fx, Muse Code)
- custom provider keys and Ollama
- a saved base URL that names your machine itself (see below)
- legacy local machine login sharing, including a Claude subscription login; personal account connections use the proxy

[agents.md](./agents.md#model-provider-keys-stay-out-of-agent-sandboxes) lists which keys each tool sends through the proxy.

**Turning it off.** The proxy is on by default: the agent in the container gets a proxy token, and Bento, running on your machine, adds your key (saved in the app, or from its own environment) on the way to the provider. Turn it off in the app under **Advanced settings, Model proxy**, or with `BENTO_MODEL_PROXY=false` for a server started with `bento serve`. Either change takes effect when Bento next starts; in the app, changing it while Bento runs turns Start into **Restart to save these settings**, which restarts it at once. Three things to know:

- With **Local process** (the local process driver) there is no sandbox and no proxy. Its agent runs as you, on your machine, and can read the same environment and files the key came from.
- Before a run's keys are swapped, its sandbox asks Bento's proxy for a readiness answer once, with a three second limit. A sandbox that cannot reach Bento keeps its keys for that agent session, and its transcript says so. Docker Desktop and OrbStack forward `host.docker.internal` to your machine's loopback, where local Bento listens; Docker on Linux does not, so an install there falls back to raw keys unless `BENTO_MCP_GATEWAY_URL` names an address the sandbox can reach.
- A saved base URL that is plain `http` or on your network goes through the proxy, which calls it from your machine. One that names your machine itself (`localhost`, `127.0.0.1`, `host.docker.internal`) means something else inside the container, so that key and its base URL reach the sandbox as before, and the transcript says so.

An agent's model calls go through Bento, so a run left going in its container while local Bento is closed cannot reach its model until Bento starts again. Legacy local machine login sharing can still mount credentials read only, so the agent can read them. Personal account connections instead keep subscription tokens on the server and use the proxy.

## MCP credentials stay with Bento

MCP servers go through Bento's **MCP gateway** (`/api/mcp-gateway/<server>`), the model proxy's counterpart for tools: the agent's MCP config points every server, Bento's own tools and the servers you added alike, at the gateway, with the agent session's proxy token. The gateway checks the token, attaches the server's credential, and calls the server from Bento's side. The sandbox never stores an MCP credential, and a server disabled mid run is refused on its next call. See [mcp.md](./mcp.md).

## Git access

Bento pushes branches and opens pull requests itself, with the GitHub token saved under **Settings, GitHub**. The token stays on the server and never enters a sandbox, and a sandbox never gets the host's SSH keys or git config. See [pull-requests.md](./pull-requests.md).

## What a sandbox can reach

The open internet, so agents can install packages and read docs.

## Good practice

- Never expose the host Docker socket, host SSH keys, or host git config to a sandbox.
- Prefer proxied API keys or personal account connections over legacy local machine login sharing, so provider credentials stay outside the sandbox.
- Keep a saved provider base URL on public `https`, for the same reason.
