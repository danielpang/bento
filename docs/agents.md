<h1 align="center">Supported coding agents</h1>

An agent is a harness, a model, and a skill. Tools differ in how you can talk to them while they work, and in what they report.

| Tool | Model format | Personal subscription | Steer | Interrupt | Questions | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `claude-sonnet-5` | Claude | Queued: runs as one more turn after the current one | Yes | Yes: one or several choices, or your own words | Yes |
| pi | `anthropic/claude-sonnet-5` | Claude or ChatGPT | Yes, after the current tool call | Yes | Yes: one or several choices, or your own words | Yes |
| Codex CLI | `gpt-5-codex`, `openai/gpt-5-mini`, or `vercel/moonshotai/kimi-k3` | ChatGPT | Yes, at the next model call | Yes | Yes: one choice, or your own words | Tokens only |
| opencode | `anthropic/claude-sonnet-5`, `opencode-go/kimi-k3` | OpenCode Go | Yes, at the next model call | Yes | No | Tokens only |
| Cursor CLI | `claude-sonnet-5`, `composer-2.5`, `grok-4.6` | No | No: next run (session resume) | No | No | No |
| Antigravity CLI | `gemini-3.1-pro-high` | No | No: next run (conversation resume) | No | No | No |
| Muse Code | `muse-spark-1.3` | No | No: next run (session resume) | No | No | No |
| fx | `moonshotai/kimi-k3` | No | No: next run (session resume) | No | No | No |
| Poolside (pool) | `poolside/laguna-s-2.1` | No | No: next run (new session) | No | No | No |
| DeepSeek Harness (dsh, preview) | `deepseek-v4-pro` | No | No: next run (new session) | No | No | No |

