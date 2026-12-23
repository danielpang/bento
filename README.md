<div align="center">

<img src="./assets/readme/icon.png" alt="" width="88" />

# Bento

Orchestrate your coding agents.

[**Download**](https://usebento.ai/download) · [Changelog](https://usebento.ai/changelog)

<picture>
  <source media="(prefers-color-scheme: light)" srcset="./assets/readme/app-light.png" />
  <img src="./assets/readme/app-dark.png" alt="The Bento desktop app: a workstream where a coordinator agent has started three threads, with every thread's status listed beside the chat" width="880" />
</picture>

</div>

Bento is a desktop app for getting work done with teams of coding agents. Most agent apps give you a window for each agent and leave the rest to you: splitting up the work, keeping track of every session, and merging the results. Bento gives you a level above that. You describe the outcome, and agents plan, hand out, and coordinate the work.

- **Workstreams** are for ongoing work. You talk to one coordinator agent. It starts a thread for each piece of work, follows them all, and tells you when one is finished or needs an answer. It remembers your project's goal, files, and decisions from one conversation to the next.
- **Swarms** are for one large goal. A planner breaks it into a tree of tasks for you to approve, workers build them in parallel on their own branches, and a merge queue brings the branches together into one result.
- **Sessions** are for when you just want to talk to one agent.

**Make it yours.** Build your own agents from a harness (Claude Code, Codex, opencode, pi, Cursor, and more), a model, and a skill that says how you want the work done. Pick which agent coordinates, which ones write the code, and which one judges a swarm's result. Then make the app look the way you like, with animated themes, your own colors, and your own background.

## Desktop app

Bento Desktop is a native app for Mac and Linux that runs Bento locally (`apps/desktop`).

| Platform | Download |
| -------- | -------- |
| macOS (Apple Silicon and Intel) | [Download for Mac](https://usebento.ai/download) |
| Linux x64 | [AppImage](https://usebento.ai/download/linux/x64/appimage) · [.deb](https://usebento.ai/download/linux/x64/deb) |
| Linux ARM64 | [AppImage](https://usebento.ai/download/linux/arm64/appimage) · [.deb](https://usebento.ai/download/linux/arm64/deb) |

Every build is also attached to the [latest release](https://github.com/danielpang/bento/releases/latest). The AppImage updates itself; the .deb points you to the new release when one is out.

See the [desktop app guide](./apps/desktop/scripts/README.md) for packaging and signing, and the [sidecar guide](./apps/desktop/sidecar/README.md) for how it runs the local server.

## Getting started

### 1. Create a project

A project is one or more git repositories on your machine. Pick folders you already have, or start with a new empty repository and let an agent write the first code. Agents work on branches of those repositories, each in its own worktree, so your checkout stays as you left it.

### 2. Add a model provider

In **Settings → Agents**, connect a Claude or ChatGPT subscription you already pay for, or save an API key under **Model provider keys**. Keys are stored encrypted and never shown again. For which tool needs which credential, see [docs/agents.md](./docs/agents.md).

To open pull requests, save a GitHub token in **Settings → GitHub**.

### 3. Start a workstream

Open **Workstreams** and describe what you want done. A coordinator agent splits the work into threads, each with its own agent and branch, and tells you when one finishes or needs an answer. Open a thread to read its conversation, review its changes, or send it a message.

For one agent on one task, start a session in **Sessions** instead.

### 4. Shape your agents

An agent is a harness, a model, and a **skill**. The skill is its standing instructions, sent every time the agent starts. Edit agents in **Settings → Agents**. The defaults are short on purpose so that you can start immediately, but over time you will want to tune the skills for your own process.

### 5. Move features through a pipeline

The **Board** takes a card through the stages you define. A new project starts with engineering requirements, implementation, and code review, each with an agent. Every stage waits for your approval until you set it to advance automatically. Edit the stages in **Settings → Projects**. See [docs/pipeline.md](./docs/pipeline.md) for gates, judge agents, and the pipeline file, and [docs/pull-requests.md](./docs/pull-requests.md) for how a stage opens a pull request.

## Going deeper


|                                            |                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| [Bento Quick Overview](./docs/concepts.md) | Cards, sandboxes, worktrees, spend, tenancy                               |
| [Pipelines](./docs/pipeline.md)            | Stages, gates, judge agents, the pipeline file, repository commands       |
| [Coding agents](./docs/agents.md)          | What each tool can do, how each authenticates, talking to a working agent |
| [Security](./docs/security.md)             | Proxy tokens, the MCP gateway, git access, network access                 |
| [Pull requests](./docs/pull-requests.md)   | Publishing, what stays out of the diff, connecting GitHub                 |
| [Swarms](./docs/swarms.md)                 | A planner and workers on one feature tree, the merge queue, publishing    |
| [Desktop app](./apps/desktop/scripts/README.md) | Native Mac and Linux app packaging, signing, and updates                |


## Security model

By default the desktop app runs agents as local processes, directly on your machine with your permissions and no isolation. Use that only for work you trust. To run each agent in a container, set **Settings → Local Bento → Agent sandbox type** to **Docker sandbox** (needs Docker).

With a sandbox, an agent can run any command it generates and the sandbox contains the damage. To keep it that way:

- Never expose the host Docker socket, host SSH keys, or host git config to a sandbox.
- Prefer proxied API keys or personal account connections over mounting subscription credential files. A prompt-injected agent can read anything the sandbox can.

What a sandbox holds and can reach, model keys, MCP credentials and the network lock included: [Security](./docs/security.md).

## Report an issue

Found a bug? Open an issue at [github.com/danielpang/bento/issues](https://github.com/danielpang/bento/issues).

## License

[Elastic License 2.0](./LICENSE). Free to use, self-host, and modify. You may not provide it to others as a managed service.