- **Personal subscription**: account connections under **Settings, Agents, Subscriptions**. Applies to matching models on runs you start; see [setup and limits](#personal-account-connections). Other local login-sharing options are described in the per-tool notes.
- **Steer**: what happens to a message you send while the agent works. Yes means it reaches the turn already running. Queued means it waits in the same session for the current turn to end. "Next run" means it waits for the run to end and starts a new one, resuming the conversation where the tool can.
- **Interrupt**: Stop ends only the current turn, and the agent waits for your next message in the same session. Where it is No, Stop ends the run.
- **Questions**: the agent can ask you a question on the card and wait for your answer.
- **Cost**: whether the tool reports a price for the run. "Tokens only" means it reports token counts and no price.
- Interrupt and questions apply to a session's runs (see [Talking to a working agent](#talking-to-a-working-agent)). A Codex profile with `codex exec` flags, or an opencode profile with extra arguments, runs the one-shot command: no steering, interrupt or questions, messages wait for the next run, and opencode reports no tokens.
- Credentials for each tool are set under **Settings, Agents**.

## Skills

A skill is a set of steps an agent follows when a task calls for it. Type `/` in a session or a workstream and choose **New skill**, or open **Settings, Skills**, where you can also edit and remove them. Give it a name, a line that says when to use it, and the instructions. Agents find a new skill from their next session.

To use one by name, type `/`, pick the skill, and finish the message. Otherwise the agent decides from the line that says when to use it.

Bento saves a skill as `~/.agents/skills/<name>/SKILL.md`, which Codex, pi and opencode read, and links it from `~/.claude/skills/<name>` for Claude Code. The same skill therefore works in those tools outside Bento, and skills you already have in either folder are listed too. Removing one moves its folder to `removed-skills` in Bento's data folder. If the two folders hold different skills with the same name, Settings lists both and says which folder each is in, and removing one leaves the other.

You can also ask an agent for one, for example "make a skill out of how we just did this". Its suggestion appears above the message box in that session or workstream. **Review** shows the whole text, which you can change before you save it. Nothing is written until you do. Suggesting a skill you already have proposes replacing its text.

Agents in a Docker sandbox have a home folder of their own and do not see these skills.

## API keys

Open **Settings, Agents**, find **Model provider keys**, pick the provider, paste the key, and save. Keys are encrypted on your machine. A key for a custom provider is saved with the provider under **Settings, Providers**.

Deleting a key stops later proxied requests that use it. Keys for providers that cannot use the model proxy still reach the agent directly, so removing one of those from Bento cannot revoke a value already handed to a running agent.

## Model provider keys stay out of agent sandboxes

For supported providers, a Docker sandbox gets proxy tokens instead of your API keys. The proxy can be turned off; exceptions are described below. Each key it would have had is replaced, under the same variable name, by a proxy token that is valid for that one run, and the provider's base URL variable points at Bento's model proxy (`/api/model-proxy/<provider>`). The proxy checks the token, swaps your key in, and passes the request and the provider's answer through unchanged, streaming included. The token stops working when the run ends, so an agent that a prompt injection talks into printing its environment gives away nothing that outlives the run.

| Tool | Keys sent through the proxy |
| --- | --- |
| Claude Code | `ANTHROPIC_API_KEY` |
| Codex CLI | `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY` |
| pi, opencode | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` (opencode also takes `OPENCODE_API_KEY` for `opencode-go/` models) |
| Antigravity CLI | `GEMINI_API_KEY` |
| Poolside (pool) | `POOLSIDE_API_KEY` |
| DeepSeek Harness | `DEEPSEEK_API_KEY` |

These still reach the sandbox as they are: a legacy local Claude setup token (personal account connections use the proxy), Cursor's credentials (Cursor's backend is not a model API with a base URL), `META_API_KEY` for Muse Code and `AI_GATEWAY_API_KEY` for fx (neither documents a base URL for its built in route), custom provider keys, and Ollama's.

A base URL saved for a key (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, `DEEPSEEK_BASE_URL`, `POOLSIDE_STANDALONE_BASE_URL`) still decides where the requests go, and Bento's server makes the call, not the sandbox. A saved base URL that names your machine itself (`localhost`, `127.0.0.1`, `host.docker.internal`) means something else inside the container, so that key is not proxied: the run gets the key and the base URL directly, and the transcript says so.

The proxy forwards only what an agent needs from a provider: its completion endpoints, token counting and model listings. A request for anything else in the provider's API (files, fine tuning, batches, account and admin endpoints) is refused, so the proxy token cannot spend your key on them.

The sandbox reaches the proxy at `BENTO_MCP_GATEWAY_URL` (or the server's own URL), the same address MCP servers use. A sandbox that cannot reach the proxy keeps its keys for that run, and the transcript says so. The local process driver always gets the keys directly, because its agent runs as you on your machine. Turn the proxy off with the app's **Model proxy** box, or `BENTO_MODEL_PROXY=false`. See [security.md](./security.md#model-keys-stay-encrypted-in-bento).

## Custom model providers

You can add a provider in **Settings, Providers**. Enter its API base URL, protocol, and model IDs, then save its API key there. An agent model is selected as `provider-id/model-id`.

| Protocol | Harnesses |
| --- | --- |
| OpenAI Chat Completions | OpenCode, pi, dsh, fx |
| OpenAI Responses | OpenCode, pi, dsh, Codex |
| Anthropic Messages | OpenCode, pi, dsh, Claude Code |

Bento sends the selected key only to that run. The configured base URL must be the API prefix, such as `https://example.com/v1`. Each harness adds its own request path. The model must support the tools that harness needs for coding tasks. Other harnesses currently have no documented route for these protocols.

OpenRouter: pick an OpenRouter model on Codex, pi, or opencode and save `OPENROUTER_API_KEY`. Claude Code still needs the OpenRouter key saved as `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` set to `https://openrouter.ai/api/v1`.

**Vercel AI Gateway:** one key, many models, billed through that key: the same shape as OpenRouter, a different catalog and bill. Save `AI_GATEWAY_API_KEY` under Agents, Vercel AI Gateway. The picker lists the Gateway's language models. Image, video, and embedding ids stay out. Unlisted slugs stay typeable.

- **fx** uses Gateway by default. Model ids are Gateway slugs (`moonshotai/kimi-k3`, `openai/gpt-5.4`). Bento installs the dev-channel build for custom OpenAI Chat Completions connections.
- **pi, opencode, Codex** pick Gateway with a `vercel/` prefix (`vercel/moonshotai/kimi-k3`). The same slug without that prefix still uses the vendor key or OpenRouter.

To use a vendor key, pick pi or opencode without the prefix. To bill through OpenRouter, pick pi, opencode, or Codex and save `OPENROUTER_API_KEY`.

**Ollama:** Claude Code, opencode, and DeepSeek Harness run a model on Ollama when the agent's model starts with `ollama/`, for example `ollama/glm-5.1`. Runs go to Ollama Cloud with `OLLAMA_API_KEY`, or to a server you run when `OLLAMA_BASE_URL` names it. See [Ollama](#ollama).

**DeepSeek:** use pi or opencode for streamed runs with `DEEPSEEK_API_KEY` or `openrouter/deepseek/...`. DeepSeek Harness (`dsh`) is preview-only (see below). Warm sandboxes reinstall pi below 0.70.1, opencode below 1.14.24, or dsh when `--version` does not match the pin.

Export/import agents as YAML from **Agents**, **Settings, Config**, or `bento agents export` / `import`. The file lists agents by name:

```yaml
version: 1
agents:
  - name: Code Reviewer
    tool: opencode
    model: openrouter/openai/gpt-5.6-sol
    skill: |
      Review the changes on this branch for bugs and missing tests.
```

Import matches by name, and leaves agents the file does not mention unchanged.

## Talking to a working agent

The card composer accepts input during runs. Behavior by tool:

- **pi:** message delivered after the current tool call (steering). The session stays open after a turn.
- **Claude Code:** message queued, and runs as one more turn in the same session after the current one. The session stays open.
- **Codex:** message steers the running turn: Codex cuts the model call in flight and the next one carries the message. The session stays open after a turn.
- **opencode:** message carried by the next model call in the same session. The session stays open.
- **Cursor, Antigravity, Muse Code, fx, and Codex and opencode profiles that keep the one-shot command:** message delivered when the current run ends; next run resumes the session.
- **pool, dsh:** message delivered when the current run ends; next run starts fresh with a compacted transcript.

If the session is unavailable (sandbox recreated or CLI session lost), Bento starts a new run with the same instructions and compacted transcript.

**Stop** on a tool without interrupts terminates the run immediately. Pending messages remain queued on the card.

**Stop interrupts, and never ends the run (Claude Code, Codex, opencode and pi):** while the agent is working, Stop ends its current turn, as Escape does in a terminal, and the agent does no more work. It then waits for your next message, which continues the same session; while it waits, Stop has nothing to stop and rests. If nothing is sent within the idle window, the run closes as stopped (not failed). What the agent did before the stop still counts: its cost is recorded, and its commits stay on the branch. The sandbox is kept, and your next message continues the same session in a new run. This applies to a session's runs; Stop on a judge or a conflict resolution run ends it. For other tools, Stop ends the run at once: Cursor's headless mode, which Bento runs, takes no input once started, so the next message resumes its chat in a new run.

**Questions (Claude Code, Codex and pi):** in a session, the agent can ask you a question. It appears above the composer with its options, one question at a time: pick one where the agent asked for one answer, or any number where it allows several, and type your own answer in the free text field when no option fits. Tapping an option of a one answer question moves on to the next question by itself; otherwise use Next. Back, or a question's chip at the top, returns to an earlier answer to change it. With several questions, the last step reviews every answer before you send them. The agent waits for the answers and continues with them. A question goes away once the agent stops waiting for it: an interrupt, the end of its turn, or the end of the run. Runs nobody is watching (swarms, judges, rebases) do not offer the tool, and a question asked there is declined for the agent.

- **Claude Code** asks with its own AskUserQuestion tool, single or multiple choice.
- **Codex** asks with its `request_user_input` tool. Its questions are always single choice, with your own words as the alternative. Outside Plan mode the tool is one of Codex's features under development, which Bento turns on for these runs only.
- **pi** has no question tool of its own, so Bento adds one, `ask_user`, as a pi extension, single or multiple choice.
- **opencode** has a question tool, but its ACP server does not pass questions on, so opencode runs do not offer it.

## Claude Code on a subscription

Use **Subscriptions** under **Settings, Agents** for browser login (see [Personal account connections](#personal-account-connections)). The older setup-token option is below.

```bash
claude setup-token
```

Save the token in:

- **Settings, Agents, Subscriptions**, under "Use a Claude token instead"
- the environment of a server you start with `bento serve`, as `CLAUDE_CODE_OAUTH_TOKEN`. A token saved in the app wins.

When a subscription token is present, `ANTHROPIC_API_KEY` is not sent. Claude Code prefers API keys when both are available. `ANTHROPIC_BASE_URL` forces API key use (tokens are valid only at Anthropic's endpoint).

Do not use macOS Keychain login for server deployments. Keychain tokens rotate frequently and are unavailable in containers. Use `setup-token`.

On "OAuth access token has been revoked", regenerate with `claude setup-token` and update the stored token.

## Ollama

Three tools can run a model on Ollama: Claude Code, opencode, and DeepSeek Harness. The agent's model names it with Bento's `ollama/` prefix (`ollama/glm-5.1`, `ollama/gpt-oss:120b`), which Bento strips before the tool sees the id. Other agents keep their own provider, so one Claude Code agent can run on Ollama while the rest stay on Anthropic.

Bento does not run Ollama. Runs go to one of two places:

- **Ollama Cloud**, by default. Save `OLLAMA_API_KEY` under Agents, Ollama. The model picker lists the models Ollama Cloud serves.
- **A server you run**, when `OLLAMA_BASE_URL` is saved, for example `http://gpu-box:11434`. A key is optional there. Type the model's name as that server knows it. The sandbox has to reach the address: with Docker sandboxes, `localhost` is rewritten to `host.docker.internal`, and Ollama has to listen on an address the container can reach.

How each tool is pointed at it:

- **Claude Code** uses Ollama's Anthropic compatible API. Bento sets `ANTHROPIC_BASE_URL`, passes the key as `ANTHROPIC_AUTH_TOKEN`, and sets every model slot (subagents and session titles included) to the one model. Anthropic keys, the subscription token, and shared logins are withheld from these runs. Claude Code prices every model as a Claude model, so Bento records no cost for them, drops the figure from the transcript, and the console shows these agents as reporting no cost.
- **opencode** gets an `ollama` provider (`@ai-sdk/openai-compatible` at `<server>/v1`) through `OPENCODE_CONFIG_CONTENT`, which leaves its config files alone. Until Ollama credentials are saved in Bento, an `ollama/` model on opencode runs with opencode's own configuration instead, so an `ollama` provider you already defined there keeps working.
- **DeepSeek Harness** keeps its DeepSeek provider and points it at `<server>/v1`. A patch lowers its token limit to 32768: dsh asks for 256000, and Ollama refuses more than a model's output limit.

Ollama recommends a context window of at least 64k tokens for coding agents. A server you run may need its context length raised.

## Per tool notes

### Claude Code

Bare model ids (`claude-sonnet-5`, `claude-opus-5`). Reports cost. Mid-run interruption: **Stop** ends the current turn and keeps the session (see [Talking to a working agent](#talking-to-a-working-agent)).

### pi

Provider-agnostic (`provider/id` format). Claude and ChatGPT connections can cover eligible personal runs (see [Personal account connections](#personal-account-connections)). Otherwise, keys: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` as required by model. Prefix with `vercel/` to bill through Vercel AI Gateway. Reports cost.

### Codex CLI

Bare OpenAI ids (`gpt-5-codex`) use your connected ChatGPT subscription for eligible personal runs, or `OPENAI_API_KEY` otherwise (see [Personal account connections](#personal-account-connections)). When OpenRouter is the selected provider, the model is an OpenRouter slug (`openai/gpt-5-mini`) and Bento passes `-c model_provider=openrouter` so Codex reads `OPENROUTER_API_KEY`. When Vercel AI Gateway is selected, the model is `vercel/` plus a Gateway slug (`vercel/moonshotai/kimi-k3`) and Bento passes `-c model_provider=vercel` so Codex reads `AI_GATEWAY_API_KEY`. You do not set `OPENAI_BASE_URL` for either route.

Codex 0.153 ignores `OPENAI_API_KEY` for its built in provider. Bento hands the saved OpenAI key over as `CODEX_API_KEY`. `OPENAI_BASE_URL` is still honored for other OpenAI compatible gateways, as `-c openai_base_url=...`. Does not report cost.

Codex runs as `codex app-server`, its JSON-RPC server on stdin and stdout, so a message reaches it mid-turn. The app server reads no API key from the environment for its built in provider, so a saved OpenAI key is given a provider of its own that reads `CODEX_API_KEY` (named `bento-openai`); the key stays in the environment and is never written to a file. A profile whose extra arguments include anything other than config overrides (`-c`, `--enable`, `--disable`) keeps `codex exec`, because the app server refuses exec's flags.

### Cursor CLI

Bare model ids per Cursor plan. Single `CURSOR_API_KEY`. Unlisted model ids may be entered manually. Headless mode accepts no mid-run input. Does not report cost.

### opencode

`provider/id` format including `openrouter/` and `vercel/`. Same provider keys as pi. Does not report cost.

opencode runs as `opencode acp`, its Agent Client Protocol server on stdin and stdout, so a message sent mid-turn reaches the same session. `opencode acp` takes no model flag, so Bento selects the model over the protocol. Permission requests are answered with the option that allows, as `opencode run --auto` does. A profile with extra arguments keeps `opencode run`, because `opencode acp` takes none of its flags.

### Poolside (pool)

Vendor-prefixed ids (`poolside/laguna-s-2.1`). `POOLSIDE_API_KEY`. Additional Laguna ids may be typed manually.

`pool exec` has no `--model` flag. Bento sets `POOLSIDE_STANDALONE_MODEL` and the Poolside Platform base URL. Override with `POOLSIDE_STANDALONE_BASE_URL` locally.

OpenRouter alternative: pi or opencode with `openrouter/poolside/laguna-s-2.1`. Does not report cost.

### DeepSeek Harness (dsh)

Preview. Pinned `@deepseek-ai/dsh@0.1.1-rc.2`. Bare model id (e.g. `deepseek-v4-pro`). `DEEPSEEK_API_KEY`; optional `DEEPSEEK_BASE_URL`. Or a model on Ollama, `ollama/<model>` (see [Ollama](#ollama)).

Outputs final message only (no streamed tool/thinking events). No session id. Use **Changes** for file-level results.

### Antigravity CLI

Google's `agy`, run headlessly (`agy -p ... --output-format stream-json`). Bare Antigravity model slugs, which name the model tier and its reasoning effort together: `gemini-3.1-pro-high`, `gemini-3.6-flash-medium`. Unlisted slugs may be typed manually.

Authentication is `GEMINI_API_KEY`. Antigravity normally signs in with a Google account, which no sandbox can do, so Bento's sandboxes carry `{"modelProvider": "gemini"}` in `~/.gemini/antigravity-cli/settings.json` and the CLI runs against the key. Optional `GOOGLE_GEMINI_BASE_URL` points it at a Gemini compatible endpoint. Only Gemini models are served on this route: the Claude and GPT models Antigravity offers need a signed-in account, which local mode can supply by sharing this machine's `~/.gemini` (Agents, "Use this machine's logins"), with the same risk that sharing any login carries.

Runs resume by conversation id (`--conversation`), so a follow-up continues the same conversation. Headless mode accepts no mid-run input. Does not report cost: Antigravity bills against a plan's quota rather than per run.

MCP servers attach through `~/.gemini/config/mcp_config.json`, which Bento rewrites before every run.

### Muse Code

Meta's `muse`, run headlessly (`muse exec --json --yolo --disable-request-user-input --user-input-auto-resolve`). Bare Muse Spark ids: `muse-spark-1.3`, `muse-spark-1.2`, `muse-spark-1.3-contributor`. Unlisted ids may be typed manually. Reasoning effort is a `--reasoning-effort` extra arg, not part of the model id.

Authentication is `META_API_KEY`. Muse Code normally signs in with a browser, which no sandbox can do, so the key is the whole of its authentication here. Bento can share this machine's `~/.config/muse` (Agents, "Use this machine's logins"), with the same risk that sharing any login carries.

`--yolo` disables Muse's own approvals and OS sandbox: Bento's sandbox is the boundary. `--disable-request-user-input` withholds the question tool, which `--yolo` stopped doing in Muse Code 1.4.13, so a headless run cannot wait on a person. `--user-input-auto-resolve` still cancels a question on a binary that handles it that way. Runs resume by session id (`--session-id`). Headless mode accepts no mid-run input. Does not report cost.

MCP servers attach through `~/.config/muse/settings.json`, which Bento rewrites before every run.

### fx

Vercel's `fx`, run headlessly (`fx ask --json --full-access`). Gateway slugs, vendor prefix included: `moonshotai/kimi-k3`, `openai/gpt-5.4`. Unlisted slugs may be typed manually. `fx ask` has no `--model` flag; Bento sets `FX_MODEL`.

Gateway authentication is `AI_GATEWAY_API_KEY`. A custom Chat Completions connection instead reads the saved key through `BENTO_CUSTOM_PROVIDER_API_KEY`, with its endpoint and model selected in Settings. Bento installs an fx [custom connections preview](https://fx.sh/docs/configure-fx/custom-model-connections) build in sandboxes. fx can also sign in with Vercel, or with a Codex or Grok subscription, which no sandbox can do. Bento can share this machine's `~/.fx` (Agents, "Use this machine's logins"), with the same risk that sharing any login carries.

`--full-access` disables fx's own permission checks: Bento's sandbox is the boundary. `fx ask --json` prints one object when the process exits (no streamed tool or thinking events). Runs resume by session id (`--resume`). Headless mode accepts no mid-run input. Does not report cost: the JSON carries token counts, not a dollar figure.

MCP servers attach through `~/.fx/mcp.json`, which Bento rewrites before every run. fx refuses a literal Authorization header, so the run grant travels as `BENTO_MCP_GRANT` and the file names that variable.

## Running with no provider: OpenCode Zen's free models

Bento with nothing set up (no saved key, no connected subscription, no custom provider, no provider key in the environment it started with, and no shared Claude Code or Codex login) runs its agents on opencode with OpenCode Zen's free models, starting on `opencode/big-pickle`. Zen serves these to the opencode CLI signed out, with no account and no key, so no other harness can stand in. In that state:

- A new project's default agents, and a new swarm's planner and worker, are made on `opencode/big-pickle`.
- Skipping the desktop app's setup walkthrough moves agents still on Bento's untouched default (Claude Code on its default model) to it. Agents someone chose a tool or model for stay as they are.
- A new session or chat in the desktop app starts on it.
- When opencode is not on PATH, Bento downloads a pinned release (the one this was checked against) into `<data dir>/tools/bin`, which it adds to the end of its own PATH.

Free models rotate every few weeks and may keep prompts to improve the model; add a provider for anything you would not share.

## Personal account connections

Connect your own Claude, ChatGPT, or OpenCode Go subscription under **Settings, Agents, Subscriptions**. A subscription login is for one person; do not share it.

| Connection | Coding agents | Matching models |
| --- | --- | --- |
| Claude | Claude Code, pi | Bare Claude model IDs in Claude Code; `anthropic/` models in pi |
| ChatGPT | Codex, pi | Bare OpenAI model IDs in Codex; `openai/` or `openai-codex/` models in pi that are available through Codex |
| OpenCode Go | opencode | `opencode-go/` models, such as `opencode-go/kimi-k3` |

### Connect Claude

1. Open **Settings, Agents, Subscriptions** and click **Connect Claude**.
2. Open the **Claude sign in** link, sign in to your own Claude account, and authorize the connection.
3. Copy the complete authorization code, including the `#` and the text after it (`code#state`).
4. Paste it into **Paste the complete authorization code** in Bento and click **Finish connection**.
5. Wait for Claude to show **Connected to your account**.

This one connection supports both Claude Code and pi with Anthropic models.

### Connect ChatGPT

1. Open **Settings, Agents, Subscriptions** and click **Connect ChatGPT**.
2. Open the **ChatGPT sign in** link and sign in to your own ChatGPT account.
3. Enter the device code shown in Bento and approve the connection. If the provider refuses device-code login, enable it in your account's security settings and start again.
4. Keep Bento open while it checks for approval. When complete, ChatGPT shows **Connected to your account**; there is no authorization code to paste back into Bento.

This one connection supports both Codex and pi with models available through Codex.

### Connect OpenCode Go

1. Subscribe to Go, Go Plus, or Go Teams in the OpenCode Console.
2. Open **Settings, Agents, Subscriptions** and click **Connect OpenCode Go**.
3. Open the **OpenCode sign in** link, sign in, approve the code shown in Bento, and pick the workspace that has Go.
4. Keep Bento open while it checks for approval. OpenCode Go then shows **Connected to your account**.

Runs on opencode with an `opencode-go/` model then spend your Go plan's limits. Instead of connecting, you can save a personal OpenCode Console API key as `OPENCODE_API_KEY` under the OpenCode Go provider. Go and Go Plus cover only the person who subscribes, so keep either one personal; Go Teams covers each member. Some Go models (DeepSeek, LongCat) need **Global** regions in the Console's privacy settings.

### Start a run

Choose a matching agent and model, then start a session or send a follow-up message. A connected subscription takes priority for matching models, so you do not need a separate provider API key for those runs. In Codex, a provider-prefixed model such as `openai/gpt-5-mini` selects OpenRouter, not your ChatGPT subscription.

Custom provider endpoints keep using their API keys.

### Reconnect or disconnect

Return to **Settings, Agents, Subscriptions** and click **Reconnect** if Bento asks you to sign in again. For an expired device code, start a new connection. For an invalid Claude authorization code, paste the complete `code#state` from the current login attempt. **Cancel connection** cancels a pending login.

Click **Disconnect** to stop using a connection. Its next model request is refused; start a new run to use your configured API credentials. A running subscription task never silently switches to paid API credentials. Reconnecting creates a new connection, so start a new run after reconnecting rather than trying to revive an old task. Automatic retries retain the original user and connection.

Bento encrypts your provider tokens and refreshes them on the server. Agents receive only a temporary Bento run token through the model proxy. Provider subscription limits still apply; a reported subscription model cost is a notional list price, not an API charge.

If a sandbox cannot reach Bento's address, set `BENTO_MCP_GATEWAY_URL` to one it can. Personal connections always use the model proxy. Provider access and refresh tokens never enter the sandbox, and subscription requests use fixed vendor endpoints.
